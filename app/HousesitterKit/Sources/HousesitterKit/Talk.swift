import Foundation
import Observation

/// The conversation with Housesitter. It is the agent's own record, read again while it is open. A message you send is there
/// once or not at all: it has an ID, saved with its words before the first try, and when the phone never hears back, the KVM
/// settles it (`cancel` in `device/page.py`).
///
/// One Housesitter can live on several KVMs, which can't reach each other, so the phone holds the conversation together: it
/// shows what was said on all of them as one, sends to the first that answers, and tells that one what was said on the others.
/// A message to a KVM that went silent goes to another. The first holds its copy when it is back, until the phone takes that
/// back. Once the phone has seen a message in a KVM's record it never moves it, and tells that KVM so, which then answers it
/// even if nobody looks again. Only a KVM that can hold and give back is ever moved away from.
@MainActor @Observable public final class Talk {
    public struct Said: Codable, Equatable, Sendable {
        public enum From: String, Codable, Sendable { case me, agent, app }
        public var from: From
        public var text: String
        public var at: String?
        public var id: String?
        /// The Mac you asked about.
        public var about: String?
        /// For one sent while it worked: "waiting", then "read" once the job under way has it.
        public var state: String?
        /// It waits, and its KVM won't start on it before a phone says that no other did.
        var held: Bool?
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
        /// The KVM that asked, which is the one your answer goes to.
        public var kvm: URL?
        enum CodingKeys: String, CodingKey { case id, text }
    }

    public struct Outgoing: Codable, Equatable, Sendable {
        public enum State: String, Codable, Sendable { case sending, unsure, failed }
        public var text: String
        public var about: String?
        public var id: String
        public var triedAt: Date
        public var state: State
        public var why: String?
        /// It failed, but the agent may have acted on it, so sending it again may do it twice.
        public var mayBeDone: Bool?
        /// Where it was sent, and where before that. Nil from a build that knew one KVM.
        var kvm: URL?
        var tried: [URL]?
        /// The KVM said it has it.
        var taken: Bool?
        /// The phone is asking for it back, so where it is missing it may have been given back.
        var taking: Bool?
        /// This KVM was sent it, and may have it.
        var posted: Bool?
        /// This KVM said it did nothing with it.
        var untaken: Bool?
        /// Left with a KVM that showed it in its record.
        var seen: Bool?
        /// Recent enough to go again without asking you, once it can't arrive any more.
        var fresh: Bool { -triedAt.timeIntervalSinceNow < 120 }
    }

