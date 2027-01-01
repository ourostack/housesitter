import UserNotifications

/// Puts Housesitter's own words on a notification as it arrives. They come from the KVM over Tailscale, so Apple never has them.
/// iOS allows about 30 seconds; if the KVM doesn't answer in 20, it stays "Answered you."
final class Notice: UNNotificationServiceExtension, @unchecked Sendable {
    private struct Record: Decodable {
        struct Said: Decodable { var from: String, text: String, id: String? }
        struct Ask: Decodable { var text: String, turn: String? }
        var said: [Said], asks: [Ask]
    }
    private var show: ((UNNotificationContent) -> Void)?, plain = UNNotificationContent()

    override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
        (self.show, plain) = (show, request.content)
        let kind = plain.userInfo["kind"] as? String ?? "answer", turn = plain.userInfo["turn"] as? String
        Task { finish(await words(kind, turn)) }
    }

    override func serviceExtensionTimeWillExpire() { finish(nil) }

    private func finish(_ words: String?) {
        DispatchQueue.main.async { [self] in
            guard let show else { return } // once only
            self.show = nil
            guard let words, let told = plain.mutableCopy() as? UNMutableNotificationContent else { return show(plain) }
            told.body = words
            show(told)
        }
    }

    /// From whichever of its KVMs has them: the notification doesn't say which sent it.
    private func words(_ kind: String, _ turn: String?) async -> String? {
        let kvms = Told.kvms
        guard !kvms.isEmpty, kind != "mac" else { return nil }
        return await withTaskGroup(of: Words?.self) { group in
            for kvm in kvms { group.addTask { await Self.words(kind, turn, kvm) } }
            // One KVM can say a message was stopped, or ask about another, while the next one has the answer.
            var second: String?, waiting = kvms.count
            for await words in group {
                waiting -= 1
                if let words, words.sure { group.cancelAll(); return words.text }
                let first = second == nil
                second = second ?? words?.text
                if waiting == 0 { group.cancelAll(); return second }
                guard first, let words else { continue }
                // iOS shows the plain words after 30 seconds, and a KVM that is off never answers.
                group.addTask { try? await Task.sleep(for: .seconds(5)); return Words(text: words.text, sure: true) }
            }
            return second
        }
    }

    private struct Words: Sendable { var text: String, sure: Bool }

    private static func words(_ kind: String, _ turn: String?, _ kvm: URL) async -> Words? {
        guard let url = URL(string: "/api/talk?notice", relativeTo: kvm) else { return nil }
        let until = Date.now + 20
        while Date.now < until, !Task.isCancelled {
            if let (data, _) = try? await URLSession.shared.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: max(1, min(8, until.timeIntervalSinceNow)))), let record = try? JSONDecoder().decode(Record.self, from: data) {
                if kind == "leave" {
                    // One that says it is about another message is never shown for this one. An older page doesn't say.
                    let ask = record.asks.first { turn == nil || $0.turn == turn } ?? record.asks.first { $0.turn == nil }
                    return ask.map { Words(text: $0.text, sure: turn != nil && $0.turn == turn) }
                }
                let said = record.said.filter { $0.from != "me" && (turn == nil || $0.id == turn) }
                return (said.last { $0.from != "app" } ?? said.last).map { Words(text: String(plainWords($0.text).prefix(600)), sure: $0.from != "app") }
            }
            try? await Task.sleep(for: .seconds(1))
        }
        return nil
    }
}
