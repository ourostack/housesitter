import Foundation

/// What the owner asked their Macs' agents for, how far each thing is and who has the rest. Every Mac tells every KVM
/// (`src/asked.mjs`), so the same thing comes more than once, and what a Mac said before it went quiet comes marked so.
public struct Wanted: Equatable, Sendable {
    /// One Mac's own word, as a KVM's `/api/asked` tells it.
    struct Report: Decodable, Sendable {
        struct Ask: Decodable, Sendable { var id: String, words: String, asked: Double?, changed: Double?, waits: Bool, working: String?, parts: [Part] }
        struct Part: Decodable, Sendable {
            struct Who: Decodable, Sendable { var now: Bool, next: Double? }
            struct Wait: Decodable, Equatable, Sendable { var state: String, reason: String, since: Double? }
            var text: String, done: Bool, at: Double?, by: Double?, who: Who?
            var wait: Wait?
            /// Whether the sender can say what a part waits for. An older Mac or KVM leaves it out, which isn't "nothing".
            var tellsWait: Bool

            private enum Keys: String, CodingKey { case text, done, at, by, who, wait }

            init(from decoder: any Decoder) throws {
                let from = try decoder.container(keyedBy: Keys.self)
                text = try from.decode(String.self, forKey: .text)
                done = try from.decode(Bool.self, forKey: .done)
                at = try from.decodeIfPresent(Double.self, forKey: .at)
                by = try from.decodeIfPresent(Double.self, forKey: .by)
                who = try from.decodeIfPresent(Who.self, forKey: .who)
                wait = try from.decodeIfPresent(Wait.self, forKey: .wait)
                tellsWait = from.contains(.wait)
            }
        }
        struct Leave: Decodable, Sendable { var id: String, tool: String?, until: Double }
        var agent: String, mac: String, at: Double?, quiet: Bool, id: String?
        var asks: [Ask], leave: [Leave]
        var key: String { id ?? "\(agent), \(mac)" }
    }

    /// An agent on one Mac.
    public struct Agent: Hashable, Sendable {
        public var name: String
        /// As the KVMs know it (``Swift/Array/title(of:)``).
        public var mac: String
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

    /// The producer's recorded wait, separate from who holds the part. Older records have none.
    public struct Wait: Hashable, Sendable {
        public var state: String
        public var reason: String
        public var since: Date?
        public var summary: String {
            switch state {
            case "waiting": "Waiting: \(reason)"
            case "ready": "Wait ended: \(reason)"
            default: "Wait state unknown: \(reason)"
            }
        }

        public func explanation(old: Bool = false, now: Date = .now) -> String {
            let summary = (old ? "Last reported: " : "") + self.summary
            let event = state == "waiting" ? "Waiting began" : state == "ready" ? "Wait ended" : "Wait state recorded"
            let time: String
            if let since {
                time = "\(event) \(since.formatted(date: .abbreviated, time: .shortened))." + (since > now ? " The recorded time is ahead of this phone’s clock." : "")
            } else {
                time = state == "waiting" ? "When waiting began wasn’t recorded." : state == "ready" ? "When the wait ended wasn’t recorded." : "When this state was recorded is unknown."
            }
            let person = state == "waiting" ? " The report doesn’t name anyone who needs to act." : ""
            return "\(summary). \(time)\(person)"
        }
    }

    public struct Part: Hashable, Sendable {
        public var text: String
        public var done: Bool
        public var finished: Finish?
        public var who: [Holder] = []
        public var wait: Wait?
    }

    public enum Group: CaseIterable, Sendable { case needsYou, now, later, nobody, old }

    public enum Session: String, Sendable { case this, several }

    public struct Thing: Hashable, Identifiable, Sendable {
        public var id: String
        public var words: String
        public var asked: Date?
        /// Who waits for you, as their Macs last said.
        public var waiting: [Agent]
        /// A session of an agent's has it, or one of several things kept with it. Nobody can say which part it is on.
        public var session: Session?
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
            if !waiting.isEmpty { return .needsYou }
            let live = holders.filter { !$0.agent.quiet }
            return session == .this || live.contains(where: \.now) ? .now : !live.isEmpty ? .later : holders.isEmpty ? .nobody : .old
        }
    }

    /// Something an agent waits for the owner's leave to do.
    public struct Leave: Hashable, Identifiable, Sendable {
        public var id: String
        public var tool: String?
        public var until: Date
        public var agent: Agent

        public func explanation(on mac: String, now: Date = .now) -> String {
            let action = tool == "shell" ? "It wants to run commands on \(mac)." : tool.map { "It wants to use the tool “\($0)” on \(mac)." } ?? "It hasn’t recorded what it wants to do on \(mac)."
            let deadline = until.formatted(date: .abbreviated, time: .shortened)
            let timing = until <= now ? "The recorded request expired \(deadline)." : "The request expires \(deadline)."
            return "Request “\(id)”. \(action) \(timing) The exact action and the location of the conversation that asked aren’t recorded. Find this request in \(agent.name)’s conversation on \(mac) and check what it would change before deciding. You can’t approve it here."
        }