    struct Record: Decodable, Sendable {
        var said: [Said] = []
        var working = false
        var asks: [Ask] = []
        /// It can hold a message and give it back. Nil from a KVM with an older page.
        var moves: Bool?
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
    public private(set) var said: [Said] = []
    public private(set) var working = false
    /// It has had your message for more than a minute. From a cold start an answer takes minutes.
    public private(set) var slow = false
    public private(set) var asks: [Ask] = []
    public private(set) var outgoing: Outgoing? { didSet { if owns { store.set(try? JSONEncoder().encode(outgoing), forKey: "outgoing \(kvm.url)") } } }
    public private(set) var trouble: String?
    /// Whether the record has been read since this opened.
    public private(set) var read = false
    /// It has been asked for the record and is slow to give it.
    public private(set) var late = false
    /// What you have written and not sent, kept apart for each Mac or part you ask about.
    public var draft: String { didSet { store.set(draft, forKey: box) } }
    /// The Mac you are asking about. It goes with the message, never in its words, and can be taken off.
    public var about: String?
    private let box: String
    private let kvm: KVM
    private let store: UserDefaults
    private var posting = false
    private var moving = false
    private let token = UUID().uuidString
    /// A chat you left goes on for a while (``finish(for:)``). The one opened after it takes over, and only that one keeps what is on its way.
    private var owns: Bool { store.string(forKey: "chat").map { $0 == token } ?? true }
    /// The other KVMs this Housesitter lives on (``Fleet/strands``).
    public var others: [KVM] = [] {
        didSet {
            guard others != oldValue else { return }
            takeOver()
            for kvm in others {
                if records[kvm.url] == nil { records[kvm.url] = Record(said: Self.kept(kvm, store)) }
                // What was on its way when the app last had this one first.
                if outgoing == nil, var it = Self.unsent(kvm, store) {
                    it.kvm = it.kvm ?? kvm.url
                    outgoing = it
                    store.removeObject(forKey: "outgoing \(kvm.url)")
                }
            }
            show()
        }
    }
    /// The KVMs the app already knows to be silent.
    public var lost: Set<URL> = []
    private var records: [URL: Record] = [:]
    /// Since when each KVM has been asked without an answer.
    private var silent: [URL: Date] = [:]
    private var failedReads: [URL: Int] = [:]
    var now: () -> Date = { .now }
    private var answered: Set<URL> = []
    /// When this phone first saw each message held that it knows nothing of.
    private var heldSince: [String: Date] {
        get { store.dictionary(forKey: "held") as? [String: Date] ?? [:] }
        set { store.set(newValue.filter { -$0.value.timeIntervalSinceNow < 30 * 86_400 }, forKey: "held") }
    }
    /// The KVM told to go ahead with each message that more than one may hold, and whether it said that it does.
    private var released: [String: (kvm: URL, sure: Bool)] = [:]
    private var settling: Set<String> = []
    /// How long another phone gets to send on what it took from a KVM.
    var holding: TimeInterval = 60
    /// The messages that went to another KVM, by the one that has yet to give them back.
    private var owed: [String: [String]] {
        get { store.dictionary(forKey: "owed") as? [String: [String]] ?? [:] }
        set { store.set(newValue, forKey: "owed") }
    }
    /// The messages left with each KVM to answer, until its record shows them and it knows that no other will.
    private var theirs: [String: [Outgoing]] {
        get { store.data(forKey: "theirs").flatMap { try? JSONDecoder().decode([String: [Outgoing]].self, from: $0) } ?? [:] }
        set { store.set(try? JSONEncoder().encode(newValue), forKey: "theirs") }
    }
    private func leave(_ it: Outgoing, with kvm: URL, seen: Bool = false) {
        var it = it
        it.seen = seen
        if theirs[kvm.absoluteString]?.contains(where: { $0.id == it.id }) != true { theirs[kvm.absoluteString, default: []].append(it) }
        outgoing = nil
    }
    /// Those no KVM has shown yet.
    private var unseen: [Outgoing] { theirs.values.joined().filter { $0.seen != true } }
    /// The first ID of a message that had to get another.
    private var renamed: [String: String] {
        get { store.dictionary(forKey: "renamed") as? [String: String] ?? [:] }
        set { store.set(newValue, forKey: "renamed") }
    }
    /// The KVMs that can hold a message and give it back.
    private var movable: Set<String> {
        get { Set(store.stringArray(forKey: "movable") ?? []) }
        set { store.set(newValue.sorted(), forKey: "movable") }
    }
    private var moveAgain = Date.distantPast

    /// `starting` is what the box says before you write, such as which part of what you asked for you mean.
    public init(kvm: KVM, about: String? = nil, starting: String = "", store: UserDefaults = .standard) {
        self.about = about
        box = "draft \(kvm.url)" + (starting.isEmpty ? about.map { " about \($0)" } ?? "" : " \(starting)")
        self.kvm = kvm
        self.store = store
        let kept = store.string(forKey: box) ?? "", old = about.map { "About \($0): " } ?? ""
        draft = kept.isEmpty ? starting : old.isEmpty || !kept.hasPrefix(old) ? kept : String(kept.dropFirst(old.count)) // builds up to 6 wrote the Mac's name here
        said = Self.kept(kvm, store)
        outgoing = Self.unsent(kvm, store)
        records[kvm.url] = Record(said: said)
    }

    private static func kept(_ kvm: KVM, _ store: UserDefaults) -> [Said] {
        store.data(forKey: "said \(kvm.url)").flatMap { try? JSONDecoder().decode([Said].self, from: $0) } ?? []
    }

    private static func unsent(_ kvm: KVM, _ store: UserDefaults) -> Outgoing? {
        guard var it = store.data(forKey: "outgoing \(kvm.url)").flatMap({ try? JSONDecoder().decode(Outgoing.self, from: $0) }) else { return nil }
        if it.state == .sending { it.state = .unsure } // the app closed before it heard
        return it
    }

