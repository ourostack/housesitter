import Foundation

/// One Mac, as a KVM's `/api/macs` tells it (`device/page.py`).
public struct Mac: Codable, Equatable, Identifiable, Sendable {
    public enum Tone: String, Codable, Sendable { case good, warn, bad, quiet }

    /// What this Mac needs a person to start, such as Restart.
    public struct Action: Equatable, Sendable {
        public var op: String
        public var word: String
    }

    public struct Did: Codable, Equatable, Sendable {
        public var text: String
        public var at: Double
    }

    /// What Housesitter is doing on this Mac, and the last thing it did. See ``Work``.
    public struct Glance: Decodable, Equatable, Sendable {
        public var now: Work.Now?
        public var last: Work.Deed?
    }

    /// The plug this Mac draws its power through.
    public struct Plug: Decodable, Equatable, Sendable {
        public var on: Bool
        var mac: Bool?
    }

    public var name: String
    var displayNames: [String]
    public var kind: String?
    public var agent: String?
    public var word: String
    public var tone: Tone
    public var note: String?
    public var at: Double?
    public var watts: Double?
    public var since: Double?
    public var page: URL?
    public var here: Bool
    public var action: Action?
    /// Whether the person looking may control this Mac. Its own KVM says so, and only to its owner.
    public var mayControl: Bool
    public var housesitter: String?
    public var doing: String?
    public var did: Did?
    public var work: Glance?
    /// Nil unless the Mac was seen drawing its power through it, and lately.
    public var plug: Plug?
    /// The KVM to ask about this Mac, and whether it answered just now. Filled in by ``Fleet``.
    public var kvm: URL?
    public var reached = true
    /// Whether it has answered at all, so that what you may do here is known. One missed answer doesn't unsay that.
    public var answered = true
    /// It hasn't answered for long enough to say so. Until then, not answering is only connecting.
    public var lost = false

    /// Two Macs without a KVM may have one name, and then their agents tell them apart.
    public var id: String { kvm?.absoluteString ?? agent.map { "\(name), \($0)" } ?? name }

    /// Whether a Housesitter looks after it, which is what gives it a window. One that only checks in by itself has none.
    public var hasHousesitter: Bool { kvm != nil || page != nil || onKVM }
    /// It is on a KVM that none can reach just now, or that has no Mac yet. A Mac that only checks in has neither.
    private var onKVM: Bool

    /// What a person would call it. The Mac's own name is kept for asking about it, since the KVMs know it by that.
    public var title: String {
        if empty { return "A box without a Mac" }
        let name = (displayNames.first ?? name).replacing("'", with: "’")
        guard let agent, Self.models.contains(name.lowercased()) else { return name }
        return "\(agent.replacing("'", with: "’"))’s \(name)"
    }
    /// Whose it is, where its name doesn't say.
    public var whose: String? {
        guard !empty else { return nil }
        guard displayNames.isEmpty, let agent = agent?.replacing("'", with: "’"), !title.localizedCaseInsensitiveContains(agent) else { return nil }
        return "\(agent)’s Mac"
    }
    /// A Housesitter with no Mac plugged in yet.
    public var empty: Bool { word == "No Mac yet" }
    /// How it is, inside a sentence.
    public var how: String { needsYou || !plugOff ? state.prefix(1).lowercased() + state.dropFirst() : "its plug is off" }
    /// How it is. A KVM that has gone quiet leaves its Mac "Awake" by the Mac's own word, with a warning.
    public var state: String { empty ? "No Mac connected" : word == "Awake" && tone == .warn ? "Can’t see its screen" : word }
    /// A name that says only what kind of Mac it is, which every other one of that kind has too.
    private static let models: Set = ["mac", "mac mini", "mac studio", "mac pro", "imac", "macbook", "macbook air", "macbook pro", "macbook neo"]

    public var needsYou: Bool { !empty && (tone == .bad || tone == .warn) }
    /// Its plug is off, and not because it is being restarted or turned on right now.
    public var plugOff: Bool { plug?.on == false && doing == nil && !lost }
    /// Something is wrong with it, whichever way: the house says so, and nothing outside is dressed up.
    public var inTrouble: Bool { needsYou || lost || plugOff }
    /// Its KVM hasn't said yet what you may do here, which is not the same as nothing.
    public var unheard: Bool { kvm != nil && !mayControl && !answered && !lost }
    public var address: KVM? { kvm.flatMap { KVM($0.absoluteString) } }

    enum CodingKeys: String, CodingKey {
        case name, kind, agent, word, tone, note, at, watts, since, page, here, action, housesitter, doing, did, work, plug, kvm, silent
        case displayNames = "display_names"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        displayNames = try c.decodeIfPresent([String].self, forKey: .displayNames) ?? []
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        agent = try c.decodeIfPresent(String.self, forKey: .agent)
        word = try c.decode(String.self, forKey: .word)
        tone = (try? c.decode(Tone.self, forKey: .tone)) ?? .quiet
        note = try c.decodeIfPresent(String.self, forKey: .note)
        at = try c.decodeIfPresent(Double.self, forKey: .at)
        watts = try c.decodeIfPresent(Double.self, forKey: .watts)
        since = try c.decodeIfPresent(Double.self, forKey: .since)
        page = try c.decodeIfPresent(URL.self, forKey: .page)
        here = try c.decodeIfPresent(Bool.self, forKey: .here) ?? false
        mayControl = c.contains(.action)
        if let words = try c.decodeIfPresent([String].self, forKey: .action), words.count == 2 { action = Action(op: words[0], word: words[1]) }
        housesitter = try c.decodeIfPresent(String.self, forKey: .housesitter)
        doing = try c.decodeIfPresent(String.self, forKey: .doing)
        did = try c.decodeIfPresent(Did.self, forKey: .did)
        work = try? c.decodeIfPresent(Glance.self, forKey: .work)
        plug = (try? c.decodeIfPresent(Plug.self, forKey: .plug)).flatMap { $0.mac == true ? $0 : nil }
        kvm = try c.decodeIfPresent(URL.self, forKey: .kvm)
        onKVM = here || c.contains(.silent) || word == "No Mac yet"
    }

    /// What is kept for the next launch: what was seen, and nothing about what may be done.
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        if !displayNames.isEmpty { try c.encode(displayNames, forKey: .displayNames) }
        try c.encodeIfPresent(kind, forKey: .kind)
        try c.encodeIfPresent(agent, forKey: .agent)
        try c.encode(word, forKey: .word)
        try c.encode(tone, forKey: .tone)
        try c.encodeIfPresent(note, forKey: .note)
        try c.encodeIfPresent(at, forKey: .at)
        try c.encodeIfPresent(since, forKey: .since)
        try c.encodeIfPresent(page, forKey: .page)
        try c.encodeIfPresent(kvm, forKey: .kvm)
        if onKVM { try c.encodeNil(forKey: .silent) }
    }
}

extension [Mac] {
    /// What a person would call the Mac the KVMs know as `name`. Two can have one name, and then nobody can say which is meant.
    public func title(of name: String) -> String {
        let named = filter { $0.name == name }
        return named.count == 1 ? named[0].title : name
    }
}
