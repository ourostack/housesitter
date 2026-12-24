import Foundation
import Observation

/// The conversation with Housesitter on one KVM. It is the agent's own record, read again while it is open. A message you
/// send is there once or not at all: it has an ID, saved with its words before the first try, and when the phone never hears
/// back, the KVM settles it (`cancel` in `device/page.py`).
@MainActor @Observable public final class Talk {
    public struct Said: Decodable, Equatable, Sendable {
        public enum From: String, Decodable, Sendable { case me, agent, app }
        public var from: From
        public var text: String
        public var at: String?
        public var id: String?
        public var date: Date? { at.flatMap { try? Date($0, strategy: .iso8601) } }
    }

    /// Something Housesitter waits for your leave to do.
    public struct Ask: Decodable, Equatable, Identifiable, Sendable {
        public var id: String
        public var text: String
    }

    public struct Outgoing: Codable, Equatable, Sendable {
        public enum State: String, Codable, Sendable { case sending, unsure, failed }
        public var text: String
        public var id: String
        public var triedAt: Date
        public var state: State
        public var why: String?
    }

    struct Record: Decodable, Sendable {
        var said: [Said] = []
        var working = false
        var asks: [Ask] = []
    }

    public private(set) var said: [Said] = []
    public private(set) var working = false
    /// It has had your message for more than a minute, and most answers take ten seconds.
    public private(set) var slow = false
    public private(set) var asks: [Ask] = []
    public private(set) var outgoing: Outgoing? { didSet { store.set(try? JSONEncoder().encode(outgoing), forKey: "outgoing \(kvm.url)") } }
    public private(set) var trouble: String?
    /// Whether the record has been read at all yet.
    public private(set) var read = false
    /// What you have written and not sent, kept apart for each Mac you ask about.
    public var draft: String { didSet { store.set(draft, forKey: box) } }
    /// Written for you when you ask from a Mac's page, since Housesitter can't tell which one you were looking at.
    public let opening: String
    private let box: String
    private let kvm: KVM
    private let store: UserDefaults
    private var posting = false
    private var silent: Date?

    public init(kvm: KVM, about: String? = nil, store: UserDefaults = .standard) {
        opening = about.map { "About \($0): " } ?? ""
        box = "draft \(kvm.url)" + (about.map { " about \($0)" } ?? "")
        self.kvm = kvm
        self.store = store
        let kept = store.string(forKey: box) ?? ""
        draft = kept.isEmpty ? opening : kept
        outgoing = store.data(forKey: "outgoing \(kvm.url)").flatMap { try? JSONDecoder().decode(Outgoing.self, from: $0) }
        if outgoing?.state == .sending { outgoing?.state = .unsure } // the app closed before it heard
    }

    public var canSend: Bool { !working && outgoing == nil }

    public func send(_ text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend, !text.isEmpty else { return }
        draft = ""
        await post(text)
    }

    /// Only a message that is certain never to arrive can be sent again, so it goes as a new one.
    public func retry() async {
        guard let text = outgoing?.text, outgoing?.state == .failed else { return }
        await post(text)
    }

    /// Its words go back to the box, ahead of any written since.
    public func edit() {
        guard let text = outgoing?.text, outgoing?.state == .failed else { return }
        draft = [text, draft].filter { !$0.isEmpty }.joined(separator: "\n\n")
        outgoing = nil
    }

    public func drop() { if outgoing?.state == .failed { outgoing = nil } }

    private func post(_ text: String) async {
        let id = UUID().uuidString.lowercased()
        outgoing = Outgoing(text: text, id: id, triedAt: .now, state: .sending)
        posting = true
        do { _ = try await kvm.ask("/api/talk", ["text": text, "id": id], as: Nothing.self) } catch {
            let error = error as? KVMError
            if error?.refused == true { fail(error?.said) } else { outgoing?.state = .unsure }
        }
        posting = false
        await refresh()
    }

    private func fail(_ why: String?) {
        outgoing?.state = .failed
        outgoing?.why = why
    }

    public func answer(_ ask: Ask, allow: Bool) async {
        do {
            _ = try await kvm.ask("/api/talk", ["ask": ask.id, "allow": allow], as: Nothing.self)
            await refresh()
        } catch { trouble = "Not sent. \((error as? KVMError)?.said ?? unreachable)" }
    }

    /// The Mac it runs beside, when that is what can't be reached (``Fleet/sitterDown``).
    public var down: String?
    private var unreachable: String {
        down.map { "Can’t reach Housesitter. It runs beside \($0), and nothing there is answering. You can still look at your other Macs." }
            ?? "Can’t reach Housesitter right now. Check that Tailscale is on."
    }

    public func refresh() async {
        do {
            let got = try await kvm.ask("/api/talk", as: Record.self)
            (said, working, asks, trouble, read, silent) = (got.said, got.working, got.asks, nil, true, nil)
            slow = working && asks.isEmpty && said.last.map { $0.from == .me && -($0.date?.timeIntervalSinceNow ?? 0) > 60 } ?? false
            guard let it = outgoing, it.state != .failed, !posting else { return }
            if got.said.contains(where: { $0.id == it.id }) { outgoing = nil; return }
            struct Settled: Decodable, Sendable { var sent: Bool }
            // If it never got there, now it never will.
            let sent = try await kvm.ask("/api/talk", ["cancel": it.id], as: Settled.self).sent
            guard outgoing?.id == it.id else { return }
            if sent { outgoing?.state = .sending } else { fail(nil) }
        } catch {
            silent = silent ?? .now
            if -(silent?.timeIntervalSinceNow ?? 0) >= Fleet.patience { trouble = (error as? KVMError)?.said ?? unreachable }
        }
    }

    /// Reads it again and again while someone looks.
    public func follow() async {
        silent = nil
        while !Task.isCancelled {
            await refresh()
            let soon = working || silent != nil && trouble == nil || outgoing.map { $0.state != .failed } ?? false
            try? await Task.sleep(for: .seconds(soon ? 1.5 : 8))
        }
    }
}