    private func takeOver() {
        guard store.string(forKey: "chat") != token else { return }
        store.set(token, forKey: "chat")
        outgoing = Self.unsent(kvm, store)
    }

    private var all: [KVM] { [kvm] + others.filter { $0 != kvm } }
    /// Once its chat has answered, only silence there counts: the list of Macs can be slow by itself.
    /// Moving a message still uses the first 15 seconds of silence. An unconfirmed initial warning separately needs
    /// two failed reads: one request can spend 25 seconds waiting without proving the connection won't wake.
    private func gone(_ kvm: KVM) -> Bool {
        silent[kvm.url].map { now().timeIntervalSince($0) >= Fleet.patience } ?? false || !answered.contains(kvm.url) && lost.contains(kvm.url)
    }
    /// Silent for good, as far as the phone can tell, and not only slow to read out its chat.
    private func dead(_ kvm: KVM) -> Bool {
        gone(kvm) && (lost.contains(kvm.url) || silent[kvm.url].map { now().timeIntervalSince($0) > 45 } ?? false)
    }
    private func answers(_ kvm: KVM) -> Bool { answered.contains(kvm.url) && !gone(kvm) }
    /// The KVM a new message goes to: where it is at work, so the message reaches that, or the first that answers.
    private var target: KVM {
        all.first { answers($0) && records[$0.url]?.working == true } ?? all.first(where: answers) ?? all.first { !gone($0) } ?? kvm
    }

    /// While it works too: what you send goes into the job under way.
    public var canSend: Bool { outgoing == nil && asks.isEmpty }
    /// The last thing said that it has read.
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

    private func post(_ text: String, _ about: String?) async {
        takeOver()
        outgoing = Outgoing(text: text, about: about, id: UUID().uuidString.lowercased(), triedAt: now(), state: .sending, kvm: target.url)
        posting = true
        // It may have opened a moment ago: the first KVM, which may be at work, gets the time to answer before another is asked instead.
        for _ in 0..<40 where all.count > 1 && !answers(kvm) && !gone(kvm) { try? await Task.sleep(for: .seconds(0.2)) }
        let to = target
        outgoing?.kvm = to.url
        await deliver(to)
    }

    private func deliver(_ kvm: KVM) async {
        guard owns, let it = outgoing else { return posting = false }
        posting = true
        defer { posting = false }
        silent[kvm.url] = silent[kvm.url] ?? now()
        var body: [String: any Sendable] = ["text": it.text, "id": it.id]
        body["about"] = it.about
        if all.count > 1, movable.contains(kvm.url.absoluteString) {
            body["moves"] = true
            await bring(kvm)
        }
        guard owns, outgoing?.id == it.id else { return }
        outgoing?.posted = true
        outgoing?.untaken = nil
        do {
            _ = try await kvm.ask("/api/talk", body, as: Nothing.self)
            silent[kvm.url] = nil
            if outgoing?.id == it.id { outgoing?.taken = true }
        } catch where outgoing?.id == it.id {
            let error = error as? KVMError
            if error?.status == 410, all.count > 1, it.fresh { // it gave this back to a phone that had stopped listening
                rename()
                return await deliver(kvm)
            }
            if error?.refused == true { fail(error?.said) } else { outgoing?.state = .unsure }
            if error?.untaken == true, it.posted != true {
                outgoing?.posted = nil
                outgoing?.untaken = true
            }
        } catch {}
        posting = false
        await read(kvm)
    }

    /// Tells this one what was said on the others. Without an answer it goes along with the next message.
    private func bring(_ kvm: KVM) async {
        let key = "told \(kvm.url)", told = store.stringArray(forKey: key) ?? []
        let news = Self.before(kvm.url, merged, told: Set(told))
        guard !news.rows.isEmpty, (try? await kvm.ask("/api/talk", ["before": news.rows, "more": news.more], timeout: 5, as: Nothing.self)) != nil else { return }
        store.set(Array((told + news.keys).suffix(2000)), forKey: key)
    }

    private func fail(_ why: String?) {
        outgoing?.state = .failed
        outgoing?.why = why
    }

