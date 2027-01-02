import XCTest

@MainActor final class Native1999Tests: XCTestCase {
    func testAnotherPhonesHeldMessageIsAnswered() throws {
        let urls = try XCTUnwrap(ProcessInfo.processInfo.environment["RELEASE1999_KVMS"])
        let app = XCUIApplication()
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-kvms", urls]
        app.launch()
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        ask.tap()
        let answer = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", "answers: on both")).firstMatch
        let answered = answer.waitForExistence(timeout: 60)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "another-phone-surrounding-window"
        shot.lifetime = .keepAlways
        add(shot)
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "another-phone-accessibility"
        tree.lifetime = .keepAlways
        add(tree)
        XCTAssertTrue(answered, "The held message from another fictional phone was answered")
    }
}
