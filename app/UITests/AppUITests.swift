import XCTest

/// The app against the page's made-up Macs (`python3 scripts/page-sample.py 4173`, started before the tests).
@MainActor final class AppUITests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func launch(adding: Bool = true, _ more: [String] = []) {
        app.launchArguments = ["-fresh", "YES"] + more + (adding ? ["-kvms", "(\"\(sample)\")"] : [])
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

    /// A new phone finds every Mac with nothing typed, and says what is wrong when Tailscale is off.
    func testANewPhoneFindsYourMacs() {
        launch(adding: false, ["-tailnet", "()"])
        _ = see("Tailscale is off on this phone")
        XCTAssertTrue(app.buttons["Open Tailscale"].firstMatch.exists)
        XCTAssertFalse(app.textFields.firstMatch.exists, "nothing to type")
        picture("tailscale off")
        launch(adding: false, ["-tailnet", "(\"http://127.0.0.1:9\")"])
        _ = see("Looking for your Macs")
        picture("looking")
        _ = see("No Mac has answered yet", 40)
        picture("no answer")
        launch(adding: false, ["-tailnet", "(\"\")"])
        _ = see("Can’t tell where to look yet", 40)
        picture("network unknown")
        launch(adding: false, ["-tailnet", "(\"http://127.0.0.1:9\", \"\(sample)\")"])
        _ = see("Studio")
        _ = see("Garage mini")
        _ = see("Kitchen iMac")
        picture("macs")
    }

    func testAFrozenMacAsksBeforeItRestarts() {
        launch()
        see("Garage mini").tap()
        let restart = app.buttons["Restart Garage mini"].firstMatch
        XCTAssertTrue(restart.waitForExistence(timeout: 20))
        picture("mac")
        restart.tap()
        _ = see("Anything unsaved on it is lost")
        picture("restart")
        app.buttons["Cancel"].firstMatch.tap()
    }

    func testLooksFirstAndControlsWhenAsked() {
        launch()
        see("Studio").tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        XCTAssertFalse(app.descendants(matching: .any)["Trackpad"].exists, "looking sends it nothing")
        sleep(3)
        picture("looking")
        let glass = app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.25))
        glass.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.25)))
        sleep(2)
        XCTAssertTrue(control.exists && control.isHittable, "a finger slid along its window doesn't leave it")
        control.tap()
        let pad = see("Trackpad")
        _ = see("The screen of Studio")
        sleep(3)
        picture("controlling")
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
        app.buttons["Stop controlling"].firstMatch.tap()
        XCTAssertTrue(control.waitForExistence(timeout: 10))
    }

    /// It is frozen and Housesitter is on it, so the words above the picture are at their longest.
    func testTheKeyboardCanAlwaysBePutAway() {
        defer { XCUIDevice.shared.orientation = .portrait }
        for (size, name) in [("UICTContentSizeCategoryL", "usual"), ("UICTContentSizeCategoryAccessibilityXXXL", "largest")] {
            launch(["-UIPreferredContentSizeCategoryName", size])
            see("Studio").tap()
            let control = app.buttons["Control Studio"].firstMatch, key = app.buttons["Keyboard"].firstMatch, keys = app.keyboards.firstMatch
            XCTAssertTrue(control.waitForExistence(timeout: 20))
            control.tap()
            _ = see("The screen of Studio")
            _ = see("frozen, so it may not answer you")
            for (way, turn) in [("upright", UIDeviceOrientation.portrait), ("sideways", .landscapeLeft)] {
                XCUIDevice.shared.orientation = turn
                let turned = expectation(for: NSPredicate { [app] _, _ in (app.frame.width > app.frame.height) == (turn != .portrait) }, evaluatedWith: nil)
                wait(for: [turned], timeout: 60)
                sleep(4) // a busy machine is still turning it, and a tap meanwhile is lost
                key.tap()
                XCTAssertTrue(keys.waitForExistence(timeout: 10))
                sleep(2)
                picture("typing \(way) \(name)")
                XCTAssertTrue(key.isHittable && key.frame.maxY <= keys.frame.minY, "\(way), \(name): \(key.frame) is above \(keys.frame)")
                key.tap()
                XCTAssertTrue(keys.waitForNonExistence(timeout: 10), "it puts the keyboard away")
                if way == "sideways" {
                    let hint = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'The picture is your trackpad'")).firstMatch
                    XCTAssertTrue(hint.waitForExistence(timeout: 10))
                    picture("sideways \(name)")
                    XCTAssertLessThan(hint.frame.height * 4, app.frame.height, "\(name): the hint leaves the Mac's screen in view")
                }
            }
            XCUIDevice.shared.orientation = .portrait
            sleep(2)
            picture("not typing \(name)")
        }
    }

    /// iOS 26 brings a closed keyboard's space back with the app, if you had turned the phone while it was up.
    func testNothingStaysRaisedAfterTyping() {
        launch()
        see("Studio").tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        sleep(2)
        let before = control.frame.maxY
        control.tap()
        _ = see("The screen of Studio")
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(3)
        XCUIDevice.shared.orientation = .portrait
        sleep(3)
        app.buttons["Stop controlling"].firstMatch.tap()
        sleep(2)
        XCUIDevice.shared.press(.home)
        sleep(3)
        app.activate()
        sleep(2)
        picture("back after typing")
        XCTAssertEqual(control.frame.maxY, before, accuracy: 2, "the bar is still at the bottom")
    }

    func testOffersToTellYouWhenAMacNeedsYou() {
        launch()
        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        see("Studio").tap()
        XCTAssertTrue(app.buttons["Control Studio"].firstMatch.waitForExistence(timeout: 20))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(offer.waitForExistence(timeout: 20))
        app.swipeUp()
        picture("offer")
        offer.tap()
        // No, so a simulator never signs up for real notifications.
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        XCTAssertTrue(no.waitForExistence(timeout: 20), "iOS asks only once you want it")
        no.tap()
        XCTAssertTrue(app.buttons["Open Settings"].firstMatch.waitForExistence(timeout: 10), "a no can be changed in Settings")
        XCTAssertFalse(offer.exists)
        picture("said no")
    }

    /// Its own work is on the house, and opens to what is on hold and what it did before, each with why.
    func testShowsWhatHousesitterIsWorkingOn() {
        launch(adding: true, ["-looked", "YES"])
        let note = see("Housesitter is working on")
        XCTAssertTrue(note.label.contains("Making room") && note.label.contains("on hold"))
        for _ in 0..<4 where !note.isHittable { app.swipeUp() }
        note.tap()
        _ = see("Setting up the kitchen iMac")
        _ = see("Its power cord has to go in the smart plug")
        _ = see("Found out why the clock was wrong after a restart")
        picture("its own work")
        app.buttons["Close"].firstMatch.tap()
        see("Studio").tap()
        _ = see("Runs from a smart plug")
        picture("on a plug")
    }

    func testHousesitterAnswers() {
        launch()
        see("Ask Housesitter").tap()
        // Not by its name: iOS 26 drops it until the app's Ouro has the fix (e204b1a in ouro-ui-apple).
        let words = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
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