    public func answer(_ ask: Ask, allow: Bool) async {
        do {
            let kvm = all.first { $0.url == ask.kvm } ?? kvm
            _ = try await kvm.ask("/api/talk", ["ask": ask.id, "allow": allow], as: Nothing.self)
            await read(kvm)
        } catch { trouble = "Not sent. \((error as? KVMError)?.said ?? unreachable)" }
    }

    /// The Mac it runs beside, when that is what can't be reached (``Fleet/sitterDown``).
    public var down: String?
    private var unreachable: String {
        down.map { "Can’t reach Housesitter. It runs beside \($0), and nothing there is answering. You can still look at your other Macs." }
            ?? "Can’t reach Housesitter right now. Check that Tailscale is on."
    }

    public func refresh() async {
        await withTaskGroup(of: Void.self) { group in for kvm in all { group.addTask { await self.read(kvm) } } }
        await move()
    }

    private struct Settled: Decodable, Sendable { var sent: Bool }
    private struct Has: Decodable, Sendable { var has: Bool? }

    private func read(_ kvm: KVM) async {
        let url = kvm.url, asked = now()
        silent[url] = silent[url] ?? asked
        let wait = Task { try await Task.sleep(for: .seconds(4)); if !all.contains(where: { $0 != kvm && answers($0) }) { late = true } }
        defer { wait.cancel(); show() }
        do {
            for id in owed[url.absoluteString] ?? [] {
                do { _ = try await kvm.ask("/api/talk", ["cancel": id, "moved": true], timeout: 5, as: Settled.self) } catch let error as KVMError where error.refused {} catch { continue }
                owed[url.absoluteString]?.removeAll { $0 == id }
            }
            var got = try await kvm.ask("/api/talk", timeout: 25, as: Record.self) // the KVM gives the agent 15
            let dates = store.dictionary(forKey: "dated \(url)") as? [String: String] ?? [:], dated = Self.dated(got.said, was: dates)
            got.said = dated.said
            if dated.dates != dates { store.set(dated.dates, forKey: "dated \(url)") }
            if got.said != records[url]?.said { store.set(try? JSONEncoder().encode(Array(got.said.suffix(60))), forKey: "said \(url)") }
            (records[url], silent[url], trouble, read, late) = (got, nil, nil, true, false)
            failedReads[url] = nil
            answered.insert(url)
            if movable.contains(url.absoluteString) != (got.moves == true) { if got.moves == true { movable.insert(url.absoluteString) } else { movable.remove(url.absoluteString) } }
            let back = owed[url.absoluteString] ?? []
            if let it = outgoing, let row = got.said.first(where: { $0.id == it.id && !($0.waiting && (moving || back.contains(it.id))) }) {
                // A chat closed midway may still be asking for it back. The KVM settles which came first.
                let has = try await row.waiting && it.taking == true ? kvm.ask("/api/talk", ["go": it.id], as: Has.self).has == true : true
                if has, outgoing?.id == it.id { if row.waiting, got.moves == true { leave(it, with: url, seen: true) } else { outgoing = nil } }
            }
            for it in theirs[url.absoluteString] ?? [] { try await hear(it, kvm, got) }
            for row in got.said where row.held == true { if let id = row.id { try await settle(id, kvm) } }
            guard owns, let it = outgoing, it.state != .failed, !posting, !moving, it.kvm == url || it.kvm == nil && kvm == self.kvm else { return }
            if it.tried != nil, it.taking != true { outgoing?.state = .unsure; return } // `move` sends it here again, with the same ID
            // If it never got there, now it never will.
            let sent = try await kvm.ask("/api/talk", ["cancel": it.id], as: Settled.self).sent
            guard outgoing?.id == it.id, outgoing?.kvm == it.kvm else { return }
            // The KVM was only away for a moment, so it goes again by itself, once. Hours later you decide.
            let again = it.taking == true || all.count > 1 && got.moves == true && renamed[it.id] == nil
            if sent { outgoing?.state = .sending } else if again, it.fresh {
                rename()
                await deliver(kvm)
            } else { fail(nil) }
        } catch {
            if now().timeIntervalSince(asked) > 45 {
                silent[url] = now() // the phone slept through it, which says nothing about the KVM
                failedReads[url] = nil
            } else { failedReads[url, default: 0] += 1 }
            let error = error as? KVMError
            // Only an initially unknown connection needs another try. A loaded chat and definite
            // KVM explanations keep the existing silence deadline.
            guard all.allSatisfy(gone),
                  read || error?.said != nil || error?.refused == true ||
                  all.allSatisfy({ lost.contains($0.url) || failedReads[$0.url, default: 0] > 1 }) else { return }
            trouble = error?.said ?? (error?.slow == true && down == nil ? "Housesitter isn’t answering right now. Its KVM is busy or restarting. Still trying." : unreachable)
        }
    }

