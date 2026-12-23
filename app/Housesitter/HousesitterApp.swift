import HousesitterKit
import OuroHX
import SwiftUI

@main struct HousesitterApp: App {
    @UIApplicationDelegateAdaptor(Doorbell.self) private var doorbell
    @State private var fleet: Fleet
    @State private var screens = Screens()

    init() {
        // A UI test starts with nothing kept, and may name the KVM to begin with.
        let defaults = UserDefaults.standard
        if defaults.bool(forKey: "fresh"), let id = Bundle.main.bundleIdentifier { defaults.removePersistentDomain(forName: id) }
        _fleet = State(initialValue: Fleet())
    }

    var body: some Scene {
        WindowGroup { HomeView().environment(fleet).environment(screens).environment(doorbell.alerts).ouroTheme(Paint.theme) }
    }
}
