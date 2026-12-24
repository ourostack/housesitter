import Foundation
import Network
import Testing
@testable import HousesitterKit

/// A KVM that takes a moment to answer, and answers with how its Mac was when it was asked.
private final class SlowKVM: @unchecked Sendable {
    private let queue = DispatchQueue(label: "kvm"), listener = try! NWListener(using: .tcp, on: .any)
    private var doing = "null", asked = 0
    var looks: Int { queue.sync { asked } }

    func start() async -> String {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] line in line.start(queue: queue); read(line, Data()) }
            listener.start(queue: queue)
        }
        return "http://127.0.0.1:\(listener.port!.rawValue)"
    }

    private func read(_ line: NWConnection, _ had: Data) {
        line.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, over, _ in
            let all = had + (data ?? Data()), text = String(decoding: all, as: UTF8.self)
            guard text.contains("\r\n\r\n"), !text.hasPrefix("POST") || text.contains("\"op\"") else { if !over { read(line, all) }; return }
            if text.hasPrefix("POST") { doing = "\"power_cycle\""; return answer(line, #"{"doing":"power_cycle"}"#) }
            asked += 1
            let said = #"{"macs":[{"name":"Studio","word":"Frozen","tone":"bad","here":true,"action":["power_cycle","Restart"],"doing":\#(doing)}]}"#
            queue.asyncAfter(deadline: .now() + 0.6) { self.answer(line, said) }
        }
    }

    private func answer(_ line: NWConnection, _ body: String) {
        line.send(content: Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8), isComplete: true, completion: .contentProcessed { _ in line.cancel() })
    }
}

@MainActor @Suite struct StartTests {
    /// The list was already being asked for when Restart was pressed, so what comes back is from before it.
    @Test func whatYouStartedShowsAtOnceAndStays() async throws {
        let kvm = SlowKVM(), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set([await kvm.start()], forKey: "kvms")
        let fleet = Fleet(store: store)
        await fleet.refresh()
        let studio = try #require(fleet.macs.first)
        #expect(studio.doing == nil)
        let looks = kvm.looks
        async let before: Void = fleet.refresh()
        while kvm.looks == looks { try await Task.sleep(for: .milliseconds(5)) }
        var seen: [String?] = []
        async let started: Void = fleet.start(studio)
        while seen.last != "power_cycle", seen.count < 60 { seen.append(fleet.macs.first?.doing); try await Task.sleep(for: .milliseconds(5)) }
        #expect(seen.last == "power_cycle", "it says so as soon as the KVM has taken it")
        for _ in 0..<40 { #expect(fleet.macs.first?.doing == "power_cycle"); try await Task.sleep(for: .milliseconds(20)) }
        _ = await (before, started)
        #expect(fleet.macs.first?.doing == "power_cycle", "an older answer doesn't take it back")
    }
}