    /// What became of a message left with this KVM. If it has no trace of it, you can send it again.
    private func hear(_ it: Outgoing, _ kvm: KVM, _ got: Record) async throws {
        let key = kvm.url.absoluteString
        if let row = got.said.first(where: { $0.id == it.id }) {
            if row.waiting, got.moves == true { guard try await kvm.ask("/api/talk", ["go": it.id], as: Has.self).has == true else { return } }
        } else {
            guard owns, outgoing == nil else { return }
            let sent = try await kvm.ask("/api/talk", ["cancel": it.id, "moved": true], as: Settled.self).sent
            guard outgoing == nil else { return }
            if sent {
                guard !it.fresh, !got.working else { return } // it may only just have begun
                if theirs[key]?.contains(where: { $0.id == it.id }) == true {
                    outgoing = Outgoing(text: it.text, about: it.about, id: it.id, triedAt: it.triedAt, state: .failed, mayBeDone: true, kvm: kvm.url)
                }
                theirs[key]?.removeAll { $0.id == it.id }
                return
            }
            // A record this long may only have dropped it.
            let dropped = got.said.count > 60 && got.said.first?.date.map { $0 > it.triedAt } == true
            if !dropped, theirs[key]?.contains(where: { $0.id == it.id }) == true {
                outgoing = Outgoing(text: it.text, about: it.about, id: it.id, triedAt: it.triedAt, state: .failed, kvm: kvm.url)
            }
        }
        theirs[key]?.removeAll { $0.id == it.id }
    }

    /// A KVM never takes a message again that it gave back, so that goes to it as a new one.
    private func rename() {
        guard let it = outgoing else { return }
        let id = UUID().uuidString.lowercased()
        renamed[id] = renamed[it.id] ?? it.id
        outgoing?.id = id
        outgoing?.taking = nil
        outgoing?.posted = nil
    }

    /// Says what becomes of a message this KVM holds, once that is known: another has it, or none has and it goes ahead here.
    /// This phone sent it elsewhere, or knows nothing of it.
    private func settle(_ id: String, _ kvm: KVM) async throws {
        guard settling.insert(id).inserted else { return } // the next look sees what came of it
        defer { settling.remove(id) }
        let others = all.filter { $0 != kvm }, other = released[id].flatMap { $0.kvm == kvm.url ? nil : $0 }
        if other?.sure == true || others.contains(where: { records[$0.url]?.said.contains { $0.id == id && $0.held != true } ?? false }) {
            _ = try await kvm.ask("/api/talk", ["cancel": id, "moved": true], as: Settled.self)
        } else if other == nil, foreign(id, kvm.url) {
            // Another phone may have taken it from here and not sent it on yet.
            let since = heldSince[id] ?? .now
            if heldSince[id] == nil { heldSince[id] = since }
            if others.allSatisfy(answers), -since.timeIntervalSinceNow >= holding {
                released[id] = (kvm.url, false) // if its reply is lost, it may have begun, so the others go on holding theirs
                let has = try await kvm.ask("/api/talk", ["go": id], as: Has.self).has == true
                released[id] = has ? (kvm.url, true) : nil
            }
        }
    }

    /// What the others hold may have waited only for this one to answer, and the chat may be closed before they are read again.
    private func settleOthers(_ kvm: KVM) async {
        for other in all where other != kvm {
            for row in records[other.url]?.said ?? [] where row.held == true && answers(other) { if let id = row.id { try? await settle(id, other) } }
        }
    }

    /// Whether another phone sent this message, or this one before the app was installed again.
    private func foreign(_ id: String, _ kvm: URL) -> Bool {
        outgoing?.id != id && owed[kvm.absoluteString]?.contains(id) != true && theirs[kvm.absoluteString]?.contains { $0.id == id } != true
    }

