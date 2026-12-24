import Foundation

/// A WebSocket to a KVM that comes back until it is closed, and says something every few seconds so the KVM knows we're here.
@MainActor final class Line {
    /// Refused: it answered, and won't take this from us. Asking goes on, since the answer can change.
    enum Heard { case opened, text(Data), bytes(Data), lost, refused }
    private let request: URLRequest
    private let heard: (Heard) -> Void
    private var task: URLSessionWebSocketTask?
    private var running: Task<Void, Never>?
    private var out: AsyncStream<URLSessionWebSocketTask.Message>.Continuation?

    init(_ kvm: KVM, _ path: String, heard: @escaping (Heard) -> Void) {
        request = kvm.request(path, socket: true)
        self.heard = heard
        running = Task { [weak self] in
            while !Task.isCancelled {
                await self?.connect()
                try? await Task.sleep(for: .seconds(1.5))
            }
        }
    }

    private func connect() async {
        let task = KVM.session.webSocketTask(with: request)
        task.maximumMessageSize = 16 << 20 // a key frame of a large screen is over the usual 1 MB
        self.task = task
        // One writer, so a button's down and up leave in the order they were made.
        let (queue, out) = AsyncStream.makeStream(of: URLSessionWebSocketTask.Message.self)
        self.out = out
        let writer = Task { for await message in queue { try? await task.send(message) } }
        let beat = Task { while !Task.isCancelled { out.yield(.data(Data([0]))); try? await Task.sleep(for: .seconds(4)) } }
        defer { writer.cancel(); beat.cancel(); out.finish(); task.cancel(with: .goingAway, reason: nil); self.out = nil }
        task.resume()
        var opened = false
        do {
            while !Task.isCancelled {
                let message = try await task.receive()
                if !opened { opened = true; heard(.opened) }
                switch message {
                case .data(let data): heard(.bytes(data))
                case .string(let text): heard(.text(Data(text.utf8)))
                @unknown default: break
                }
            }
        } catch { if !Task.isCancelled { heard((task.response as? HTTPURLResponse)?.statusCode == 403 ? .refused : .lost) } }
    }

    func send(_ type: String, _ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: ["event_type": type, "event": event]) else { return }
        out?.yield(.string(String(decoding: data, as: UTF8.self)))
    }

    func close() {
        running?.cancel()
        task?.cancel(with: .goingAway, reason: nil)
    }
}
