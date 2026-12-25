import OuroHXTesting
import XCTest

/// The app on an iPhone Duo whose hinge really moves (ouro-ui-apple's Duo tour, in app.yml), against the page's made-up Macs.
/// Each test sets the hinge first, because it is the simulator's state.
@MainActor final class DuoTests: XCTestCase {
    func testAMacFollowsTheFold() throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo job runs it.") }
        continueAfterFailure = true
        let hinge = try OuroDuoHinge()
        let app = XCUIApplication()
        func one(_ label: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch }

        try hinge.set(.closed)
        app.launchArguments = ["-fresh", "YES", "-kvms", "(\"http://127.0.0.1:4173\")"]
        app.launch()
        XCTAssertTrue(one("Studio").waitForExistence(timeout: 40))
        sleep(3)
        try hinge.shot("1-closed")

        // Watching on all of it, whichever way it is held.
        let whole = app.buttons["Full screen"].firstMatch, done = app.buttons["Close full screen"].firstMatch, seen = one("The screen of Studio")
        func watched(_ name: String) throws {
            sleep(3)
            try hinge.shot(name)
            // Unfolded, `app.frame` can still be as it was before the last turn. The picture says which way it lies.
            XCTAssertEqual(max(seen.frame.width, seen.frame.height), max(app.frame.width, app.frame.height), accuracy: 1, name)
            XCTAssertEqual(min(seen.frame.width, seen.frame.height), min(app.frame.width, app.frame.height), accuracy: 1, name)
        }
        func leave() {
            if !done.isHittable { seen.tap() }
            wait(for: [expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: done)], timeout: 5)
            done.tap()
            XCTAssertTrue(done.waitForNonExistence(timeout: 5))
        }
        one("Studio").tap()
        XCTAssertTrue(whole.waitForExistence(timeout: 20))
        whole.tap()
        try watched("1a-closed-full")
        try hinge.rotateRight()
        try watched("1b-closed-full-sideways")
        for _ in 1...3 { try hinge.rotateRight() }
        leave()
        XCTAssertTrue(whole.waitForExistence(timeout: 10))

        // Open like a book: the house on one page and a Mac on the other.
        try hinge.set(.open)
        sleep(3)
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20), "the Mac is beside the house")
        XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.exists, "the house stays")
        sleep(3)
        try hinge.shot("2-book")
        app.buttons["Ask Housesitter"].firstMatch.tap()
        sleep(2)
        try hinge.shot("3-book-asking")
        app.buttons["Close"].firstMatch.tap()

        XCTAssertTrue(whole.waitForExistence(timeout: 10))
        whole.tap()
        try watched("3a-open-full")
        try hinge.rotateRight()
        try watched("3b-open-full-tall")
        for _ in 1...3 { try hinge.rotateRight() }
        leave()

        // Your hands on it, open both ways: the Mac has the room.
        let screen = one("The screen of Studio"), pad = one("Trackpad"), stop = app.buttons["Stop controlling"].firstMatch
        control.tap()
        XCTAssertTrue(pad.waitForExistence(timeout: 20))
        sleep(3)
        try hinge.shot("4-book-controlling")
        XCTAssertGreaterThan(screen.frame.width, app.frame.width * 0.8, "the picture has the width")
        XCTAssertTrue(pad.frame.insetBy(dx: -1, dy: -1).contains(screen.frame), "and is the pad")
        XCTAssertGreaterThan(app.buttons["Zoom"].firstMatch.frame.minY, screen.frame.maxY, "the keys are clear of it")
        XCTAssertEqual(app.buttons["Return"].firstMatch.frame.minY, app.buttons["Keyboard"].firstMatch.frame.minY, accuracy: 1, "in one row, so the picture has the height")
        XCTAssertEqual(app.buttons["Option"].firstMatch.frame.height, app.buttons["Shift"].firstMatch.frame.height, accuracy: 1, "no word is broken")
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        let tip = app.buttons["Continue"].firstMatch // iOS shows how to swipe-type, once, over the keyboard
        if tip.waitForExistence(timeout: 3) { tip.tap() }
        sleep(2)
        try hinge.shot("5-book-typing")
        XCTAssertLessThan(screen.frame.maxY, app.keyboards.firstMatch.frame.minY, "what you type shows")
        app.buttons["Keyboard"].firstMatch.tap()
        try hinge.rotateRight()
        sleep(3)
        try hinge.shot("6-tall-controlling")
        XCTAssertGreaterThan(screen.frame.width, app.frame.width * 0.8, "the picture has the width")
        XCTAssertLessThan(screen.frame.maxY, pad.frame.minY, "the picture is above the pad")
        XCTAssertLessThan(app.buttons["Return"].firstMatch.frame.maxX, app.frame.maxX, "no key is cut off")
        stop.tap()

        // Half folded: the Mac's screen stands above the fold, and your hands are below it.
        try hinge.set(.partiallyOpen)
        sleep(3)
        try hinge.shot("7-tabletop")
        if !control.waitForExistence(timeout: 5) { one("Studio").tap() }
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try hinge.shot("8-tabletop-mac")
        control.tap()
        XCTAssertTrue(pad.waitForExistence(timeout: 20))
        sleep(3)
        try hinge.shot("9-tabletop-controlling")
        XCTAssertLessThan(screen.frame.maxY, pad.frame.minY, "the picture is above the pad")
        stop.tap()
        XCTAssertTrue(control.waitForExistence(timeout: 20))
    }
}