    /// `kept`: it has the message, or its agent may. `unsure`: something there answers, and doesn't say.
    private enum Back { case given, kept, unsure, silence, offline }

    /// Asks a KVM to give a message back. It is silent only if nothing on it answers while another does: or is it the phone that has no network?
    private func takeBack(_ id: String, _ kvm: KVM, while other: KVM) async -> Back {
        async let up = there(kvm), online = there(other)
        for timeout in [4.0, 20] {
            do { return try await kvm.ask("/api/talk", ["cancel": id, "moved": true], timeout: timeout, as: Settled.self).sent ? .kept : .given } catch {
                guard let error = error as? KVMError, !error.there else { return .unsure }
                if await !online { return .offline }
                if await !up { return .silence }
            }
        }
        return .unsure
    }

    private func there(_ kvm: KVM) async -> Bool {
        do { _ = try await kvm.ask("/api/macs", timeout: 4, as: Nothing.self); return true } catch { return (error as? KVMError)?.there == true }
    }

    /// Sends what a silent KVM may never have got to one that answers.
    private func move() async {
        guard owns, !moving, let it = outgoing, it.state != .failed, !posting, moveAgain <= now(), let from = all.first(where: { $0.url == it.kvm ?? kvm.url }) else { return }
        moving = true
        defer { moving = false }
        if it.tried != nil, it.state == .unsure, answers(from) {
            moveAgain = now() + 5
            return await deliver(from)
        }
        let been = (it.tried ?? []) + [from.url]
        // One that did nothing with it gets as long to recover as one that is silent: it may be at work on what this is about.
        let quiet = silent[from.url].map { now().timeIntervalSince($0) } ?? 0, movable = self.movable.contains(from.url.absoluteString)
        guard it.untaken == true ? now().timeIntervalSince(it.triedAt) >= Fleet.patience : gone(from) && (movable || quiet > 45),
              let to = all.first(where: { !been.contains($0.url) && answers($0) }) ?? all.first(where: { $0 != from && answers($0) }) else { return }
        guard movable || it.untaken == true else { // it may have it, and could never give it back
            leave(it, with: from.url)
            return show()
        }
        moveAgain = now() + 5
        let began = now()
        if it.untaken != true { outgoing?.taking = true }
        let back = it.untaken == true ? .given : await takeBack(it.id, from, while: to)
        guard owns, outgoing?.id == it.id, outgoing?.kvm == it.kvm, outgoing?.state != .failed, !posting else { return }
        // It goes nowhere else, and you can go on. So you can when nobody says for long.
        if back == .kept || back == .unsure && silent[from.url].map({ now().timeIntervalSince($0) > 45 }) == true {
            leave(it, with: from.url)
            return show()
        }
        guard back == .given || back == .silence, !Task.isCancelled, now().timeIntervalSince(began) < 45 else { return }
        if back == .silence { owed[from.url.absoluteString, default: []].append(it.id) }
        if been.contains(to.url) { rename() }
        outgoing?.kvm = to.url
        outgoing?.tried = been
        outgoing?.taken = nil
        outgoing?.taking = nil
        outgoing?.posted = nil
        outgoing?.state = .sending
        await deliver(to)
    }

    /// Something of yours hasn't reached a KVM as far as anyone can tell, or one hasn't heard that it is to answer it.
    public var unfinished: Bool {
        if let outgoing { return outgoing.state != .failed }
        return unseen.contains(where: \.fresh) || all.contains { answers($0) && theirs[$0.url.absoluteString]?.isEmpty == false }
    }

    /// Goes on for a while after you leave the chat, so a message doesn't wait on a KVM that is down: iOS gives about 30 seconds.
    /// Returns whether a KVM has it for certain, or it is with the chat opened since. If not, you have to be told.
    public func finish(for seconds: TimeInterval = 25) async -> Bool {
        let end = Date.now + seconds, old = Set(unseen.filter { !$0.fresh }.map(\.id)) // the chat has said what became of those
        let going = Task {
            await withTaskGroup(of: Void.self) { group in
                for kvm in all {
                    group.addTask {
                        while !Task.isCancelled {
                            await self.read(kvm)
                            try? await Task.sleep(for: .seconds(1))
                        }
                    }
                }
                group.addTask { await self.keepMoving() }
            }
        }
        while owns, unfinished, Date.now < end, !Task.isCancelled { try? await Task.sleep(for: .seconds(0.2)) }
        going.cancel()
        return !owns || outgoing == nil && unseen.allSatisfy { old.contains($0.id) }
    }

