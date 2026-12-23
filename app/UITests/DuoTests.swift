import OuroHXTesting
import XCTest

/// The app on an iPhone Duo whose hinge really moves (ouro-ui-apple's Duo tour, in app.yml), against the page's made-up Macs.
/// One test, in order, because the hinge is the simulator's state.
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

        // Open like a book: the house on one page and a Mac on the other.
        try hinge.set(.open)
        sleep(3)
        XCTAssertTrue(one("Studio").waitForExistence(timeout: 20))
        one("Studio").tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20), "the Mac opens beside the house")
        XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.exists, "the house stays")
        sleep(3)
        try hinge.shot("2-book")
        app.buttons["Ask Housesitter"].firstMatch.tap()
        sleep(2)
        try hinge.shot("3-book-asking")
        app.buttons["Close"].firstMatch.tap()

        // Half folded: the Mac's screen stands above the fold, and your hands are below it.
        try hinge.rotateRight()
        try hinge.set(.partiallyOpen)
        sleep(3)
        try hinge.shot("4-tabletop")
        if !control.waitForExistence(timeout: 5) { one("Studio").tap() }
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try hinge.shot("5-tabletop-mac")
        control.tap()
        let screen = one("The screen of Studio, live"), pad = one("Trackpad")
        XCTAssertTrue(pad.waitForExistence(timeout: 20))
        sleep(3)
        try hinge.shot("6-tabletop-controlling")
        XCTAssertLessThan(screen.frame.maxY, pad.frame.minY, "the picture is above the pad")
        app.buttons["Stop controlling"].firstMatch.tap()
        XCTAssertTrue(control.waitForExistence(timeout: 20))
    }
}
