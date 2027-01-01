import Foundation
import Testing
import UserNotifications

// Compile the extension's Notice.swift and Words.swift with a synthetic address instead of the shared keychain.
enum Told {
    nonisolated(unsafe) static var kvms = [URL(string: "notice-test://kvm")!, URL(string: "notice-test://other")!]
}

private struct Answer {
    let id: String, markdown: String, expected: String

    static let cases: [Answer] = {
        let literal = "2 * 3 * 4, snake_case_name, *.log, [sic] (really!) — café 🪴"
        let long = String(repeating: "é", count: 599)
        return [
            Answer(id: "unfinished", markdown: "Odd **unfinished and _open [partial]( here — café 🪴\n\n```swift\nstillVisible\nlastOdd",
                   expected: "Odd unfinished and open partial here — café 🪴\nstillVisible\nlastOdd"),
            Answer(id: "mixed", markdown: "Odd **unfinished and _open [partial]( here: snake_case, *67",
                   expected: "Odd unfinished and open partial here: snake_case, *67"),
            Answer(id: "address", markdown: "Read [résumé](https://example.invalid/a_b",
                   expected: "Read résumé https://example.invalid/a_b"),
            Answer(id: "complete", markdown: "## North report\n\n**Bold** and *italic* with `let x = 7`.\n\n- Cedar\n- Maple\n  - Birch\n\n[Guide](https://example.invalid)\n\n```\nprint(42)\n```\n\nFinish",
                   expected: "North report\nBold and italic with let x = 7.\n• Cedar\n• Maple\n• Birch\nGuide\nprint(42)\nFinish"),
            Answer(id: "long", markdown: "**\(long)**👩🏽‍💻more", expected: long + "👩🏽‍💻"),
            Answer(id: "literal", markdown: literal, expected: literal),
            Answer(id: "dial", markdown: "Dial *67 before calling", expected: "Dial *67 before calling"),
            Answer(id: "name", markdown: "Use _cache for storage", expected: "Use _cache for storage"),
        ]
    }()
}

private final class Answers: URLProtocol {
    nonisolated(unsafe) static var silent = false, older = false
    override class func canInit(with request: URLRequest) -> Bool { request.url?.scheme == "notice-test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        // The other KVM was stopped at each, waits for leave to do something else, and is the first to say so.
        let other = request.url?.host() == "other"
        let said = Answer.cases.map { ["from": other ? "app" : "agent", "id": $0.id, "text": other ? "It was stopped before it finished." : $0.markdown] }
        let stopped = [["from": "app", "id": "stopped", "text": "It was stopped before it finished."]]
        var asks = [["id": "1", "text": other ? "Open the garage" : "Restart the Mac", "turn": other ? "b" : "a"]]
        if Self.older { asks[0]["turn"] = nil }
        if !other, Self.silent { return }
        if !other { Thread.sleep(forTimeInterval: 0.05) }
        let data = try! JSONSerialization.data(withJSONObject: ["said": said + stopped, "asks": asks])
        client?.urlProtocol(self, didReceive: URLResponse(url: request.url!, mimeType: "application/json", expectedContentLength: data.count, textEncodingName: nil), cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@Test @MainActor func anAnswerNotificationReadsAsPlainWords() async throws {
    try #require(URLProtocol.registerClass(Answers.self))
    defer { URLProtocol.unregisterClass(Answers.self) }
    for (kind, turn, expected, silent) in Answer.cases.map({ ("answer", $0.id, $0.expected, false) }) + [("leave", "a", "Restart the Mac", false), ("answer", "long", "It was stopped before it finished.", true), ("leave", "a", "Answered you.", true)] {
        Answers.silent = silent
        let began = Date.now
        let content = UNMutableNotificationContent()
        content.body = "Answered you."
        content.userInfo = ["kind": kind, "turn": turn]
        let request = UNNotificationRequest(identifier: turn, content: content, trigger: nil)
        let notice = Notice()
        let body: String = await withCheckedContinuation { continuation in
            notice.didReceive(request) { continuation.resume(returning: $0.body) }
        }
        // What the other KVM asks leave for is about another message, so the plain words stay.
        #expect(body == expected && -began.timeIntervalSinceNow < (kind == "leave" && silent ? 23 : 15), "\(turn)")
    }
    Answers.silent = false
    let both = Told.kvms
    defer { Told.kvms = both }
    for older in [false, true] {
        (Told.kvms, Answers.older) = ([both[1]], older)
        let content = UNMutableNotificationContent()
        content.body = "Answered you."
        content.userInfo = ["kind": "leave", "turn": "a"]
        let notice = Notice()
        let body: String = await withCheckedContinuation { continuation in
            notice.didReceive(UNNotificationRequest(identifier: "a", content: content, trigger: nil)) { continuation.resume(returning: $0.body) }
        }
        #expect(body == (older ? "Open the garage" : "Answered you."), "only an older page leaves open which message it asks about")
    }
    Answers.older = false
    for kvms in [both, [both[0]]] {
        Told.kvms = kvms
        let began = Date.now, content = UNMutableNotificationContent()
        content.userInfo = ["kind": "answer", "turn": "stopped"]
        let notice = Notice()
        let body: String = await withCheckedContinuation { continuation in
            notice.didReceive(UNNotificationRequest(identifier: "stopped", content: content, trigger: nil)) { continuation.resume(returning: $0.body) }
        }
        #expect(body == "It was stopped before it finished." && -began.timeIntervalSinceNow < 2, "nothing better can come from \(kvms.count)")
    }
}