    private func keepMoving() async {
        while !Task.isCancelled {
            await move()
            try? await Task.sleep(for: .seconds(1))
        }
    }

    /// A row by who said it, its message and its length.
    nonisolated private static func name(_ said: Said) -> String { "\(said.from.rawValue) \(said.id ?? "") \(said.text.count)" }

    /// A KVM without the time, as after a power cut, dates what it writes long ago. That counts from when the phone first saw it,
    /// or from the next row that has a date. `was` is the dates given before, which stay.
    nonisolated static func dated(_ said: [Said], was: [String: String], now: Date = .now) -> (said: [Said], dates: [String: String]) {
        var rows = said, dates: [String: String] = [:], next = now
        for i in said.indices.reversed() {
            guard let date = said[i].date else { continue }
            guard date < Date(timeIntervalSince1970: 1_767_225_600) else { next = min(next, date); continue } // 2026
            let name = name(said[i]), kept = was[name].flatMap { try? Date($0, strategy: .iso8601) }
            next = min(next, kept ?? next)
            rows[i].at = next.formatted(.iso8601)
            dates[name] = rows[i].at
        }
        return (rows, dates)
    }

    private var merged: [Row] {
        let quiet = all.contains(where: answers) ? Set(all.filter(dead).map(\.url)) : [], first = renamed
        let every = all.map { kvm -> (kvm: URL, said: [Said]) in
            let rows = records[kvm.url]?.said ?? []
            let left = (theirs[kvm.url.absoluteString] ?? []).filter { it in !rows.contains { $0.id == it.id } }
                .map { Said(from: .me, text: $0.text, at: $0.triedAt.formatted(.iso8601), id: $0.id, about: $0.about) }
            return (kvm: kvm.url, said: (rows + left).map { row in
                var row = row
                row.id = row.id.map { first[$0] ?? $0 }
                return row
            })
        }
        let stuck = { (row: Row) in row.said.held == true && !quiet.contains(row.kvm) && self.foreign(row.said.id ?? "", row.kvm) && self.all.contains { $0.url != row.kvm && self.dead($0) } }
        return Self.merge(every, silent: quiet).flatMap { row in
            stuck(row) ? [row, Row(said: Said(from: .app, text: "This came from another phone, which may have sent it to another KVM too. Housesitter reads it once that phone opens this chat, or that KVM is back. Ask again if you need it now.", id: row.said.id), kvm: row.kvm)] : [row]
        }
    }

    private func show() {
        let now = merged.map(\.said)
        if said != now { said = now }
        // What a silent KVM last said of its work holds up nothing while another answers.
        let live = all.contains(where: answers) ? all.filter { !dead($0) } : all
        working = live.contains { records[$0.url]?.working == true }
        asks = live.flatMap { kvm in (records[kvm.url]?.asks ?? []).map { Ask(id: $0.id, text: $0.text, kvm: kvm.url) } }
        slow = working && asks.isEmpty && last.map { $0.from == .me && -($0.date?.timeIntervalSinceNow ?? 0) > 60 } ?? false
    }

    struct Row: Sendable { var said: Said, kvm: URL }

