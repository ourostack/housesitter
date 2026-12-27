import Foundation
import UserNotifications

// A loopback URL instead of the shared device keychain. No notification is scheduled.
enum Told {
    static let kvm = URL(string: "http://127.0.0.1:4173")
}

@main enum Preview {
    static func main() async throws {
        for key in ["rich", "odd", "long"] {
            _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/case/" + key)!)
            let notice = Notice()
            let content = UNMutableNotificationContent()
            content.body = "Unavailable"
            content.userInfo = ["kind": "answer", "turn": "turn-" + key]
            let request = UNNotificationRequest(identifier: key, content: content, trigger: nil)
            let body: String = await withCheckedContinuation { continuation in
                notice.didReceive(request) { continuation.resume(returning: $0.body) }
            }
            print(key, body.count, body.debugDescription)
        }
    }
}
