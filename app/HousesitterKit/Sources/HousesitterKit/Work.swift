import Foundation

/// What Housesitter is doing, and what was done, newest first, each with why: on one Mac (`work()` in `device/page.py`), or on its own desk (``Fleet/desk``).
/// It is all from the records made at the time. Where none gave a reason, `why` is nil.
public struct Work: Decodable, Equatable, Sendable {
    /// Who did it. Any other name is another agent's.
    public enum By: Equatable, Sendable, Decodable {
        case housesitter, watchdog, you, other(String)
        public init(from decoder: any Decoder) throws {
            switch try decoder.singleValueContainer().decode(String.self) {
            case "housesitter": self = .housesitter
            case "watchdog": self = .watchdog
            case "you": self = .you
            case let name: self = .other(name)
            }
        }
    }

    public struct Now: Decodable, Equatable, Sendable {
        public var text: String
        public var why: String?
        public var by: By?
        private var since: Double?
        public var start: Date? { since.map { Date(timeIntervalSince1970: $0 / 1000) } }
    }

    public struct Deed: Decodable, Equatable, Sendable {
        public var text: String
        public var why: String?
        public var by: By?
        private var at: Double
        public var date: Date { Date(timeIntervalSince1970: at / 1000) }
    }

    /// Work it began and can't go on with yet.
    public struct Held: Decodable, Equatable, Sendable {
        public var text: String
        public var why: String?
        /// What has to happen first, and not always by you.
        public var needs: String?
    }

    /// Nil when nothing is under way.
    public var now: Now?
    public var past: [Deed]
    private var waiting: [Held]?
    /// What is on hold, newest first. Only its own desk has any.
    public var held: [Held] { waiting ?? [] }
    private var looked: Double?
    /// How many seconds pass between looks.
    public var every: Double?
    /// When this Mac was last looked at.
    public var lookedAt: Date? { looked.map { Date(timeIntervalSince1970: $0 / 1000) } }

    public static func of(_ kvm: KVM) async throws -> Work { try await kvm.ask("/api/work") }
}
