import CryptoKit
import Foundation
import Testing
@testable import HousesitterKit

@MainActor @Suite struct SealedAskedTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let secret = Data(repeating: 7, count: 32)
    private let machine = "synthetic-devbox"

    private func envelope(sequence: Int = 1, age: TimeInterval = 0, text: String = "Paint the door") throws -> SealedAsked.Envelope {
        let report: [String: Any] = [
            "id": machine, "agent": "Birch", "mac": "Synthetic devbox", "quiet": false, "leave": [],
            "asks": [["id": "shed", "words": "Paint the shed", "asked": NSNull(), "changed": NSNull(), "waits": false,
                      "parts": [["text": text, "done": false, "who": ["now": true, "next": NSNull()]]]]],
        ]
        let plain = try JSONSerialization.data(withJSONObject: ["sequence": sequence, "at": ((now.timeIntervalSince1970 - age) * 1000).rounded(), "report": report])
        let box = try AES.GCM.seal(plain, using: SymmetricKey(data: secret),
                                   authenticating: Data("housesitter/asked/1/\(machine)".utf8))
        return SealedAsked.Envelope(version: 1, machine: machine, sealed: try #require(box.combined))
    }

    private func bytes(_ envelope: SealedAsked.Envelope) throws -> Data { try JSONEncoder().encode([envelope]) }
    private func defaults() -> UserDefaults { UserDefaults(suiteName: "sealed-test-\(UUID())")! }

    @Test func staleReportsKeepTheAssignedPartWithoutClaimingItIsCurrent() throws {
        let store = defaults()
        let source = SealedAsked(store: store, key: { _ in secret }, fetch: { Data() })
        try source.accept(bytes(envelope()), now: now)
        let fresh = Wanted(try source.reports(now: now))
        #expect(fresh.things(.now).first?.parts.first?.who.first?.agent.mac == "Synthetic devbox")
        let old = Wanted(try source.reports(now: now.addingTimeInterval(300)))
        #expect(old.things(.old).first?.parts.first?.text == "Paint the door")
        #expect(old.quiet.first?.heard == now)
        #expect(old.things(.now).isEmpty)
        let disk = try #require(store.data(forKey: "sealedAsked"))
        #expect(!String(decoding: disk, as: UTF8.self).contains("Paint"))
    }

    @Test func aDelayedFirstReportIsOldAndReplayCannotReviveItAcrossRestart() throws {
        let store = defaults()
        let source = SealedAsked(store: store, key: { _ in secret }, fetch: { Data() })
        try source.accept(bytes(envelope(sequence: 2, age: 600)), now: now)
        let restarted = SealedAsked(store: store, key: { _ in secret }, fetch: { Data() })
        try restarted.accept(bytes(envelope(sequence: 1)), now: now)
        #expect(try restarted.reports(now: now).first?.quiet == true)
        #expect(try restarted.reports(now: now).first?.at == (now.timeIntervalSince1970 - 600) * 1000)
    }

    @Test func wrongOwnerTamperingAndRelabelledSlotsRevealNoPart() throws {
        let original = try envelope()
        for mode in 0..<4 {
            let store = defaults()
            let source = SealedAsked(store: store, key: { _ in Data(repeating: mode == 0 ? 8 : 7, count: 32) }, fetch: { Data() })
            var changed = original
            if mode == 1 { changed.machine = "other-machine" }
            if mode == 2 { changed.sealed[20] ^= 1 }
            if mode == 3 { changed.version = 2 }
            #expect(throws: (any Error).self) { try source.accept(bytes(changed), now: now) }
            #expect(try source.reports(now: now).isEmpty)
        }
    }

    @Test func futureTimesConflictingSequencesAndClockRollbackAreRefused() throws {
        let source = SealedAsked(store: defaults(), key: { _ in secret }, fetch: { Data() })
        let first = try envelope()
        try source.accept(bytes(first), now: now)
        try source.accept(bytes(first), now: now)
        #expect(throws: (any Error).self) { try source.accept(bytes(envelope(age: -31)), now: now) }
        #expect(throws: (any Error).self) { try source.accept(bytes(envelope(text: "Changed")), now: now) }
        #expect(throws: (any Error).self) { try source.accept(bytes(envelope(sequence: 2, age: 1)), now: now) }
        #expect(try source.reports(now: now).first?.asks.first?.parts.first?.text == "Paint the door")
    }

    @Test func aFilteredRemoteCopyNeverDeletesCompleteKVMAsksOrApprovals() throws {
        let source = SealedAsked(store: defaults(), key: { _ in secret }, fetch: { Data() })
        try source.accept(bytes(envelope()), now: now)
        let remote = try #require(source.reports(now: now).first)
        var local = remote
        local.at = (remote.at ?? 0) - 1000
        var extra = try #require(local.asks.first)
        extra.id = "roof"
        extra.words = "Fix the roof"
        local.asks.append(extra)
        local.leave = [.init(id: "approval", tool: "shell", until: now.timeIntervalSince1970 * 1000 + 60000)]
        for quiet in [false, true] {
            local.quiet = quiet
            let supplement = Fleet.privateReports([remote], alongside: [local])
            #expect(supplement.isEmpty)
            let wanted = Wanted([local] + supplement)
            #expect(Set(wanted.things.map(\.id)) == ["shed", "roof"])
            if !quiet { #expect(wanted.leave.count == 1) }
        }
        local.at = remote.at
        #expect(Fleet.privateReports([remote], alongside: [local]).isEmpty)
        var other = remote
        other.id = "another-machine"
        #expect(Fleet.privateReports([other], alongside: [local]).count == 1)
    }

    @Test func removingOneAuthorizationKeepsOtherMachinesAcrossRestart() throws {
        let store = defaults()
        let source = SealedAsked(store: store, key: { _ in secret }, fetch: { Data() })
        let first = try envelope()
        var second = first
        second.machine = "another-machine"
        let plain = try AES.GCM.open(AES.GCM.SealedBox(combined: first.sealed), using: SymmetricKey(data: secret),
                                     authenticating: Data("housesitter/asked/1/\(machine)".utf8))
        var object = try #require(JSONSerialization.jsonObject(with: plain) as? [String: Any])
        var report = try #require(object["report"] as? [String: Any])
        report["id"] = second.machine
        object["report"] = report
        second.sealed = try #require(AES.GCM.seal(JSONSerialization.data(withJSONObject: object), using: SymmetricKey(data: secret),
                                                 authenticating: Data("housesitter/asked/1/\(second.machine)".utf8)).combined)
        try source.accept(JSONEncoder().encode([first, second]), now: now)
        let restarted = SealedAsked(store: store, key: { [secret] in $0 == "another-machine" ? secret : nil }, fetch: { Data() })
        try restarted.accept(JSONEncoder().encode([first, second]), now: now)
        #expect(try restarted.reports(now: now).map(\.id) == ["another-machine"])
        #expect(try restarted.reports(now: now.addingTimeInterval(300)).first?.quiet == true)
        let empty = SealedAsked(store: defaults(), key: { [secret] in $0 == "another-machine" ? secret : nil }, fetch: { Data() })
        try empty.accept(JSONEncoder().encode([first, second]), now: now)
        #expect(try empty.reports(now: now).map(\.id) == ["another-machine"])
    }

    @Test func revokingTheLastKeyRemovesAlreadyVisiblePlaintextImmediately() async throws {
        let store = defaults(), fixture = try bytes(envelope(age: now.timeIntervalSinceNow + 1))
        var authorized = true
        let source = SealedAsked(store: store, key: { [secret] _ in authorized ? secret : nil }, fetch: { fixture })
        let fleet = Fleet(store: store, find: { nil }, offNetwork: source)
        await fleet.refreshWanted()
        #expect(fleet.wanted?.things.first?.words == "Paint the shed")
        authorized = false
        await fleet.refreshWanted()
        #expect(fleet.wanted?.things.isEmpty == true)
        #expect(!fleet.hasOffNetworkReports)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["HS_SYNTHETIC_SEALED_FIXTURE"] != nil, "The hosted transport proof supplies Node's actual ciphertext."))
    func theActualNodeEngineReportOpensOnThePhone() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["HS_SYNTHETIC_SEALED_FIXTURE"])
        let fixture = try Data(contentsOf: URL(fileURLWithPath: path)), store = defaults()
        let source = SealedAsked(store: store, key: { _ in secret }, fetch: { fixture })
        let fleet = Fleet(store: store, find: { nil }, offNetwork: source)
        await fleet.refreshWanted()
        #expect(fleet.wantedTrouble == nil)
        #expect(fleet.hasOffNetworkReports)
        #expect(fleet.wanted?.things.first?.words == "Paint the shed")
        #expect(fleet.wanted?.things.first?.parts.first?.who.first?.agent.mac == "Synthetic devbox")
        #expect(fleet.wanted?.things.first?.parts.first?.who.first?.now == true)
    }
}
