import Foundation
import Testing
import UserNotifications

// Compile the extension's Notice.swift and Words.swift with a synthetic address instead of the shared keychain.
enum Told {
    static let kvm = URL(string: "notice-test://kvm")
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
    override class func canInit(with request: URLRequest) -> Bool { request.url?.scheme == "notice-test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let said = Answer.cases.map { ["from": "house", "id": $0.id, "text": $0.markdown] }
        let data = try! JSONSerialization.data(withJSONObject: ["said": said, "asks": []])
        client?.urlProtocol(self, didReceive: URLResponse(url: request.url!, mimeType: "application/json", expectedContentLength: data.count, textEncodingName: nil), cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@Test @MainActor func anAnswerNotificationReadsAsPlainWords() async throws {
    try #require(URLProtocol.registerClass(Answers.self))
    defer { URLProtocol.unregisterClass(Answers.self) }
    for answer in Answer.cases {
        let content = UNMutableNotificationContent()
        content.body = "Answered you."
        content.userInfo = ["kind": "answer", "turn": answer.id]
        let request = UNNotificationRequest(identifier: answer.id, content: content, trigger: nil)
        let notice = Notice()
        let body: String = await withCheckedContinuation { continuation in
            notice.didReceive(request) { continuation.resume(returning: $0.body) }
        }
        #expect(body == answer.expected, "\(answer.id)")
    }
}
