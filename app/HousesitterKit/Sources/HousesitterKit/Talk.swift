import Foundation
import Observation

/// The conversation with Housesitter. It is the agent's own record, read again while it is open. A message you send is there
/// once or not at all: it has an ID, saved with its words before the first try, and when the phone never hears back, the KVM
/// settles it (`cancel` in `device/page.py`).
///
/// One Housesitter can live on several KVMs, which can't reach each other, so the phone holds the conversation together: it
/// shows what was said on all of them as one, sends to the first that answers, and tells that one what was said on the others.
/// A message to a KVM that went silent goes to another. The first holds its copy when it is back, until the phone takes that
/// back or says it is the first's to answer. Only a KVM that can hold and give back is ever moved away from.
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
        /// Where it was sent, and where before that. Nil from a build that knew one KVM.
        var kvm: URL?
        var tried: [URL]?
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
    public private(set) var outgoing: Outgoing? { didSet { store.set(try? JSONEncoder().encode(outgoing), forKey: "outgoing \(kvm.url)") } }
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
    /// The other KVMs this Housesitter lives on (``Fleet/strands``).
    public var others: [KVM] = [] {
        didSet {
            guard others != oldValue else { return }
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
    private var answered: Set<URL> = []
    /// When this first saw a message held.
    private var heldSince: [String: Date] = [:]
    /// How long another phone gets to send on what it took from a KVM.
    var holding: TimeInterval = 60
    /// The messages that went to another KVM, by the one that has yet to give them back.
    private var owed: [String: [String]] {
        get { store.dictionary(forKey: "owed") as? [String: [String]] ?? [:] }
        set { store.set(newValue, forKey: "owed") }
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

    private var all: [KVM] { [kvm] + others.filter { $0 != kvm } }
    /// Once its chat has answered, only silence there counts: the list of Macs can be slow by itself.
    private func gone(_ kvm: KVM) -> Bool {
        silent[kvm.url].map { -$0.timeIntervalSinceNow >= Fleet.patience } ?? false || !answered.contains(kvm.url) && lost.contains(kvm.url)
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
        outgoing = Outgoing(text: text, about: about, id: UUID().uuidString.lowercased(), triedAt: .now, state: .sending, kvm: target.url)
        posting = true
        // It may have opened a moment ago: the first KVM gets the time to answer before another is asked instead.
        for _ in 0..<15 where all.count > 1 && !answers(kvm) && !gone(kvm) { try? await Task.sleep(for: .seconds(0.2)) }
        let to = target
        outgoing?.kvm = to.url
        await deliver(to)
    }

    private func deliver(_ kvm: KVM) async {
        guard let it = outgoing else { return }
        posting = true
        var body: [String: any Sendable] = ["text": it.text, "id": it.id]
        body["about"] = it.about
        if all.count > 1, movable.contains(kvm.url.absoluteString) {
            body["moves"] = true
            await bring(kvm)
        }
        do { _ = try await kvm.ask("/api/talk", body, as: Nothing.self) } catch {
            let error = error as? KVMError
            if error?.refused == true { fail(error?.said) } else { outgoing?.state = .unsure }
        }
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

    private func read(_ kvm: KVM) async {
        let url = kvm.url, asked = Date.now
        silent[url] = silent[url] ?? asked
        let wait = Task { try await Task.sleep(for: .seconds(4)); if !all.contains(where: { $0 != kvm && answers($0) }) { late = true } }
        defer { wait.cancel(); show() }
        do {
            for id in owed[url.absoluteString] ?? [] {
                do { _ = try await kvm.ask("/api/talk", ["cancel": id, "moved": true], timeout: 5, as: Settled.self) } catch let error as KVMError where error.refused {} catch { continue }
                owed[url.absoluteString]?.removeAll { $0 == id }
            }
            var got = try await kvm.ask("/api/talk", timeout: 25, as: Record.self) // the KVM gives the agent 15
            got.said = Self.dated(got.said, was: records[url]?.said ?? [])
            if got.said != records[url]?.said { store.set(try? JSONEncoder().encode(Array(got.said.suffix(60))), forKey: "said \(url)") }
            (records[url], silent[url], trouble, read, late) = (got, nil, nil, true, false)
            answered.insert(url)
            if movable.contains(url.absoluteString) != (got.moves == true) { if got.moves == true { movable.insert(url.absoluteString) } else { movable.remove(url.absoluteString) } }
            for row in got.said where row.held == true { if let id = row.id { try await settle(id, kvm) } }
            guard let it = outgoing else { return }
            let mine = owed[url.absoluteString] ?? []
            if got.said.contains(where: { $0.id == it.id && !($0.waiting && mine.contains(it.id)) }) { outgoing = nil; return }
            guard it.state != .failed, !posting, it.kvm == url || it.kvm == nil && kvm == self.kvm else { return }
            if it.tried != nil { outgoing?.state = .unsure; return } // `move` sends it here again, with the same ID
            // If it never got there, now it never will.
            let sent = try await kvm.ask("/api/talk", ["cancel": it.id], as: Settled.self).sent
            guard outgoing?.id == it.id, outgoing?.kvm == it.kvm else { return }
            if sent { outgoing?.state = .sending } else { fail(nil) }
        } catch {
            if -asked.timeIntervalSinceNow > 45 { silent[url] = .now } // the phone slept through it, which says nothing about the KVM
            guard all.allSatisfy(gone) else { return }
            let error = error as? KVMError
            trouble = error?.said ?? (error?.slow == true && down == nil ? "Housesitter isn’t answering right now. Its KVM is busy or restarting. Still trying." : unreachable)
        }
    }

    /// Says what becomes of a message this KVM holds, once that is known: another has it, or none has and it goes ahead here.
    private func settle(_ id: String, _ kvm: KVM) async throws {
        let others = all.filter { $0 != kvm }
        if others.contains(where: { records[$0.url]?.said.contains { $0.id == id && $0.held != true } ?? false }) {
            _ = try await kvm.ask("/api/talk", ["cancel": id, "moved": true], as: Settled.self)
        } else if outgoing?.id == id {
            if outgoing?.kvm == kvm.url { _ = try await kvm.ask("/api/talk", ["go": id], as: Nothing.self) }
        } else if owed[kvm.url.absoluteString]?.contains(id) != true, others.allSatisfy(answers) {
            // Another phone may have taken it from here and not sent it on yet.
            let since = heldSince[id] ?? .now
            heldSince[id] = since
            if -since.timeIntervalSinceNow >= holding { _ = try await kvm.ask("/api/talk", ["go": id], as: Nothing.self) }
        }
    }

    private enum Back { case given, kept, silence }

    /// Asks a KVM to give a message back. One that says anything at all is there, and keeps what it can't be sure of.
    private func takeBack(_ id: String, _ kvm: KVM, again: Bool = false) async -> Back {
        for timeout in [4.0, 20] {
            do { return try await kvm.ask("/api/talk", ["cancel": id, "moved": true], timeout: timeout, as: Settled.self).sent ? .kept : .given } catch {
                guard let error = error as? KVMError else { return .silence }
                if error.status != nil { return .kept }
                if again || !error.slow || timeout == 20 { return error.slow && timeout == 20 ? .kept : .silence }
                if await !there(kvm) { return .silence }
            }
        }
        return .kept
    }

    private func there(_ kvm: KVM) async -> Bool {
        do { _ = try await kvm.ask("/api/macs", timeout: 4, as: Nothing.self); return true } catch { return (error as? KVMError)?.status != nil }
    }

    /// Sends what a silent KVM may never have got to one that answers.
    private func move() async {
        guard let it = outgoing, it.state != .failed, !posting, moveAgain <= .now, let from = all.first(where: { $0.url == it.kvm ?? kvm.url }) else { return }
        if it.tried != nil, it.state == .unsure, answers(from) {
            moveAgain = .now + 5
            return await deliver(from)
        }
        let been = (it.tried ?? []) + [from.url]
        guard gone(from), movable.contains(from.url.absoluteString),
              let to = all.first(where: { !been.contains($0.url) && answers($0) }) ?? all.first(where: { $0 != from && answers($0) }) else { return }
        moveAgain = .now + 5
        let began = Date.now
        var back = await takeBack(it.id, from)
        if back == .silence { // or is it the phone that has no network?
            guard await there(to) else { return }
            back = await takeBack(it.id, from, again: true)
        }
        guard back != .kept, !Task.isCancelled, -began.timeIntervalSinceNow < 45 else { return }
        guard outgoing?.id == it.id, outgoing?.kvm == it.kvm, outgoing?.state != .failed, !posting else { return }
        if back == .silence { owed[from.url.absoluteString, default: []].append(it.id) }
        if been.contains(to.url) { outgoing?.id = UUID().uuidString.lowercased() } // it gave the old one back, and never takes that again
        outgoing?.kvm = to.url
        outgoing?.tried = been
        outgoing?.state = .sending
        await deliver(to)
    }

    /// Goes on for a while after you leave the chat, so a message doesn't wait on a KVM that is down. Returns whether it went.
    public func finish(for seconds: TimeInterval = 25) async -> Bool {
        let end = Date.now + seconds
        while let it = outgoing, it.state != .failed, Date.now < end, !Task.isCancelled {
            await withTaskGroup(of: Void.self) { group in for kvm in all { group.addTask { await self.read(kvm) } } }
            await move()
            if outgoing != nil { try? await Task.sleep(for: .seconds(1)) }
        }
        return outgoing == nil
    }

    /// A KVM without the time, as after a power cut, dates what it writes long ago. That counts from when the phone first saw it.
    nonisolated static func dated(_ said: [Said], was: [Said], now: Date = .now) -> [Said] {
        let wrong = { (date: Date?) in date.map { $0 < Date(timeIntervalSince1970: 1_767_225_600) } ?? false } // 2026
        return said.map { row in
            guard wrong(row.date) else { return row }
            var row = row
            row.at = was.first { $0.key == row.key && !wrong($0.date) }?.at ?? now.formatted(.iso8601)
            return row
        }
    }

    private var merged: [Row] {
        let quiet = all.contains(where: answers) ? Set(all.filter(gone).map(\.url)) : []
        return Self.merge(all.map { ($0.url, records[$0.url]?.said ?? []) }, silent: quiet)
    }

    private func show() {
        let now = merged.map(\.said)
        if said != now { said = now }
        // What a silent KVM last said of its work holds up nothing while another answers.
        let live = all.contains(where: answers) ? all.filter { !gone($0) } : all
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
            let mine = said.filter { row in row.id.map { best[$0]?.kvm == kvm } ?? true }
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
        let name = { (said: Said) in "\(said.from.rawValue) \(said.id ?? "") \(said.text.count)" }
        let news = rows.filter { $0.kvm != kvm && $0.said.from != .app && !$0.said.waiting && !told.contains(name($0.said)) }.map(\.said)
        var out: [[String: String]] = [], room = 40_000 // bytes: the KVM takes 65,536 in all
        for row in news.reversed() {
            let over = row.text.count - 4000
            var said = ["from": row.from.rawValue, "text": over > 0 ? row.text.prefix(4000) + "… (\(over) more characters are left out)" : row.text]
            (said["id"], said["at"], said["about"]) = (row.id, row.at, row.about)
            room -= (try? JSONEncoder().encode(said).count) ?? room
            guard room >= 0, out.count < 60 else { break }
            out.append(said)
        }
        return (out.reversed(), news.count - out.count, news.map(name))
    }

    /// Reads them again and again while someone looks, each by itself: a silent one holds up no other.
    public func follow() async {
        (silent, answered) = ([:], [])
        await withTaskGroup(of: Void.self) { group in
            for kvm in all { group.addTask { await self.follow(kvm) } }
            if all.count > 1 {
                group.addTask {
                    while !Task.isCancelled {
                        await self.move()
                        try? await Task.sleep(for: .seconds(1))
                    }
                }
            }
        }
    }

    private func follow(_ kvm: KVM) async {
        while !Task.isCancelled {
            await read(kvm)
            let soon = working || silent[kvm.url] != nil && trouble == nil && !gone(kvm) || outgoing.map { $0.state != .failed } ?? false
            let slept = Date.now
            try? await Task.sleep(for: .seconds(soon ? 1.5 : 8))
            if -slept.timeIntervalSinceNow > Fleet.patience { silent[kvm.url] = nil } // so did the phone
        }
    }
}
