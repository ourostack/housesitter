import Foundation
import Observation

/// Every Mac, asked of every KVM directly, so it works while any of them is down.
@MainActor @Observable public final class Fleet {
    public private(set) var macs: [Mac]
    /// The KVMs a link added here. The rest are found on the tailnet, or come from what others say.
    public private(set) var added: [KVM]
    /// Nil while connecting: Tailscale takes a moment to wake, so it is false only once none has answered for ``patience``, asked twice or more.
    public private(set) var reachedAny: Bool?
    /// Since when each KVM has been asked without an answer.
    private var silent: [URL: Date] = [:]
    /// How many times each has been asked since it last answered. One try is never enough to call it unreachable: on a slow first
    /// open, the first round alone can take longer than ``patience``.
    private var tries: [URL: Int] = [:]
    /// When each KVM last answered that it can't check who you are.
    private var unsure: [URL: Date] = [:]
    /// The KVMs that have only answered that for ``patience``: they are there, so their power and network are fine.
    public private(set) var identityTrouble: Set<URL> = []
    /// How long an answer may take before it counts as none. A UI test can ask for longer (`-patience 600`), to look at a page that waits.
    public static let patience: TimeInterval = max(15, UserDefaults.standard.double(forKey: "patience"))
    /// What kept the last thing you started from reaching a KVM, until the next try.
    public private(set) var failed: [Mac.ID: String] = [:]
    /// Where the one Housesitter you talk to is: on the KVM you added first, if it has one, or else the first there is. It stays
    /// while its KVM doesn't answer, so its row doesn't come and go.
    public private(set) var sitter: Sitter?
    /// Every KVM that one Housesitter lives on, the one you talk to first. One stays while it doesn't answer.
    public private(set) var strands: [URL] = []
    /// What each KVM's Housesitter says it is working on, for itself rather than on a Mac.
    private var desks: [URL: Work] = [:]
    /// The one you talk to: what it is working on. Nil when it has written nothing down, or isn't yours.
    public var desk: Work? { sitter.flatMap { desks[$0.kvm] } }
    /// How many things Housesitter waits for your leave to do. Nil until it has said.
    public private(set) var asks: Int?
    private var askedLeave = Date.distantPast
    /// What you asked your agents for and who has it. Nil until a KVM has said, and again once none has for two minutes.
    public private(set) var wanted: Wanted?
    private var askedWanted = Date.distantPast
    private var heardWanted = Date.distantPast
    private let offNetwork: SealedAsked?
    /// A configured private source failed. Its last verified reports remain, marked by their own age.
    public private(set) var wantedTrouble: String?
    public private(set) var hasOffNetworkReports = false
    private var localWanted: [Wanted.Report] = []
    private var heardLocalWanted = Date.distantPast
    /// What you started on each KVM, and when it said yes. A list asked for before then can't know of it.
    private var started: [URL: (doing: String, at: Date)] = [:]
    private var askedAt = Date.distantPast
    /// Tailscale is off on this phone, or signed out. Only looked at while no KVM answers.
    public private(set) var tailscaleOff = false
    /// Tailscale is on, but nothing on this phone says which network it is on, so there is nowhere to look.
    public private(set) var unnamed = false
    private let store: UserDefaults
    private let find: @Sendable () async -> [KVM]?
    private var asking: Task<Void, Never>?

    public struct Sitter: Codable, Hashable, Sendable {
        public var kvm: URL
        public var mac: String
        /// The agent's name there, which is how it is known on another KVM. Nil from an older build.
        var agent: String?
    }

    /// `find` is the KVMs that may be on the tailnet, or nil with Tailscale off. None at all: the network's name can't be learned.
    public init(store: UserDefaults = .standard, find: (@Sendable () async -> [KVM]?)? = nil, offNetwork: SealedAsked? = nil) {
        self.store = store
        self.offNetwork = offNetwork
        self.find = find ?? { await Tailnet.candidates() }
        added = (store.stringArray(forKey: "kvms") ?? []).compactMap { KVM($0) }
        macs = store.data(forKey: "macs").flatMap { try? JSONDecoder().decode([Mac].self, from: $0) } ?? []
        for i in macs.indices { (macs[i].reached, macs[i].answered) = (false, false) } // only remembered so far
        sitter = store.data(forKey: "sitter").flatMap { try? JSONDecoder().decode(Sitter.self, from: $0) }
        strands = Self.strands(sitter, macs, was: (store.stringArray(forKey: "strands") ?? []).compactMap(URL.init(string:)))
    }