    /// One conversation out of what each KVM has, in the order it was said. A message that reached two is shown once, with the
    /// first answer it got. A question a `silent` KVM leaves open says so: nobody else can tell how far it came.
    nonisolated static func merge(_ records: [(kvm: URL, said: [Said])], silent: Set<URL> = []) -> [Row] {
        guard records.count > 1 else { return records.flatMap { kvm, said in said.map { Row(said: $0, kvm: kvm) } } }
        var best: [String: (kvm: URL, rank: Int, at: Date)] = [:]
        for (kvm, said) in records {
            for (id, rows) in Dictionary(grouping: said.filter { $0.id != nil }, by: { $0.id! }) {
                let answer = rows.first { $0.from == .agent }
                let mine = (kvm: kvm, rank: answer != nil ? 0 : rows.contains { $0.from == .app } || silent.contains(kvm) ? 2 : 1, at: answer?.date ?? .distantFuture)
                if let other = best[id], (other.rank, other.at) <= (mine.rank, mine.at) { continue }
                best[id] = mine
            }
        }
        var rows: [(row: Row, at: Date)] = []
        for (kvm, said) in records {
            var at = Date.distantPast // a row never goes above one its own KVM has before it
            func add(_ said: Said) {
                at = max(at, said.date ?? at)
                rows.append((Row(said: said, kvm: kvm), at))
            }
            let mine = said.enumerated().compactMap { i, row -> Said? in
                guard let id = row.id, best[id]?.kvm != kvm else { return row }
                // Another answered this one, but not what it read before it was stopped.
                guard row.from == .app, i > 0, said[i - 1].from == .me, let read = said[i - 1].id, read != id, best[read]?.kvm == kvm else { return nil }
                return Said(from: .app, text: row.text, at: row.at, id: read)
            }
            let open = silent.contains(kvm) ? mine.lastIndex { !$0.waiting }.flatMap { mine[$0].from == .me ? $0 : nil } : nil
            for (i, row) in mine.enumerated() {
                add(row)
                if row.waiting, silent.contains(kvm) { add(Said(from: .app, text: "Its KVM stopped answering before it read this. It reads it when that is back.", id: row.id)) }
                if i == open { add(Said(from: .app, text: "Its KVM stopped answering before it finished this. Ask again if you still need it.", id: row.id)) }
            }
        }
        return rows.enumerated().sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }.map(\.element.row)
    }

    /// What was said on other KVMs that the one at `kvm` hasn't been told: the latest that fit, and how many don't.
    nonisolated static func before(_ kvm: URL, _ rows: [Row], told: Set<String> = []) -> (rows: [[String: String]], more: Int, keys: [String]) {
        let stopped = Set(rows.filter { $0.said.from == .app }.compactMap(\.said.id))
        var open: Set<Int> = [], answered: Set<URL> = []
        for (i, row) in rows.enumerated().reversed() {
            if row.said.from == .agent { answered.insert(row.kvm) }
            if row.said.from == .me, !answered.contains(row.kvm) || row.said.id.map(stopped.contains) == true { open.insert(i) }
        }
        let news = rows.enumerated().filter { $1.kvm != kvm && $1.said.from != .app && !$1.said.waiting && !told.contains(name($1.said)) }.map { (row: $1.said, open: open.contains($0)) }
        var out: [[String: String]] = [], room = 40_000 // bytes: the KVM takes 65,536 in all
        for (row, open) in news.reversed() {
            let over = row.text.count - 4000
            var said = ["from": row.from.rawValue, "text": over > 0 ? row.text.prefix(4000) + "… (\(over) more characters are left out)" : row.text]
            (said["id"], said["at"], said["about"], said["unanswered"]) = (row.id, row.at, row.about, open ? "yes" : nil)
            room -= (try? JSONEncoder().encode(said).count) ?? room
            guard room >= 0, out.count < 60 else { break }
            out.append(said)
        }
        return (out.reversed(), news.count - out.count, news.map { name($0.row) })
    }

    /// Reads them again and again while someone looks, each by itself: a silent one holds up no other.
    public func follow() async {
        takeOver()
        (silent, answered, failedReads) = ([:], [], [:])
        await withTaskGroup(of: Void.self) { group in
            for kvm in all { group.addTask { await self.follow(kvm) } }
            if all.count > 1 { group.addTask { await self.keepMoving() } }
        }
    }

    private func follow(_ kvm: KVM) async {
        while !Task.isCancelled {
            let back = !answers(kvm)
            await read(kvm)
            if back, answers(kvm) { Task { await settleOthers(kvm) } } // by itself: another that goes silent now holds up nothing here
            let soon = working || silent[kvm.url] != nil && trouble == nil && (!gone(kvm) || !read && failedReads[kvm.url, default: 0] < 2) || outgoing.map { $0.state != .failed } ?? false
            let slept = now()
            try? await Task.sleep(for: .seconds(soon ? 1.5 : 8))
            if now().timeIntervalSince(slept) > Fleet.patience { silent[kvm.url] = nil; failedReads[kvm.url] = nil } // so did the phone
        }
    }
}
