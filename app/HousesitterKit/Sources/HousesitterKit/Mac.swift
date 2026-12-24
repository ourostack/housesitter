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
    /// It hasn't answered for long enough to say so. Until then, not answering is only connecting.
    public var lost = false

    public var id: String { kvm?.absoluteString ?? name }

    public var needsYou: Bool { tone == .bad || tone == .warn }
    /// Its plug is off, and not because it is being restarted or turned on right now.
    public var plugOff: Bool { plug?.on == false && doing == nil && !lost }
    public var address: KVM? { kvm.flatMap { KVM($0.absoluteString) } }

    enum CodingKeys: String, CodingKey { case name, kind, agent, word, tone, note, at, watts, since, page, here, action, housesitter, doing, did, work, plug, kvm }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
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
    }

    /// What is kept for the next launch: what was seen, and nothing about what may be done.
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encodeIfPresent(kind, forKey: .kind)
        try c.encodeIfPresent(agent, forKey: .agent)
        try c.encode(word, forKey: .word)
        try c.encode(tone, forKey: .tone)
        try c.encodeIfPresent(note, forKey: .note)
        try c.encodeIfPresent(at, forKey: .at)
        try c.encodeIfPresent(since, forKey: .since)
        try c.encodeIfPresent(page, forKey: .page)
        try c.encodeIfPresent(kvm, forKey: .kvm)
    }
}
