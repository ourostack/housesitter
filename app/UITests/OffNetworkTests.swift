import XCTest

@MainActor final class OffNetworkTests: XCTestCase {
    private let app = XCUIApplication()

    private func launch(_ state: String, nonOwner: Bool = false) {
        app.launchArguments = ["-fresh", "YES", "-looked", "NO", "-tailnet", "()",
                               "-sealedSample", "http://127.0.0.1:4192/\(state)"]
        if nonOwner { app.launchArguments += ["-sealedSampleNonOwner", "YES"] }
        app.launch()
    }

    private func element(_ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    func testAnOffNetworkPartIsVisibleToItsOwnerAndBecomesOldNews() {
        launch("fresh")
        picture("synthetic off-network first frame")
        let note = element("What you asked for")
        XCTAssertTrue(note.waitForExistence(timeout: 40))
        tapAboveTheBox(note, in: app)
        XCTAssertTrue(element("Being worked on now").waitForExistence(timeout: 15))
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Paint the shed'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        XCTAssertTrue(row.label.contains("Birch") && row.label.contains("Synthetic devbox"), row.label)
        picture("owner sees the synthetic off-network assignment")
        row.tap()
        XCTAssertTrue(element("Paint the door").waitForExistence(timeout: 15))
        XCTAssertTrue(element("Birch is on it").exists)
        picture("owner sees the assigned part")

        launch("quiet")
        XCTAssertTrue(note.waitForExistence(timeout: 40))
        tapAboveTheBox(note, in: app)
        XCTAssertTrue(element("Not heard from lately").waitForExistence(timeout: 15))
        XCTAssertTrue(element("Last heard from").exists)
        XCTAssertFalse(element("Being worked on now").exists)
        picture("last authenticated report is old news")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Paint the shed'")).firstMatch.tap()
        XCTAssertTrue(element("Paint the door").waitForExistence(timeout: 15))
        XCTAssertTrue(element("last heard from").exists)
        XCTAssertFalse(element("Birch is on it").exists)
        picture("stale assigned part retains its last report time")
    }

    func testANonOwnerCannotReadTheSyntheticAssignment() {
        launch("fresh", nonOwner: true)
        XCTAssertTrue(element("Can’t read off-network reports").waitForExistence(timeout: 40))
        XCTAssertFalse(element("Paint the shed").exists)
        XCTAssertFalse(element("Paint the door").exists)
        XCTAssertFalse(element("Birch").exists)
        picture("non-owner gets no decrypted assignment")
    }
}
