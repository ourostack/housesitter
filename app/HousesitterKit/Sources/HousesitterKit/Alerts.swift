import Foundation
import Observation
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

/// Notifications: Housesitter answered, or waits for your leave. Apple's device token becomes an address that wakes only this
/// phone (`push/worker.mjs`), and every KVM gets that address. They carry no words: `Notice` fetches those from the KVM as one arrives.
@MainActor @Observable public final class Alerts: NSObject {
    public enum Kind: String, Sendable { case answer, leave, mac }

    /// The notification someone tapped. The app shows what it is about, then sets this back to nil.
    public var tapped: Kind?
    /// The message it answered, until the conversation has shown it.
    public var turn: String?
    /// Whether a Housesitter answer has appeared on this phone.
    public private(set) var answerShown: Bool
    /// Whether the conversation is on screen, which says it better than a notification does.
    @ObservationIgnored public var talking = false
    /// Nil until iOS has said whether it may tell you.
    public private(set) var allowed: Bool?
    /// Why none would come though iOS allows them, once it has had a moment to set them up.
    public private(set) var trouble: String?
    private var address: String?
    @ObservationIgnored private var told: Set<URL> = []
    @ObservationIgnored private var took: Set<URL> = []
    @ObservationIgnored private var since: Date?
    private let sender: URL
    private let store: UserDefaults

    public init(sender: URL = URL(string: "https://housesitter-push.mendelow-studio.workers.dev/phones")!, store: UserDefaults = .standard) {
        self.sender = sender
        self.store = store
        answerShown = store.bool(forKey: "notification-offer-after-answer")
        super.init()
    }

    /// Asks once whether it may tell you, after the person chooses the offer shown with an answer.
    public func ask() async {
        allowed = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        await start()
    }

    /// Remembers that an answer has appeared, so the offer can wait until someone is ready.
    public func sawAnswer() {
        guard !answerShown else { return }
        answerShown = true
        store.set(true, forKey: "notification-offer-after-answer")
    }

    /// Every start of the app: a phone's token changes now and then.
    public func start() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        allowed = status == .notDetermined ? nil : status != .denied
        #if canImport(UIKit)
        if allowed == true { UIApplication.shared.registerForRemoteNotifications() }
        #endif
    }

    /// Trades Apple's token for an address, once for each token.
    func registered(_ token: Data) async {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        if let kept = store.stringArray(forKey: "push"), kept.count == 2, kept[0] == hex { address = kept[1]; return }
        var request = URLRequest(url: sender, timeoutInterval: 12)
        request.httpMethod = "POST"
        request.httpBody = try? JSONEncoder().encode(["token": hex])
        struct Given: Decodable { var address: String }
        guard let (data, _) = try? await KVM.session.data(for: request), let given = try? JSONDecoder().decode(Given.self, from: data) else { return }
        store.set([hex, given.address], forKey: "push")
        (address, told, took) = (given.address, [], [])
    }

    /// Offers the address once to each KVM since the app started, as they and it turn up.
    public func follow(_ fleet: Fleet) async {
        since = nil
        while !Task.isCancelled {
            await tell(fleet.macs)
            check(allowed: allowed, now: .now)
            try? await Task.sleep(for: .seconds(3))
        }
    }

    /// Set up means Apple knows this phone, the sender gave it an address, and a KVM has that.
    func check(allowed: Bool?, now: Date) {
        guard allowed == true, took.isEmpty else { (since, trouble) = (nil, nil); return }
        since = since ?? now
        guard now.timeIntervalSince(since!) >= Fleet.patience else { return }
        trouble = address == nil ? "Notifications are on, but couldn’t be set up yet. Trying again…" : "Notifications are on, but no Mac’s Housesitter could take this phone’s address yet."
        guard address == nil else { return }
        since = now // and once more after as long again
        #if canImport(UIKit)
        UIApplication.shared.registerForRemoteNotifications()
        #endif
    }

    func tell(_ macs: [Mac]) async {
        guard let address else { return }
        for kvm in macs.filter(\.reached).compactMap(\.address) where !told.contains(kvm.url) {
            do {
                _ = try await kvm.ask("/api/talk", ["phone": address], as: Nothing.self)
                told.insert(kvm.url)
                took.insert(kvm.url)
            } catch {
                // One that won't take it from this device won't in three seconds either.
                if (error as? KVMError)?.refused == true { told.insert(kvm.url) }
            }
        }
    }
}

extension Alerts {
    /// You left the chat, and your message still hasn't reached Housesitter.
    public func unsent() async {
        let words = UNMutableNotificationContent()
        words.title = "Housesitter"
        words.body = "Your last message may not have arrived. Open the chat to check."
        words.userInfo = ["kind": Kind.answer.rawValue]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "unsent", content: words, trigger: nil))
    }

    public func clearUnsent() { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["unsent"]) }
}

/// With completion handlers: the `async` forms finish off the main thread, and iOS 27 closes the app for that (#1790).
extension Alerts: UNUserNotificationCenterDelegate {
    public nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                                   withCompletionHandler completionHandler: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        Task { @MainActor in completionHandler(talking ? [] : [.banner, .list, .sound]) }
    }

    public nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                                   withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let told = response.notification.request.content.userInfo
        let kind = (told["kind"] as? String).flatMap(Kind.init), turn = told["turn"] as? String
        Task { @MainActor in
            (self.turn, tapped) = (kind == .leave ? nil : turn, kind ?? .answer)
            completionHandler()
        }
    }
}

#if canImport(UIKit)
/// `@UIApplicationDelegateAdaptor(Doorbell.self)` in the app: iOS hands the token, and a tap that starts the app, only to this.
@MainActor public final class Doorbell: NSObject, UIApplicationDelegate {
    public let alerts = Alerts()

    public func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = alerts
        Task { await alerts.start() }
        return true
    }

    public func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Task { await alerts.registered(token) }
    }
}
#endif
