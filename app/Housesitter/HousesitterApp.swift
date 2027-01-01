import HousesitterKit
import OuroHX
import OuroIdeas
import SwiftUI

@main struct HousesitterApp: App {
    @UIApplicationDelegateAdaptor(Doorbell.self) private var doorbell
    @State private var fleet: Fleet
    @State private var screens = Screens()
    @State private var ideas: Ideas

    init() {
        // A UI test (`fresh`) starts with nothing kept, and may name the KVMs: ones a link added (`kvms`), or what is on the tailnet (`tailnet`; none is Tailscale off, and an empty one a network with no name).
        // With no `tailnet` it has Tailscale off, so a test on a Mac that is on a tailnet never finds the real KVMs.
        let defaults = UserDefaults.standard, testing = defaults.bool(forKey: "fresh")
        if testing, let id = Bundle.main.bundleIdentifier { defaults.removePersistentDomain(forName: id) }
        var offNetwork: SealedAsked?
        #if DEBUG
        // Fictional reports only: release builds have no endpoint or key override.
        if testing, let sample = defaults.string(forKey: "sealedSample"), let url = URL(string: sample),
           url.scheme == "http", url.host == "127.0.0.1", url.port == 4192 {
            let secret = Data(repeating: defaults.bool(forKey: "sealedSampleNonOwner") ? 8 : 7, count: 32)
            offNetwork = SealedAsked(store: defaults, key: { _ in secret }) {
                let (data, response) = try await URLSession.shared.data(from: url)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                return data
            }
        }
        #endif
        let find = (defaults.stringArray(forKey: "tailnet") ?? (testing ? [] : nil)).map { places in
            { @Sendable () async -> [KVM]? in places.isEmpty ? nil : places.compactMap { KVM($0) } }
        }
        _fleet = State(initialValue: Fleet(store: defaults, find: find, offNetwork: offNetwork))
        _ideas = State(initialValue: HouseIdeas.make(testing: testing))
    }

    var body: some Scene {
        WindowGroup { HomeView().environment(fleet).environment(screens).environment(doorbell.alerts).environment(ideas).ouroTheme(Paint.theme) }
    }
}