        public func question(on mac: String) -> String {
            "About \(agent.name)’s request “\(id)” for my OK on \(mac)\(tool.map { " to use “\($0)”" } ?? ""), expiring \(until.formatted(date: .abbreviated, time: .complete)): what exactly would it do, and where is the conversation that asked me? I am asking for details, not giving approval. "
        }
    }

    public var things: [Thing] = []
    public var leave: [Leave] = []
    /// The agents not heard from lately. While there is one, nobody can say that nothing waits for you.
    public var quiet: [Agent] = []
    /// Whether any Mac tells what was asked.
    public var told = false

    public func things(_ group: Group) -> [Thing] { things.filter { $0.group == group } }
    public var needsYou: Int { things(.needsYou).count + leave.count { $0.until > .now } }

    init() {}

    init(_ said: [Report]) {
        // While one KVM is newer than another, the same Mac comes with an id and without.
        let known = Set(said.filter { $0.id != nil }.map { [$0.agent, $0.mac] })
        var latest: [String: Report] = [:]
        for report in said where report.id != nil || !known.contains([report.agent, report.mac]) {
            if let before = latest[report.key],
               before.at ?? 0 > report.at ?? 0 || before.at == report.at && (!before.quiet || report.quiet) { continue }
            latest[report.key] = report
        }
        let reports = latest.values.sorted { ($0.quiet ? 1 : 0, $1.at ?? 0, $0.key) < ($1.quiet ? 1 : 0, $0.at ?? 0, $1.key) }
        let waitReports = said.filter { $0.id != nil || !known.contains([$0.agent, $0.mac]) }
        told = reports.contains { $0.at != nil }
        var kept: [String: [(Agent, Report.Ask)]] = [:]
        for report in reports {
            let agent = Agent(name: report.agent, mac: report.mac, heard: report.at.map(Self.date), quiet: report.quiet)
            if report.quiet { quiet.append(agent) } else { leave += report.leave.map { Leave(id: $0.id, tool: $0.tool, until: Self.date($0.until), agent: agent) } }
            for ask in report.asks { kept[ask.id, default: []].append((agent, ask)) }
        }
        leave.sort { ($0.until, $0.id) < ($1.until, $1.id) }
        things = kept.map { id, all in
            // What a quiet Mac says can be out of date, however late it was changed.
            let word = all.contains { !$0.0.quiet } ? all.filter { !$0.0.quiet } : all
            let newest = word.max {
                ($0.1.changed ?? 0, $0.0.heard ?? .distantPast, $0.0.mac) < ($1.1.changed ?? 0, $1.0.heard ?? .distantPast, $1.0.mac)
            }!.1
            let sessions = word.filter { !$0.0.quiet }.compactMap { $0.1.working.flatMap(Session.init) }
            let parts = newest.parts.enumerated().map { i, part in
                var out = Part(text: part.text, done: part.done, finished: part.at.map { Finish(at: Self.date($0), seen: true) } ?? part.by.map { Finish(at: Self.date($0), seen: false) })
                if part.done {
                    // Only a Mac that was looking then knows when, so another may.
                    if part.at == nil, let at = all.compactMap({ $0.1.parts.first { $0.text == part.text }?.at }).min() { out.finished = Finish(at: Self.date(at), seen: true) }
                } else {
                    // Each Mac's latest word on this version of the ask, from any sender that can say. One Mac's "none" takes nothing
                    // back from another: it says the same when its agent is too old to record any.
                    let said: [(mac: String, heard: Double, wait: Report.Part.Wait?)] = waitReports.compactMap { report in
                        guard word[0].0.quiet || !report.quiet,
                              let ask = report.asks.first(where: { $0.id == id }), ask.changed == newest.changed,
                              ask.parts.indices.contains(i), ask.parts[i].text == part.text, ask.parts[i].tellsWait else { return nil }
                        return (report.key, report.at ?? 0, ask.parts[i].wait)
                    }
                    let waits = said.filter { one in one.wait != nil && !said.contains { $0.mac == one.mac && $0.heard > one.heard } }
                    if let last = waits.max(by: { $0.heard < $1.heard }) {
                        if waits.contains(where: { $0.heard == last.heard && $0.wait != last.wait }) {
                            out.wait = Wait(state: "unknown", reason: "reports disagree about this wait", since: nil)
                        } else {
                            out.wait = last.wait.map { Wait(state: $0.state, reason: $0.reason, since: $0.since.map(Self.date)) }
                        }
                    }
                    out.who = all.compactMap { agent, ask in
                        guard ask.parts.indices.contains(i), ask.parts[i].text == part.text, let who = ask.parts[i].who else { return nil }
                        return Holder(agent: agent, now: who.now, next: who.next.map(Self.date))
                    }
                    if out.who.contains(where: { !$0.agent.quiet }) { out.who.removeAll(where: \.agent.quiet) }
                }
                return out
            }
            return Thing(id: id, words: newest.words, asked: newest.asked.map(Self.date), waiting: word.filter { $0.1.changed == newest.changed && $0.1.waits }.map(\.0), session: sessions.contains(.this) ? .this : sessions.first, parts: parts, keepers: all.map(\.0))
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