extension DuoTests {
    private func shutDuo() throws -> OuroDuoHinge {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo job runs it.") }
        let hinge = try OuroDuoHinge()
        try hinge.set(.closed)
        XCUIDevice.shared.orientation = .portrait
        return hinge
    }

    private func launchHouse(_ app: XCUIApplication, hour: String) -> XCUIElement {
        app.launchArguments = ["-fresh", "YES", "-hour", hour, "-tailnet", "(\"http://127.0.0.1:4173\")"]
        app.launch()
        let studio = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Studio'")).firstMatch
        XCTAssertTrue(studio.waitForExistence(timeout: 40))
        return studio
    }

    // On the cover, iOS 27.1 exposes the native Back button in a toolbar.
    private func navigationButtons(in app: XCUIApplication) -> XCUIElementQuery {
        let bars = [XCUIElement.ElementType.toolbar, .navigationBar].map(\.rawValue)
        return app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", bars)).buttons
    }

    private func namedBack(in app: XCUIApplication, _ visit: String) -> XCUIElement? {
        let buttons = navigationButtons(in: app)
        let back = buttons.matching(NSPredicate(format: "label IN %@", ["Back", "Home", "Back to Home"])).element
        guard back.waitForExistence(timeout: 10), buttons.count == 1, back.wait(for: \.isHittable, toEqual: true, timeout: 10) else {
            XCTFail("\(visit): expected one named, tappable Back button. Navigation labels: \(buttons.allElementsBoundByIndex.map(\.label))")
            return nil
        }
        print("\(visit): \(back.label)")
        return back
    }

    func testBackFromAMacOnTheShutPhone() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        let appearance = XCUIDevice.shared.appearance
        defer { XCUIDevice.shared.appearance = appearance }
        let control = app.buttons["Control Studio"].firstMatch
        func returnedHome(_ studio: XCUIElement) {
            XCTAssertTrue(control.waitForNonExistence(timeout: 10))
            XCTAssertTrue(navigationButtons(in: app).firstMatch.waitForNonExistence(timeout: 10))
            XCTAssertTrue(studio.waitForExistence(timeout: 10))
            XCTAssertTrue(studio.wait(for: \.isHittable, toEqual: true, timeout: 10))
        }
        for (name, look, hour) in [("light", XCUIDevice.Appearance.light, "13"), ("dark", .dark, "21")] {
            XCUIDevice.shared.appearance = look
            let studio = launchHouse(app, hour: hour)
            studio.tap()
            XCTAssertTrue(control.waitForExistence(timeout: 20))
            XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
            try hinge.shot("shut-mac-\(name)")
            let visit = "Shut Duo, iOS \(UIDevice.current.systemVersion), \(name)"
            guard let back = namedBack(in: app, visit) else { continue }
            back.tap()
            returnedHome(studio)
            try hinge.shot("shut-home-\(name)")

            studio.tap()
            XCTAssertTrue(control.waitForExistence(timeout: 20))
            XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
            guard namedBack(in: app, "\(visit), swipe from the left edge") != nil else { continue }
            let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.005, dy: 0.5))
            edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
            returnedHome(studio)
        }
    }

    func testBackWhileFoldingOnAMac() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        let studio = launchHouse(app, hour: "13")
        let control = app.buttons["Control Studio"].firstMatch
        let buttons = navigationButtons(in: app)
        studio.tap()
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try hinge.set(.open)
        XCTAssertTrue(studio.waitForExistence(timeout: 20), "the house is beside the Mac")
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        XCTAssertTrue(buttons.firstMatch.waitForNonExistence(timeout: 10), "no Back button beside the house")

        try hinge.rotateRight()
        try hinge.set(.partiallyOpen)
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
        guard buttons.element.waitForExistence(timeout: 10) else { return XCTFail("No Back button on the tabletop") }
        let original = buttons.element.label
        try hinge.set(.closed)
        _ = namedBack(in: app, "Folded shut on Studio")
        try hinge.shot("folded-shut-mac")
        try hinge.set(.partiallyOpen)
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
        XCTAssertTrue(buttons.element.wait(for: \.label, toEqual: original, timeout: 10), "the tabletop keeps its original Back label")
    }
}
