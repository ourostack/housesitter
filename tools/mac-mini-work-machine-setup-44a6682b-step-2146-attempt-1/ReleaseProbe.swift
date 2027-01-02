@testable import HousesitterKit
import Foundation
import Testing

@MainActor struct ReleaseProbe {
    private func control(_ name: String) async throws {
        _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/chat/\(name)")!)
    }

    @Test(arguments: [1, 2]) func oneSlowFleetRefresh(_ take: Int) async throws {
        let suite = "synthetic-fleet-\(UUID().uuidString)"
        let store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        store.set(["http://127.0.0.1:9"], forKey: "kvms")
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"http://127.0.0.1:9"}]"#.utf8), forKey: "macs")
        actor Discovery {
            var first = true
            func find() async -> [KVM] {
                if first {
                    first = false
                    try? await Task.sleep(for: .seconds(16))
                }
                return []
            }
        }
        let discovery = Discovery()
        let fleet = Fleet(store: store) { await discovery.find() }
        await fleet.refresh()
        print("RELEASE-OBSERVATION first slow fleet refresh take \(take): reachedAny=\(String(describing: fleet.reachedAny)); lost=\(fleet.macs.map(\.lost)); words=\(fleet.macs.map(\.word)); gable=\(fleet.gable.words)")
        let build = ProcessInfo.processInfo.environment["PROOF_BUILD"]
        #expect(fleet.reachedAny == (build == "37" ? false : nil))
        #expect(fleet.macs.map(\.lost) == [build == "37"])
        await fleet.refresh()
        print("RELEASE-OBSERVATION second silent fleet refresh: reachedAny=\(String(describing: fleet.reachedAny)); lost=\(fleet.macs.map(\.lost)); gable=\(fleet.gable.words)")
        #expect(fleet.reachedAny == false)
        #expect(fleet.macs.map(\.lost) == [true])
    }

    @Test func realLateChatReads() async throws {
        guard ProcessInfo.processInfo.environment["PROOF_BUILD"] != "37" else { return }
        let kvm = try #require(KVM("http://127.0.0.1:4173"))
        for take in 1...3 {
            let suite = "synthetic-chat-\(UUID().uuidString)"
            let store = try #require(UserDefaults(suiteName: suite))
            defer { store.removePersistentDomain(forName: suite) }
            try await control("late-read")
            let talk = Talk(kvm: kvm, store: store)
            let started = Date.now
            await talk.refresh()
            print("RELEASE-OBSERVATION chat take \(take), elapsed=\(-started.timeIntervalSinceNow), read=\(talk.read), trouble=\(String(describing: talk.trouble))")
            #expect((talk.trouble == nil) == (ProcessInfo.processInfo.environment["PROOF_BUILD"] == "39"))
            try await control("read-again")
            await talk.refresh()
            print("RELEASE-OBSERVATION chat recovery take \(take), read=\(talk.read), trouble=\(String(describing: talk.trouble))")
            #expect(talk.read && talk.trouble == nil)
        }
        try await control("refused")
        let refused = Talk(kvm: kvm, store: try #require(UserDefaults(suiteName: "synthetic-refused-\(UUID().uuidString)")))
        await refused.refresh()
        print("RELEASE-OBSERVATION explicit first refusal: \(String(describing: refused.trouble))")
        #expect(refused.trouble == "The KVM refused this read.")
        try await control("read-again")
    }
}
