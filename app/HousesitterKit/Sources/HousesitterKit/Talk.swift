import Foundation
import Observation

/// The conversation with Housesitter on one KVM. It is the agent's own record, read again while it is open. A message you
/// send is there once or not at all: it has an ID, saved with its words before the first try, and when the phone never hears
/// back, the KVM settles it (`cancel` in `device/page.py`).
@MainActor @Observable public final class Talk {
    public struct Said: Codable, Equatable, Sendable {
        public enum From: String, Codable, Sendable { case me, agent, app }
        public var from: From
        public var text: String
        public var at: String?
        public var id: String?
        /// The Mac you asked about.
        public var about: String?
        /// The agent on another Mac that this went to, or that says it. Nil for Housesitter's own.
        public var who: String?
        /// Whether that agent has it. The KVM says so only once that Mac has.
        public var passed: String?
        /// It can still be taken back.
        public var back: Bool?
        /// For one sent while it worked: "waiting", then "read" once the job under way has it.
        public var state: String?
        public var waiting: Bool { state == "waiting" }
        /// The same message in the phone's copy and in the record, whatever has become of it since.
        public struct Key: Hashable, Sendable { var from: From, id: String?, text: String }
        public var key: Key { Key(from: from, id: id, text: text) }
        public var date: Date? { at.flatMap { try? Date($0, strategy: .iso8601) } }
    }

    /// Something Housesitter waits for your leave to do.
    public struct Ask: Decodable, Equatable, Identifiable, Sendable {
        public var id: String
        public var text: String
    }

    public struct Outgoing: Codable, Equatable, Sendable {
        public enum State: String, Codable, Sendable { case sending, unsure, failed, which }
        public var text: String
        public var about: String?
        /// The agent it is for, when you wrote to one about something you asked for.
        public var to: String?
        public var piece: Piece?
        public var id: String
        public var triedAt: Date
        public var state: State
        public var why: String?
        /// The Macs to choose from, when more than one has the name.
        public var which: [KVMError.Which]?
    }

    /// Something you asked for, or one part of it, and where its agent gets messages.
    public struct Piece: Codable, Hashable, Sendable {
        public var agent: String
        public var to: String
        public var words: String
        public var part: String?

        public init(agent: String, to: String, words: String, part: String? = nil) {
            (self.agent, self.to, self.words, self.part) = (agent, to, words, part)
        }

        var opening: String {
            let short = { (text: String) in
                let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
                return line.count > 300 ? line.prefix(300) + "…" : line
            }
            return (part.map { "About “\(short($0))”, part of what I asked for: “\(short(words))”" } ?? "About what I asked for: “\(short(words))”") + "\n\n"
        }
    }

    struct Record: Decodable, Sendable {
        var said: [Said] = []
        var working = false
        var asks: [Ask] = []
    }

    /// How much of a long conversation is open: from which message, and how many that was. A place in the record won't do. The
    /// phone's copy starts later than the record, and the record drops its oldest messages as new ones come.
    public struct Opened: Equatable, Sendable {
        /// The chat lays out every message it is given, and with hundreds the phone takes seconds to read it out.
        public static let few = 12
        let key: Said.Key
        let count: Int

        public init?(_ said: [Said], from start: Int) {
            guard said.indices.contains(start) else { return nil }
            (key, count) = (said[start].key, said.count - start)
        }

        /// Where the conversation starts on screen. What is open stays open as answers come, however many while someone is
        /// reading back in it. At its end, when more come at once than were open, as many as before are open. A turn keeps its
        /// question, and what still waits is shown.
        public static func start(_ said: [Said], _ opened: Opened?, reading: Bool = false) -> Int {
            let few = max(0, said.count - max(few, opened?.count ?? 0))
            let kept = opened.flatMap { opened in
                (reading ? said.prefix(few + 1).lastIndex { $0.key == opened.key } : nil)
                    ?? said.indices.first { $0 >= few - Self.few && said[$0].key == opened.key }
            } ?? few
            let edge = min(kept, max(0, said.count - Self.few), said.firstIndex(where: \.waiting) ?? kept)
            guard edge > 0, let turn = said[edge].id else { return edge }
            return said[..<edge].lastIndex { $0.from == .me && $0.id == turn } ?? edge
        }
    }

    /// What was said: as the phone last read it, until it is read again.
    public private(set) var said: [Said] = [] { didSet { if said != oldValue { store.set(try? JSONEncoder().encode(Array(said.suffix(60))), forKey: "said \(kvm.url)") } } }
    public private(set) var working = false
    /// It has had your message for more than a minute. From a cold start an answer takes minutes.
    public private(set) var slow = false
    public private(set) var asks: [Ask] = []
    public private(set) var outgoing: Outgoing? { didSet { store.set(try? JSONEncoder().encode(outgoing), forKey: "outgoing \(kvm.url)") } }
    public private(set) var trouble: String?
    /// Whether the record has been read since this opened.
    public private(set) var read = false
    /// It has been asked for the record and is slow to give it.
    public private(set) var late = false
    /// What you have written and not sent, kept apart for each Mac and each thing you ask about.
    public var draft: String { didSet { if draft.isEmpty { store.removeObject(forKey: box) } else { store.set(draft, forKey: box) } } }
    /// The Mac you are asking about. It goes with the message, never in its words, and can be taken off.
    public var about: String? { didSet { if about == nil { piece = nil } } }
    /// What you asked for that this is about. It goes ahead of your words, for the agent that has it, and is never in the box.
    public private(set) var piece: Piece?
    private let box: String
    private let kvm: KVM
    private let store: UserDefaults
    private var posting = false
    private var silent: Date?

