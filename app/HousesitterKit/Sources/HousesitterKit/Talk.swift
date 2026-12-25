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
        /// Whether it was passed on, for a Mac Housesitter can't reach. The KVM reads it from what was really sent.
        public var passed: String?
        /// For one sent while it worked: "waiting", then "read" once the job under way has it.
        public var state: String?
        public var waiting: Bool { state == "waiting" }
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
        public var about: String?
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
    /// What you have written and not sent, kept apart for each Mac you ask about.
    public var draft: String { didSet { store.set(draft, forKey: box) } }
    /// The Mac you are asking about. It goes with the message, never in its words, and can be taken off.
    public var about: String?
    private let box: String
    private let kvm: KVM
    private let store: UserDefaults
    private var posting = false
    private var silent: Date?

    public init(kvm: KVM, about: String? = nil, store: UserDefaults = .standard) {
        self.about = about
        box = "draft \(kvm.url)" + (about.map { " about \($0)" } ?? "")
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
    /// The last thing said that it knows of.
    public var last: Said? { said.last { !$0.waiting } }

    public func send(_ text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend, !text.isEmpty else { return }
        draft = ""
        await post(text, about)
    }

    /// Only a message that is certain never to arrive can be sent again, so it goes as a new one.
    public func retry() async {
        guard let it = outgoing, it.state == .failed else { return }
        await post(it.text, it.about)
    }

    /// Its words go back to the box, ahead of any written since.
    public func edit() {
        guard let it = outgoing, it.state == .failed else { return }
        about = it.about
        draft = [it.text, draft].filter { !$0.isEmpty }.joined(separator: "\n\n")
        outgoing = nil
    }

    public func drop() { if outgoing?.state == .failed { outgoing = nil } }

    /// Probe only: `-taken 0.02` takes the message that long after the list jumps back to where it was before the send, sooner than any stand-in can answer.
    public func jumpedBack(_ far: Double) {
        let taken = UserDefaults.standard.double(forKey: "taken")
        guard taken > 0, let it = outgoing, it.state == .sending, it.id != jumped, Date.now.timeIntervalSince(it.triedAt) < 0.1 else { return }
        jumped = it.id
        func log(_ line: String) {
            guard let file = fopen("/tmp/listtrace.log", "a") else { return }
            fputs(String(format: "%.3f \(line) %.3f\n", Date.now.timeIntervalSince1970, Date.now.timeIntervalSince(it.triedAt)), file)
            fclose(file)
        }
        log("jumped back \(Int(far)) at")
        DispatchQueue.main.asyncAfter(deadline: .now() + taken) {
            MainActor.assumeIsolated {
                guard self.outgoing?.id == it.id else { return }
                log("took at")
                self.said.append(Said(from: .me, text: it.text, at: Date.now.formatted(.iso8601), id: it.id, about: it.about))
                self.working = true
                self.outgoing = nil
            }
        }
    }
    @ObservationIgnored private var jumped: String?

    /// Probe only: where the list is, and when a message is sent and taken. Written once the list has been still for a second, so writing can't slow it.
    public func note(_ line: String) {
        notes.append(String(format: "%.3f ", Date.now.timeIntervalSince1970) + line)
        let count = notes.count
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            MainActor.assumeIsolated {
                guard self.notes.count == count, let file = fopen("/tmp/apptrace.log", "a") else { return }
                fputs(self.notes.joined(separator: "\n") + "\n", file)
                fclose(file)
                self.notes = []
            }
        }
    }
    @ObservationIgnored private var notes: [String] = []

    private func post(_ text: String, _ about: String?) async {
        let id = UUID().uuidString.lowercased()
        note("app sent")
        outgoing = Outgoing(text: text, about: about, id: id, triedAt: .now, state: .sending)
        posting = true
        // `words` when they are about one Mac: a KVM that doesn't know `about` then refuses, instead of asking about the wrong Mac.
        var body: [String: any Sendable] = [about == nil ? "text" : "words": text, "id": id]
        body["about"] = about
        do { _ = try await kvm.ask("/api/talk", body, as: Nothing.self) } catch {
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
        let asked = Date.now
        let wait = Task { try await Task.sleep(for: .seconds(4)); late = true }
        defer { wait.cancel() }
        do {
            let got = try await kvm.ask("/api/talk", timeout: 25, as: Record.self) // the KVM gives the agent 15
            (said, working, asks, trouble, read, silent) = (got.said, got.working, got.asks, nil, true, nil)
            late = false
            slow = working && asks.isEmpty && last.map { $0.from == .me && -($0.date?.timeIntervalSinceNow ?? 0) > 60 } ?? false
            guard let it = outgoing, it.state != .failed, !posting else { return }
            if got.said.contains(where: { $0.id == it.id }) { note("app took"); outgoing = nil; return }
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
            let soon = working || silent != nil && trouble == nil || outgoing.map { $0.state != .failed } ?? false
            try? await Task.sleep(for: .seconds(soon ? 1.5 : 8))
        }
    }
}