    /// Adds a KVM once it has answered, so a wrong address is never kept.
    public func add(_ kvm: KVM) async throws {
        _ = try await kvm.ask("/api/macs", as: Answer.self)
        if !added.contains(kvm) { added.append(kvm) }
        store.set(added.map(\.url.absoluteString), forKey: "kvms")
        await refresh()
    }

    /// Asks again and again while someone looks: often until every one has answered, then now and then. Coming back to the
    /// app starts it over, so what went quiet while the phone slept gets a moment before anything is called unreachable.
    public func follow() async {
        (silent, tries) = ([:], [:])
        askedWanted = .distantPast
        if -heardWanted.timeIntervalSinceNow > 120 { wanted = nil }
        settle([], [:])
        while !Task.isCancelled {
            await refresh()
            let waiting = reachedAny == nil || macs.contains { !$0.reached && !$0.lost && $0.kvm != nil }
            try? await Task.sleep(for: .seconds(waiting ? 1 : macs.contains { $0.doing != nil || $0.work?.now != nil } ? 4 : 10))
        }
    }

    public func refresh() async {
        let round = asking ?? Task { await self.round() }
        asking = round
        await round.value
        asking = nil
    }

    struct Answer: Decodable, Sendable {
        var macs: [Mac]
        var desk: Work?
        enum CodingKeys: String, CodingKey { case macs, desk = "own_work" }
        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            macs = try c.decode([Mac].self, forKey: .macs)
            desk = try? c.decodeIfPresent(Work.self, forKey: .desk) // the Macs matter more
        }
    }

    private func round() async {
        askedAt = .now
        var asked: [KVM] = [], answers: [KVM: [Mac]] = [:]
        var found: [KVM]?
        // What one KVM says may name another, so ask until there is none new.
        while true {
            let next = (added + (found ?? []) + (macs + answers.values.flatMap(\.self)).compactMap { $0.page.flatMap { KVM($0.absoluteString) } })
                .reduce(into: [KVM]()) { if !asked.contains($1), !$0.contains($1) { $0.append($1) } }
            if next.isEmpty {
                // None it knows answers, or it knows none: look for them on the tailnet, once.
                guard answers.isEmpty, found == nil else { break }
                found = await look()
                continue
            }
            asked += next
            await withTaskGroup(of: (KVM, Answer?, KVMError?).self) { group in
                for kvm in next {
                    silent[kvm.url] = silent[kvm.url] ?? .now
                    tries[kvm.url, default: 0] += 1
                    group.addTask {
                        do { return (kvm, try await kvm.ask("/api/macs", timeout: 5, as: Answer.self), nil) }
                        catch { return (kvm, nil, error as? KVMError) }
                    }
                }
                for await (kvm, said, error) in group {
                    if Self.identityFailure(error) { unsure[kvm.url] = .now } else if said != nil || error?.status != nil { unsure[kvm.url] = nil }
                    answers[kvm] = said?.macs
                    if let said { (silent[kvm.url], tries[kvm.url], desks[kvm.url]) = (nil, nil, said.desk); settle(asked, answers) } // one that is slow holds up no other
                }
            }
        }
        if !answers.isEmpty { unsure = unsure.filter { kvm, _ in asked.contains { $0.url == kvm } } } // while none does, one still being looked for is no less there
        // One the tailnet named once and not since isn't asked again, so it would never have its second try and hold up "Can't reach home".
        (silent, tries) = (silent.filter { kvm, _ in asked.contains { $0.url == kvm } }, tries.filter { kvm, _ in asked.contains { $0.url == kvm } })
        settle(asked, answers, over: true)
        if offNetwork != nil, -askedWanted.timeIntervalSinceNow > 30 {
            askedWanted = .now
            await refreshWanted()
        }
        guard !answers.isEmpty else { return }
        store.set(try? JSONEncoder().encode(sitter), forKey: "sitter")
        store.set(strands.map(\.absoluteString), forKey: "strands")
        store.set(try? JSONEncoder().encode(macs), forKey: "macs")
        if -askedLeave.timeIntervalSinceNow > 30 { askedLeave = .now; Task { await refreshAsks() } } // it may be slow, so nothing waits for it
        if -askedWanted.timeIntervalSinceNow > 30 { askedWanted = .now; Task { await refreshWanted() } }
    }

    /// Asks every KVM that answers: each Mac tells them all, and one may have heard a Mac later than another. An older KVM
    /// doesn't know the question, and then has no say.
    public func refreshWanted() async {
        struct Said: Decodable, Sendable { var macs: [Wanted.Report] }
        let kvms = Set(macs.filter(\.reached).compactMap(\.address))
        let said = await withTaskGroup(of: Said?.self) { group in
            for kvm in kvms { group.addTask { try? await kvm.ask("/api/asked", as: Said.self) } }
            var all: [Said] = []
            for await said in group { if let said { all.append(said) } }
            return all
        }
        var remote: [Wanted.Report] = []
        if let offNetwork {
            do {
                try await offNetwork.refresh()
                wantedTrouble = nil
            } catch {
                wantedTrouble = "Off-network reports couldn’t be verified. Pull to refresh."
            }
            do { remote = try offNetwork.reports(now: .now) }
            catch { wantedTrouble = "Off-network reports couldn’t be verified. Pull to refresh." }
        }
        if !said.isEmpty { (localWanted, heardLocalWanted) = (said.flatMap(\.macs), .now) }
        let local = offNetwork != nil && -heardLocalWanted.timeIntervalSinceNow < 120 ? localWanted : said.flatMap(\.macs)
        hasOffNetworkReports = !remote.isEmpty
        remote = Self.privateReports(remote, alongside: local)
        if offNetwork != nil || !said.isEmpty || !remote.isEmpty {
            (wanted, heardWanted) = (Wanted(local + remote), .now)
        } else if -heardWanted.timeIntervalSinceNow > 120 { wanted = nil }
    }

    /// KVM reports are complete. A permission-filtered report must never replace one and erase an unexported ask or approval.
    static func privateReports(_ remote: [Wanted.Report], alongside local: [Wanted.Report]) -> [Wanted.Report] {
        remote.filter { report in !local.contains { $0.key == report.key } }
    }

    /// `notice`, as a notification asks: reading it like the conversation would keep the next answer from telling you.
    public func refreshAsks() async {
        struct Record: Decodable, Sendable {
            struct Ask: Decodable, Sendable {}
            var asks: [Ask]
        }
        guard !strands.isEmpty else { return asks = 0 }
        let kvms = strands.filter { !lost.contains($0) }.compactMap { KVM($0.absoluteString) }
        let counts = await withTaskGroup(of: Int?.self) { group in
            for kvm in kvms { group.addTask { (try? await kvm.ask("/api/talk?notice", timeout: 25, as: Record.self))?.asks.count } } // the KVM gives its agent 15
            var all: [Int?] = []
            for await count in group { all.append(count) }
            return all
        }
        asks = counts.isEmpty || counts.contains(nil) ? (asks == 0 ? nil : asks) : counts.compactMap(\.self).reduce(0, +)
    }

    /// The KVMs that have been silent for ``patience``, and asked more than once.
    public var lost: Set<URL> { Set(macs.filter(\.lost).compactMap(\.kvm)) }

    /// The first KVM to answer by the name they all ask for. It names the rest.
    private func look() async -> [KVM] {
        let places = await find()
        // A KVM says it can't check who you are only to a phone that reached it through Tailscale, so one just heard saying so means it's on.
        tailscaleOff = places == nil && !unsure.values.contains { $0 >= askedAt }
        unnamed = places?.isEmpty == true
        return await withTaskGroup(of: (KVM, Bool, Bool).self) { group in
            for kvm in places ?? [] {
                group.addTask {
                    do { _ = try await kvm.ask("/api/macs", timeout: 5, as: Answer.self); return (kvm, true, false) }
                    catch { return (kvm, false, Self.identityFailure(error as? KVMError)) }
                }
            }
            var identityFailures: [KVM] = []
            for await (kvm, answered, identityFailed) in group {
                if answered { group.cancelAll(); return [kvm] }
                if identityFailed { unsure[kvm.url] = .now; identityFailures.append(kvm) }
            }
            return identityFailures
        }
    }

    private func settle(_ asked: [KVM], _ answers: [KVM: [Mac]], over: Bool = false) {
        let old = silent.filter { -$0.value.timeIntervalSinceNow >= Self.patience && tries[$0.key, default: 0] > 1 }
        // One try it doesn't answer at all is no reason yet to send anyone to its power and network.
        identityTrouble = Set(old.keys.filter { kvm in unsure[kvm].map { -$0.timeIntervalSinceNow < Self.patience + 5 } ?? false })
        guard let merged = Self.merge(asked, answers) else {
            for i in macs.indices {
                macs[i].reached = false
                macs[i].lost = macs[i].kvm.map { old[$0] != nil } ?? false
            }
            reachedAny = !old.isEmpty && old.count == silent.count ? false : nil
            return
        }
        (reachedAny, tailscaleOff) = (true, false)
        // One that hasn't answered this time keeps what it said of itself; only `lost` says it has been too long.
        let waiting = asked.contains { answers[$0] == nil && old[$0.url] == nil }
        let list = Self.keep(merged, macs, added: added, waiting: waiting).map { mac in
            guard let kvm = mac.kvm, !answers.keys.contains(where: { $0.url == kvm }) else { return mac }
            var mac = old[kvm] == nil ? macs.first { $0.kvm == kvm } ?? mac : mac
            (mac.reached, mac.lost) = (mac.reached && !over, old[kvm] != nil)
            return mac
        }
            .map { mac in
                guard let kvm = mac.kvm, let mine = started[kvm], mine.at > askedAt else { return mac }
                var mac = mac
                mac.doing = mine.doing
                return mac
            }
        // Those that need a person come first; the rest keep their order.
        macs = list.filter { $0.needsYou || $0.plugOff } + list.filter { !$0.needsYou && !$0.plugOff }
        sitter = Self.sitter(added, list, was: sitter)
        strands = Self.strands(sitter, list, was: strands)
    }

    nonisolated static func identityFailure(_ error: KVMError?) -> Bool {
        error?.status == 503 && error?.said == "Can't check your identity with Tailscale. Try again in a moment."
    }

    public func identityTrouble(_ mac: Mac) -> Bool {
        mac.kvm.map { identityTrouble.contains($0) } ?? false
    }

    /// Nothing gives a usable answer, and every KVM asked says it can't check who you are: the gable says so once, for all.
    public var identityTroubleEverywhere: Bool { reachedAny == false && !silent.isEmpty && identityTrouble.count == silent.count }

    /// Why Housesitter's own word is old, or nil while its KVM answers.
    public var sitterTrouble: String? {
        guard reachedAny == false || sitterDown != nil else { return nil }
        return (sitter.map { identityTrouble.contains($0.kvm) } ?? identityTroubleEverywhere) ? "Its KVM answers, but can’t check who you are" : "Can’t reach Housesitter right now"
    }

    /// The Mac Housesitter runs beside, when nothing there has answered for ``patience`` and another KVM does: the phone's own line is fine then.
    /// Nil too while Housesitter answers on another of its KVMs.
    public var sitterDown: String? {
        strands.contains { strand in strand != sitter?.kvm && macs.contains { $0.kvm == strand && $0.reached } } ? nil : Self.down(sitter, macs)
    }

    static func down(_ sitter: Sitter?, _ macs: [Mac]) -> String? {
        guard let sitter, macs.contains(where: { $0.kvm != nil && $0.kvm != sitter.kvm && $0.reached }),
              macs.contains(where: { $0.kvm == sitter.kvm && $0.lost }) else { return nil }
        return macs.first { $0.kvm == sitter.kvm }?.title ?? sitter.mac
    }

    static func sitter(_ added: [KVM], _ macs: [Mac], was: Sitter?) -> Sitter? {
        if let was, let mac = macs.first(where: { $0.kvm == was.kvm }), !mac.reached { return was }
        let have = macs.filter { $0.housesitter != nil && $0.kvm != nil }
        guard let mac = have.first(where: { $0.kvm == added.first?.url }) ?? have.first, let kvm = mac.kvm else { return nil }
        return Sitter(kvm: kvm, mac: mac.name, agent: mac.housesitter)
    }

    /// Only the same Housesitter: another agent on a KVM is somebody else. What a KVM doesn't answer changes nothing.
    static func strands(_ sitter: Sitter?, _ macs: [Mac], was: [URL]) -> [URL] {
        guard let sitter else { return [] }
        let here = macs.filter(\.reached), agent = here.first { $0.kvm == sitter.kvm }?.housesitter ?? sitter.agent ?? macs.first { $0.kvm == sitter.kvm }?.housesitter
        let known = was.filter { kvm in !here.contains { $0.kvm == kvm } }
        let have = here.filter { agent != nil && $0.housesitter == agent }.compactMap(\.kvm)
        return ([sitter.kvm] + (known + have).sorted { $0.absoluteString < $1.absoluteString }).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }

    /// Each KVM speaks for its own Mac; the rest of the list is what the first to answer has heard, and what only another knows.
    static func merge(_ order: [KVM], _ answers: [KVM: [Mac]]) -> [Mac]? {
        guard let from = order.first(where: { answers[$0] != nil }), let first = answers[from] else { return nil }
        let known = first.map { heard in
            guard let kvm = heard.here ? from : heard.page.flatMap({ KVM($0.absoluteString) }) else { return heard }
            let own = answers[kvm]?.first(where: \.here)
            var mac = own ?? heard
            mac.kvm = kvm.url
            mac.page = kvm.url
            (mac.reached, mac.answered) = (own != nil, own != nil)
            return mac
        }
        // KVMs hear of each other only through the Macs, so one may not know of another that has answered here.
        let unheard = order.compactMap { kvm -> Mac? in
            guard !known.contains(where: { $0.kvm == kvm.url }), var mac = answers[kvm]?.first(where: \.here) else { return nil }
            (mac.kvm, mac.page) = (kvm.url, kvm.url)
            return mac
        }
        let list = known.filter { mac in mac.kvm != nil || !unheard.contains { $0.name == mac.name } } + unheard
        // What only another KVM knows stays too, the latest word on each. Else the house changes with which KVM comes first,
        // trouble goes unsaid, and a window moves under your finger.
        var missed: [Mac] = []
        for asked in order where asked != from {
            for heard in answers[asked] ?? [] where !heard.here {
                var mac: Mac = heard
                if let page = heard.page, let kvm = KVM(page.absoluteString) {
                    (mac.kvm, mac.page, mac.reached, mac.answered) = (kvm.url, kvm.url, false, false)
                    if list.contains(where: { $0.kvm == kvm.url }) { continue }
                } else if list.contains(where: { Self.same(mac, $0) }) { continue }
                guard let at = missed.firstIndex(where: { $0.id == mac.id }) else { missed.append(mac); continue }
                let old: Double = missed[at].at ?? 0, new: Double = mac.at ?? 0
                if new > old { missed[at] = mac }
            }
        }
        let housed: [Mac] = missed.filter { $0.kvm != nil }
        return list + missed.filter { mac in mac.kvm != nil || !housed.contains(where: { Self.same(mac, $0) }) }
    }

    /// Whether what is told by name alone is `known`: by its name, or for a Housesitter that had no Mac yet, by its KVM's.
    private static func same(_ mac: Mac, _ known: Mac) -> Bool {
        if known.name == mac.name { return true }
        guard mac.empty, let host = known.kvm?.host() else { return false }
        return host.prefix { $0 != "." } == mac.name
    }

    /// The new list, each Mac where it was. One it leaves out stays while a KVM that may know it is still being asked, and for
    /// as long as you have its KVM added, unless its KVM now answers by another name: a Mac must not vanish under your hands because another KVM answered first.
    static func keep(_ list: [Mac], _ was: [Mac], added: [KVM], waiting: Bool) -> [Mac] {
        let left = was.filter { mac in
            !list.contains { $0.id == mac.id || $0.name == mac.name && (mac.kvm == nil || $0.kvm != nil) } && (waiting || added.contains { $0.url == mac.kvm })
        }
        var all = list.filter { mac in mac.kvm != nil || !left.contains { $0.name == mac.name } } + left
        // If two Macs share a name in Settings, try the agent and model. Never change a chosen name.
        while true {
            let titles = Dictionary(grouping: all.indices, by: { all[$0].title.lowercased() })
            let clashes = titles.values.filter { $0.count > 1 }.joined().filter { !all[$0].displayNames.isEmpty }
            if clashes.isEmpty { break }
            for i in clashes { all[i].displayNames.removeFirst() }
        }
        let place = { (mac: Mac) in was.firstIndex { $0.id == mac.id } ?? was.firstIndex { $0.name == mac.name } ?? was.count }
        return all.enumerated().sorted { (place($0.element), $0.offset) < (place($1.element), $1.offset) }.map(\.element)
    }

    /// Starts what the Mac needs, such as Restart. The KVM checks again before it does anything.
    public func start(_ mac: Mac) async {
        guard let action = mac.action, let kvm = mac.address else { return }
        failed[mac.id] = nil
        do {
            if let doing = try await kvm.ask("/api/do", ["op": action.op], as: Started.self).doing {
                started[kvm.url] = (doing, .now)
                for i in macs.indices where macs[i].kvm == kvm.url { macs[i].doing = doing }
            }
        } catch {
            failed[mac.id] = (error as? KVMError)?.said ?? "\(mac.title) didn’t answer. Look again in a moment, before you try once more."
        }
        await asking?.value
        await refresh()
    }

    private struct Started: Decodable, Sendable { var doing: String? }

    /// How they all are, short enough for the gable, and shorter still for when a long name doesn't fit.
    public var gable: Gable {
        Self.gable(macs, reachedAny: reachedAny, tailscaleOff: tailscaleOff, asks: asks, held: (desk?.held.count ?? 0) + (wanted?.needsYou ?? 0), identityTrouble: identityTrouble)
    }

    public struct Gable: Equatable, Sendable {
        public var words: String
        /// The same in two lines, for a name too long for one.
        public var lines: String?
        /// Without the name, for one too long even for that.
        public var short: String?
    }

    /// "All is well" is said only when every Mac has just answered, and nothing the KVMs or Housesitter know of waits for you.
    static func gable(_ macs: [Mac], reachedAny: Bool?, tailscaleOff: Bool = false, asks: Int? = 0, held: Int = 0, identityTrouble: Set<URL> = []) -> Gable {
        if reachedAny == false, !tailscaleOff, !identityTrouble.isEmpty { return Gable(words: "Can’t check who you are") }
        if reachedAny == false { return Gable(words: tailscaleOff ? "Tailscale is off" : "Can’t reach home") }
        let need = macs.filter { $0.inTrouble && !$0.empty }
        if need.count > 1 { return Gable(words: "\(need.count) Macs need a look") }
        if let one = need.first ?? macs.first(where: \.inTrouble) {
            if one.lost, let kvm = one.kvm, identityTrouble.contains(kvm) { return Gable(words: "\(one.title)’s KVM can’t check who you are", lines: "\(one.title)’s KVM can’t\ncheck who you are", short: "Can’t check who you are") }
            if one.lost { return Gable(words: "Can’t reach \(one.title)", lines: "Can’t reach\n\(one.title)", short: "Can’t reach one Mac") }
            return Gable(words: "\(one.title): \(one.how)", lines: one.empty ? nil : "Look in on\n\(one.title)", short: one.empty ? nil : "One Mac: \(one.how)")
        }
        if let asks, asks > 0 { return Gable(words: "Housesitter needs your OK") }
        if reachedAny == nil || macs.contains(where: { !$0.reached }) { return Gable(words: "Connecting…") }
        if let busy = macs.first(where: { $0.work?.now != nil }) { return Gable(words: "Busy with \(busy.title)", lines: "Busy with\n\(busy.title)", short: "Housesitter is busy") }
        // Something on hold may wait for a person or not; a note under the windows says what it is.
        return Gable(words: asks == nil || held > 0 ? "Every Mac is well" : "All is well")
    }
}