    public init(kvm: KVM, about: String? = nil, piece: Piece? = nil, store: UserDefaults = .standard) {
        self.about = about
        self.piece = piece
        box = "draft \(kvm.url)" + (about.map { " about \($0)" } ?? "") + (piece.map { " \($0.to) \($0.words) \($0.part ?? "")" } ?? "")
        self.kvm = kvm
        self.store = store
        let kept = store.string(forKey: box) ?? "", old = about.map { "About \($0): " } ?? ""
        draft = old.isEmpty || !kept.hasPrefix(old) ? kept : String(kept.dropFirst(old.count)) // builds up to 6 wrote the Mac's name here
        said = store.data(forKey: "said \(kvm.url)").flatMap { try? JSONDecoder().decode([Said].self, from: $0) } ?? []
        outgoing = store.data(forKey: "outgoing \(kvm.url)").flatMap { try? JSONDecoder().decode(Outgoing.self, from: $0) }
        if outgoing?.state == .sending { outgoing?.state = .unsure } // the app closed before it heard
    }

    /// While it works too: what you send goes into the job under way.
    public var canSend: Bool { outgoing == nil && asks.isEmpty }
    /// The last thing said that it knows of. What went to another Mac's agent it never sees.
    public var last: Said? { said.last { !$0.waiting && $0.who == nil } }

    public func send(_ text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend, !text.isEmpty else { return }
        draft = ""
        await post((piece?.opening ?? "") + text, about, to: piece?.to, piece)
    }

    /// Only a message that is certain never to arrive can be sent again, so it goes as a new one.
    public func retry() async {
        guard let it = outgoing, it.state == .failed else { return }
        await post(it.text, it.about, to: it.to, it.piece)
    }

    /// The Mac you meant, of those with one name.
    public func choose(_ mac: KVMError.Which) async {
        guard let it = outgoing, it.state == .which else { return }
        await post(it.text, it.about, to: mac.to)
    }

    /// Takes back what no agent has yet. The record then says whether it may have been seen.
    public func takeBack(_ id: String) async {
        do {
            _ = try await kvm.ask("/api/talk", ["take_back": id], as: Nothing.self)
            await refresh()
        } catch { trouble = "Not taken back. \((error as? KVMError)?.said ?? unreachable)" }
    }

    /// Its words go back to the box, ahead of any written since.
    public func edit() {
        guard let it = outgoing, it.state == .failed || it.state == .which else { return }
        about = it.about
        piece = it.piece // or it would go to whoever this chat was opened for
        let words = piece.map { String(it.text.dropFirst($0.opening.count)) } ?? it.text
        draft = [words, draft].filter { !$0.isEmpty }.joined(separator: "\n\n")
        outgoing = nil
    }

    public func drop() { if outgoing?.state == .failed { outgoing = nil } }

    private func post(_ text: String, _ about: String?, to: String? = nil, _ piece: Piece? = nil) async {
        let id = UUID().uuidString.lowercased()
        outgoing = Outgoing(text: text, about: about, to: to, piece: piece, id: id, triedAt: .now, state: .sending)
        posting = true
        // `message` when it is about one Mac: an older KVM, which would give it to Housesitter, then refuses.
        var body: [String: any Sendable] = [about == nil ? "text" : "message": text, "id": id]
        body["about"] = about
        body["to"] = to
        do { _ = try await kvm.ask("/api/talk", body, as: Nothing.self) } catch {
            let error = error as? KVMError
            if let which = error?.which, !which.isEmpty { outgoing?.state = .which; outgoing?.which = which } else if error?.refused == true { fail(error?.said) } else { outgoing?.state = .unsure }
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
        let asked = Date.now
        let wait = Task { try await Task.sleep(for: .seconds(4)); late = true }
        defer { wait.cancel() }
        do {
            let got = try await kvm.ask("/api/talk", timeout: 25, as: Record.self) // the KVM gives the agent 15
            (said, working, asks, trouble, read, silent) = (got.said, got.working, got.asks, nil, true, nil)
            late = false
            slow = working && asks.isEmpty && last.map { $0.from == .me && -($0.date?.timeIntervalSinceNow ?? 0) > 60 } ?? false
            guard let it = outgoing, it.state != .failed, it.state != .which, !posting else { return }
            if got.said.contains(where: { $0.id == it.id }) { outgoing = nil; return }
            struct Settled: Decodable, Sendable { var sent: Bool }
            // If it never got there, now it never will.
            let sent = try await kvm.ask("/api/talk", ["cancel": it.id], as: Settled.self).sent
            guard outgoing?.id == it.id else { return }
            if sent { outgoing?.state = .sending } else { fail(nil) }
        } catch {
            silent = silent ?? asked
            if -(silent?.timeIntervalSinceNow ?? 0) >= Fleet.patience {
                let error = error as? KVMError
                trouble = error?.said ?? (error?.slow == true && down == nil ? "Housesitter isn’t answering right now. Its KVM is busy or restarting. Still trying." : unreachable)
            }
        }
    }

    /// Reads it again and again while someone looks.
    public func follow() async {
        silent = nil
        while !Task.isCancelled {
            await refresh()
            let soon = working || silent != nil && trouble == nil || outgoing.map { $0.state != .failed && $0.state != .which } ?? false
            try? await Task.sleep(for: .seconds(soon ? 1.5 : 8))
        }
    }
}
