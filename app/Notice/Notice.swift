import UserNotifications

/// Puts Housesitter's own words on a notification as it arrives. They come from the KVM over Tailscale, so Apple never has them.
/// iOS allows about 30 seconds; if the KVM doesn't answer in 20, it stays "Answered you."
final class Notice: UNNotificationServiceExtension, @unchecked Sendable {
    private struct Record: Decodable {
        struct Said: Decodable { var from: String, text: String, id: String?, who: String? }
        struct Ask: Decodable { var text: String }
        var said: [Said], asks: [Ask]
    }
    private var show: ((UNNotificationContent) -> Void)?, plain = UNNotificationContent()

    override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
        (self.show, plain) = (show, request.content)
        let kind = plain.userInfo["kind"] as? String ?? "answer", turn = plain.userInfo["turn"] as? String
        Task { let said = await words(kind, turn); finish(said?.text, by: said?.who) }
    }

    override func serviceExtensionTimeWillExpire() { finish(nil) }

    private func finish(_ words: String?, by who: String? = nil) {
        DispatchQueue.main.async { [self] in
            guard let show else { return } // once only
            self.show = nil
            guard let words, let told = plain.mutableCopy() as? UNMutableNotificationContent else { return show(plain) }
            told.body = words
            if let who { told.title = who }
            show(told)
        }
    }

    private func words(_ kind: String, _ turn: String?) async -> (text: String, who: String?)? {
        guard let kvm = Told.kvm, kind != "mac", let url = URL(string: "/api/talk?notice", relativeTo: kvm) else { return nil }
        let until = Date.now + 20
        while Date.now < until {
            if let (data, _) = try? await URLSession.shared.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)), let record = try? JSONDecoder().decode(Record.self, from: data) {
                if kind == "leave" { return record.asks.first.map { ($0.text, nil) } }
                return record.said.last { $0.from != "me" && (turn == nil || $0.id == turn) }.map { (String(plainWords($0.text).prefix(600)), $0.who) }
            }
            try? await Task.sleep(for: .seconds(1))
        }
        return nil
    }
}
