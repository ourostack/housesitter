import XCTest

/// The real Ideas screens and service store, against an explicitly synthetic HTTP contract.
@MainActor final class IdeasTests: XCTestCase {
    private let app = XCUIApplication()
    private let sample = "http://127.0.0.1:4194"

    override func setUp() async throws {
        continueAfterFailure = false
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/reset")!)
        XCUIDevice.shared.orientation = .portrait
    }

    private func start(macs: Bool = false) {
        app.launchArguments = ["-fresh", "YES", "-hour", "13", "-ideasSample", "YES",
                               "-tailnet", "(\"http://127.0.0.1:9\")"]
        if macs { app.launchArguments += ["-kvms", "(\"http://127.0.0.1:4173\")", "-looked", "YES"] }
        app.launch()
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func open() {
        let row = app.buttons["home.ideas"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        for _ in 0..<8 where !row.isHittable { app.swipeUp() }
        XCTAssertTrue(row.isHittable)
        XCTAssertGreaterThanOrEqual(row.frame.height, 44)
        picture("Ideas entry in its full home context")
        row.tap()
        XCTAssertTrue(app.buttons["Close"].firstMatch.waitForExistence(timeout: 10))
    }

    private struct Request: Decodable {
        var method: String
        var path: String
        var body: Body?
        struct Body: Decodable { var words: String? }
    }

    private func requests() async throws -> [Request] {
        let (data, _) = try await URLSession.shared.data(from: URL(string: sample + "/sample/requests")!)
        return try JSONDecoder().decode([Request].self, from: data)
    }

    func testSendFromHomeWithoutAnyMacAndKeepUnsentWordsPrivate() async throws {
        start()
        XCTAssertTrue(try await requests().isEmpty, "launch does not contact the idea service")
        open()
        let box = app.textViews.firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 10))
        let notice = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Leave out personal details'")).firstMatch
        XCTAssertTrue(notice.exists, "privacy guidance is beside the paper before Send")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Cloudflare'")).firstMatch.exists)
        box.tap()
        box.typeText("Make checking a pretend Mac easier")
        picture("Synthetic draft and disclosure before Send")
        XCTAssertFalse(try await requests().contains { $0.method != "GET" }, "typing sends no draft or search")
        app.buttons["Close"].firstMatch.tap()
        open()
        XCTAssertTrue(box.value as? String == "Make checking a pretend Mac easier", "closing keeps the draft")
        app.buttons["Send"].firstMatch.tap()
        let sent = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Sent.'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 15))
        picture("Synthetic idea accepted by the contract fixture")
        let sends = try await requests().filter { $0.method == "POST" && $0.path.hasSuffix("/ideas") }
        XCTAssertEqual(sends.count, 1)
        XCTAssertEqual(sends.first?.body?.words, "Make checking a pretend Mac easier")
        XCTAssertTrue(try await requests().allSatisfy { $0.path.hasPrefix("/v1/boards/rehearsal") })
    }

    func testFailedServiceDoesNotHideMacsAndKeepsTheDraft() async throws {
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/reset?fail")!)
        start(macs: true)
        let urgent = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Garage mini'")).firstMatch
        XCTAssertTrue(urgent.waitForExistence(timeout: 30))
        let row = app.buttons["home.ideas"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertLessThan(urgent.frame.minY, row.frame.minY, "the idea entry follows the Macs, never precedes them")
        XCTAssertTrue(try await requests().isEmpty, "a failed idea service cannot delay the home")
        open()
        let retry = app.buttons["Try again"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 15))
        let box = app.textViews.firstMatch
        box.tap()
        box.typeText("An entirely fictional improvement")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not sent' OR label CONTAINS 'didn’t send' OR label CONTAINS 'did not'")).firstMatch.waitForExistence(timeout: 15))
        XCTAssertEqual(box.value as? String, "An entirely fictional improvement")
        picture("Service failure with synthetic draft kept")
    }
}
