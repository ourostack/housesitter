import CryptoKit
import Foundation

/// A read-only, opt-in source of reports sealed by already authorized machines. There is no relay or key enrollment default.
/// Only ciphertext is remembered; the caller supplies keys from its authorized secret store on every read.
@MainActor public final class SealedAsked {
    struct Envelope: Codable, Sendable {
        var version: Int
        var machine: String
        var sealed: Data
    }
    struct Opened: Decodable {
        var sequence: UInt64
        var at: Double
        var report: Wanted.Report
    }
    public enum Failure: Error { case invalidReport, wrongMachine, futureReport, conflictingReport }
    private let store: UserDefaults
    private let key: (String) -> Data?
    private let fetch: () async throws -> Data
    private let name = "sealedAsked"
    private static let freshness: TimeInterval = 300

    public init(store: UserDefaults, key: @escaping (String) -> Data?, fetch: @escaping () async throws -> Data) {
        self.store = store
        self.key = key
        self.fetch = fetch
    }

    private func open(_ envelope: Envelope, now: Date) throws -> Opened {
        guard envelope.version == 1, envelope.machine.range(of: "^[a-zA-Z0-9_-]{1,100}$", options: .regularExpression) != nil,
              envelope.sealed.count <= (1 << 20) + 28, let secret = key(envelope.machine), secret.count == 32 else {
            throw Failure.invalidReport
        }
        let box = try AES.GCM.SealedBox(combined: envelope.sealed)
        let bytes = try AES.GCM.open(box, using: SymmetricKey(data: secret),
                                     authenticating: Data("housesitter/asked/1/\(envelope.machine)".utf8))
        let opened = try JSONDecoder().decode(Opened.self, from: bytes)
        guard opened.sequence > 0, opened.sequence <= 9_007_199_254_740_991, opened.at.isFinite,
              opened.at >= 0, opened.at.rounded() == opened.at else { throw Failure.invalidReport }
        guard opened.report.id == envelope.machine else { throw Failure.wrongMachine }
        guard opened.at / 1000 <= now.timeIntervalSince1970 + 30 else { throw Failure.futureReport }
        return opened
    }

    func accept(_ bytes: Data, now: Date) throws {
        guard bytes.count <= 4 << 20 else { throw Failure.invalidReport }
        let incoming = try JSONDecoder().decode([Envelope].self, from: bytes)
        var kept = try store.data(forKey: name).map { try JSONDecoder().decode([String: Envelope].self, from: $0) } ?? [:]
        for envelope in incoming {
            guard key(envelope.machine) != nil else { continue }
            let next = try open(envelope, now: now)
            if let before = kept[envelope.machine] {
                let previous = try open(before, now: now)
                if next.sequence < previous.sequence { continue }
                if next.sequence == previous.sequence {
                    guard envelope.sealed == before.sealed else { throw Failure.conflictingReport }
                    continue
                }
                guard next.at >= previous.at else { throw Failure.invalidReport }
            }
            kept[envelope.machine] = envelope
        }
        store.set(try JSONEncoder().encode(kept), forKey: name)
    }

    func reports(now: Date) throws -> [Wanted.Report] {
        let kept = try store.data(forKey: name).map { try JSONDecoder().decode([String: Envelope].self, from: $0) } ?? [:]
        return try kept.values.compactMap { envelope in
            guard key(envelope.machine) != nil else { return nil }
            let opened = try open(envelope, now: now)
            var report = opened.report
            report.at = opened.at
            report.quiet = now.timeIntervalSince1970 - opened.at / 1000 >= Self.freshness
            return report
        }
    }

    func refresh(now: Date = .now) async throws {
        try accept(await fetch(), now: now)
    }
}
