import Foundation

/// What the owner asked their Macs' agents for, how far each thing is and who has the rest. Every Mac tells every KVM
/// (`src/asked.mjs`), so the same thing comes more than once, and what a Mac said before it went quiet comes marked so.
public struct Wanted: Equatable, Sendable {
    /// One Mac's own word, as a KVM's `/api/asked` tells it.
    struct Report: Decodable, Sendable {
        struct Ask: Decodable, Sendable { var id: String, words: String, asked: Double?, changed: Double?, waits: Bool, parts: [Part] }
        struct Part: Decodable, Sendable {
            struct Who: Decodable, Sendable { var now: Bool, next: Double? }
            var text: String, done: Bool, at: Double?, by: Double?, who: Who?
        }
        struct Leave: Decodable, Sendable { var id: String, tool: String?, until: Double }
        var agent: String, mac: String, at: Double?, quiet: Bool, takes: Bool, to: String?
        var asks: [Ask], leave: [Leave]
        var key: String { to ?? "\(agent), \(mac)" }
    }

    /// An agent on one Mac.
    public struct Agent: Hashable, Sendable {
        public var name: String
        /// As the KVMs know it (``Swift/Array/title(of:)``).
        public var mac: String
        /// Where a message for it goes, or nil from a KVM that can't say.
        public var to: String?
        /// Whether it gets messages from the app.
        public var takes: Bool
        /// When its Mac last said what it was asked, or nil when it never has.
        public var heard: Date?
        /// Its Mac hasn't said a word of it for minutes, so this is old news.
        public var quiet: Bool
    }

    /// Who has a part: at it now, or later, at a time when there is one.
    public struct Holder: Hashable, Sendable {
        public var agent: Agent
        public var now: Bool
        public var next: Date?
    }

    /// When a part was finished: seen, or only known to be no later than this.
    public struct Finish: Hashable, Sendable {
        public var at: Date
        public var seen: Bool
    }

    public struct Part: Hashable, Sendable {
        public var text: String
        public var done: Bool
        public var finished: Finish?
        public var who: [Holder] = []
    }

    public enum Group: CaseIterable, Sendable { case needsYou, now, later, nobody, old }

    public struct Thing: Hashable, Identifiable, Sendable {
        public var id: String
        public var words: String
        public var asked: Date?
        public var waits: Bool
        public var parts: [Part]
        /// Whose records it is in.
        public var keepers: [Agent]

        public var done: Int { parts.count { $0.done } }
        public var holders: [Holder] { parts.filter { !$0.done }.flatMap(\.who) }
        /// The last finished part. One seen to finish says more than one only known to be done by then.
        public var moved: Finish? {
            let all = parts.compactMap(\.finished)
            return all.filter(\.seen).max { $0.at < $1.at } ?? all.max { $0.at < $1.at }
        }
        public var group: Group {
            if keepers.allSatisfy(\.quiet) { return .old }
            if waits { return .needsYou }
            let live = holders.filter { !$0.agent.quiet }
            return live.contains(where: \.now) ? .now : !live.isEmpty ? .later : holders.isEmpty ? .nobody : .old
        }
        /// Who to ask about the whole of it: one that has some of it before one that only keeps it.
        public var reader: Agent? { (holders.filter(\.now) + holders).map(\.agent).first { $0.takes && !$0.quiet } ?? keepers.first { $0.takes && !$0.quiet } ?? keepers.first(where: \.takes) }
    }

    /// Something an agent waits for the owner's leave to do.
    public struct Leave: Hashable, Identifiable, Sendable {
        public var id: String
        public var tool: String?
        public var until: Date
        public var agent: Agent
    }

    public var things: [Thing] = []
    public var leave: [Leave] = []
    /// The agents not heard from lately. While there is one, nobody can say that nothing waits for you.
    public var quiet: [Agent] = []
    /// Whether any Mac tells what was asked.
    public var told = false

    public func things(_ group: Group) -> [Thing] { things.filter { $0.group == group } }
    public var needsYou: Int { things(.needsYou).count + leave.count }

    init() {}

    init(_ said: [Report]) {
        var latest: [String: Report] = [:]
        for report in said where report.at ?? 0 > latest[report.key].map({ $0.at ?? 0 }) ?? -1 { latest[report.key] = report }
        let reports = latest.values.sorted { ($0.quiet ? 1 : 0, $1.at ?? 0, $0.key) < ($1.quiet ? 1 : 0, $0.at ?? 0, $1.key) }
        told = reports.contains { $0.at != nil }
        var kept: [String: [(Agent, Report.Ask)]] = [:]
        for report in reports {
            let agent = Agent(name: report.agent, mac: report.mac, to: report.to, takes: report.takes, heard: report.at.map(Self.date), quiet: report.quiet)
            if report.quiet { quiet.append(agent) } else { leave += report.leave.map { Leave(id: $0.id, tool: $0.tool, until: Self.date($0.until), agent: agent) } }
            for ask in report.asks { kept[ask.id, default: []].append((agent, ask)) }
        }
        leave.sort { ($0.until, $0.id) < ($1.until, $1.id) }
        things = kept.map { id, all in
            // What a quiet Mac says can be out of date, however late it was changed.
            let word = all.contains { !$0.0.quiet } ? all.filter { !$0.0.quiet } : all
            let newest = word.max { $0.1.changed ?? 0 < $1.1.changed ?? 0 }!.1
            let parts = newest.parts.enumerated().map { i, part in
                var out = Part(text: part.text, done: part.done, finished: part.at.map { Finish(at: Self.date($0), seen: true) } ?? part.by.map { Finish(at: Self.date($0), seen: false) })
                if part.done {
                    // Only a Mac that was looking then knows when, so another may.
                    if part.at == nil, let at = all.compactMap({ $0.1.parts.first { $0.text == part.text }?.at }).min() { out.finished = Finish(at: Self.date(at), seen: true) }
                } else {
                    out.who = all.compactMap { agent, ask in
                        guard ask.parts.indices.contains(i), ask.parts[i].text == part.text, let who = ask.parts[i].who else { return nil }
                        return Holder(agent: agent, now: who.now, next: who.next.map(Self.date))
                    }
                    if out.who.contains(where: { !$0.agent.quiet }) { out.who.removeAll(where: \.agent.quiet) }
                }
                return out
            }
            return Thing(id: id, words: newest.words, asked: newest.asked.map(Self.date), waits: word.contains { $0.1.changed == newest.changed && $0.1.waits }, parts: parts, keepers: all.map(\.0))
        }
        .sorted { a, b in
            let seen = (a.moved?.seen == true, b.moved?.seen == true)
            if seen.0 != seen.1 { return seen.0 }
            let moved = (a.moved?.at ?? .distantPast, b.moved?.at ?? .distantPast)
            if moved.0 != moved.1 { return moved.0 > moved.1 }
            return (a.asked ?? .distantPast, a.id) > (b.asked ?? .distantPast, b.id)
        }
    }

    private static func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }
}
