import XCTest

/// The app against the page's made-up Macs (`python3 scripts/page-sample.py 4173`, started before the tests).
@MainActor final class AppUITests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func launch(adding: Bool = true) {
        app.launchArguments = ["-fresh", "YES"] + (adding ? ["-kvms", "(\"\(sample)\")"] : [])
        app.launch()
    }

    private func see(_ label: String, _ wait: TimeInterval = 20) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: wait), "no \(label)")
        return found
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testTheFirstKVMFindsTheRest() {
        launch(adding: false)
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        picture("first run")
        field.tap()
        field.typeText("nowhere")
        app.buttons["Add"].firstMatch.tap()
        _ = see("No answer from it", 30)
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 10) + sample + "\n")
        _ = see("Studio")
        _ = see("Garage mini")
        _ = see("Kitchen iMac")
        picture("macs")
    }

    func testAFrozenMacAsksBeforeItRestarts() {
        launch()
        see("Garage mini").tap()
        let restart = app.buttons["Restart"].firstMatch
        XCTAssertTrue(restart.waitForExistence(timeout: 20))
        picture("mac")
        restart.tap()
        _ = see("Anything unsaved on it is lost")
        picture("restart")
        app.buttons["Cancel"].firstMatch.tap()
    }

    func testTakesAMacOver() {
        launch()
        see("Studio").tap()
        let take = app.buttons["Take over"].firstMatch
        XCTAssertTrue(take.waitForExistence(timeout: 20))
        take.tap()
        let pad = see("Trackpad")
        _ = see("Studio, live")
        sleep(3)
        picture("take over")
        pad.tap()
        app.buttons["Command"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Command"].firstMatch.isSelected)
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText("a")
        XCTAssertFalse(app.buttons["Command"].firstMatch.isSelected, "a held key goes with one press")
        picture("typing")
        app.buttons["Keyboard"].firstMatch.tap()
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        picture("sideways")
        XCUIDevice.shared.orientation = .portrait
        app.buttons["Done"].firstMatch.tap()
        _ = see("Used for")
    }

    func testHousesitterAnswers() {
        launch()
        see("Housesitter").tap()
        let words = app.textViews["Message Housesitter"].exists ? app.textViews["Message Housesitter"] : app.textFields["Message Housesitter"]
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        words.tap()
        words.typeText("How is Studio?")
        app.buttons["Send"].firstMatch.tap()
        _ = see("How is Studio?")
        picture("sent")
        _ = see("Studio froze at 9:16")
        picture("answered")
    }
}
