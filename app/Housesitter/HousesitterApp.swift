import HousesitterKit
import OuroHX
import SwiftUI

@main struct HousesitterApp: App {
    @UIApplicationDelegateAdaptor(Doorbell.self) private var doorbell
    @State private var fleet: Fleet
    @State private var screens = Screens()

    init() {
        // A UI test (`fresh`) starts with nothing kept, and may name the KVMs: ones a link added (`kvms`), or what is on the tailnet (`tailnet`; none is Tailscale off, and an empty one a network with no name).
        // With no `tailnet` it has Tailscale off, so a test on a Mac that is on a tailnet never finds the real KVMs.
        Beat.start()
        let defaults = UserDefaults.standard, testing = defaults.bool(forKey: "fresh")
        if testing, let id = Bundle.main.bundleIdentifier { defaults.removePersistentDomain(forName: id) }
        _fleet = State(initialValue: (defaults.stringArray(forKey: "tailnet") ?? (testing ? [] : nil)).map { places in Fleet { places.isEmpty ? nil : places.compactMap { KVM($0) } } } ?? Fleet())
    }

    var body: some Scene {
        WindowGroup { HomeView().environment(fleet).environment(screens).environment(doorbell.alerts).ouroTheme(Paint.theme) }
    }
}
