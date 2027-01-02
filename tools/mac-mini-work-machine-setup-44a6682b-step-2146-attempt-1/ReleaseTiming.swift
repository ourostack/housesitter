@testable import HousesitterKit
import Foundation
import Testing

@MainActor struct ReleaseTiming {
    private func stall(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }
    private func control(_ name: String) async throws {
        _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/chat/\(name)")!)
    }

    @Test func busyPhoneDefersItsFirstFailedRead() async throws {
        let kvm = try #require(KVM("http://127.0.0.1:4173"))
        for seconds in [25.0, 45.0, 46.0] {
            let suite = "synthetic-busy-\(UUID().uuidString)"
            let store = try #require(UserDefaults(suiteName: suite))
            defer { store.removePersistentDomain(forName: suite) }
            try await control("late-read")
            let talk = Talk(kvm: kvm, store: store)
            let started = Date.now
            async let first: Void = talk.refresh()
            try await Task.sleep(for: .seconds(1))
            stall(seconds - 1)
            await first
            print("RELEASE-TIMING requested=\(seconds), actual=\(-started.timeIntervalSinceNow), read=\(talk.read), trouble=\(String(describing: talk.trouble))")
            if seconds != 45 {
                let warning = ProcessInfo.processInfo.environment["PROOF_BUILD"] == "38" && seconds == 25
                #expect((talk.trouble != nil) == warning)
            }
            try await control("read-again")
            await talk.refresh()
            print("RELEASE-TIMING recovery after \(seconds): read=\(talk.read), trouble=\(String(describing: talk.trouble))")
            #expect(talk.read && talk.trouble == nil)
        }
    }
}
