import OuroFeel
import XCTest

/// Saves the app's main pages, with the page's made-up Macs in them, for Ouro Feel's review of a build that's out (pages.yml). It judges nothing.
@MainActor final class PagesTests: XCTestCase {
    private let app = XCUIApplication()

    func testSaveThePages() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["OURO_FEEL_PAGES"] == "1", "pages.yml runs this once a build is out")
        continueAfterFailure = true
        let feel = OuroFeel(app)
        func save(_ page: String) { sleep(2); feel.expect(feel.savePage(page)) }

        // What people open Housesitter to do, a page at a time, so the review can count the taps.
        start()
        save("Main job 1: The house")
        tapAboveTheBox(see("Studio"), in: app)
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 40), "the Mac didn't open")
        // For the sample's first two minutes Housesitter is still at this Mac's screen, and its page says more.
        let busy = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Using its screen'")).firstMatch
        XCTAssertTrue(busy.waitForNonExistence(timeout: 180), "Housesitter is still using the Mac's screen")
        save("Main job 2: A Mac")
        control.tap()
        _ = see("Trackpad")
        save("Main job 3: Controlling it")

        start()
        app.buttons["Ask Housesitter"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Close"].firstMatch.waitForExistence(timeout: 40), "the chat didn't open")
        save("The chat")

        start()
        let work = see("Housesitter is working on")
        for _ in 0..<4 where !work.isHittable { app.swipeUp() }
        work.tap()
        _ = see("Setting up the kitchen iMac")
        save("Its own work")

        start()
        see("What you asked for").tap()
        _ = see("Needs you")
        save("What you asked for")

        // Somebody new: a phone without Tailscale on, then the house with its hint still showing.
        app.launchArguments = ["-fresh", "YES", "-hour", "13", "-tailnet", "()"]
        app.launch()
        _ = see("Tailscale is off on this phone")
        save("First run 1: Tailscale is off")
        start(looked: "NO")
        save("First run 2: The house")
    }

    private func start(looked: String = "YES") {
        app.launchArguments = ["-fresh", "YES", "-looked", looked, "-hour", "13", "-kvms", "(\"http://127.0.0.1:4173\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
        app.launch()
        _ = see("Studio")
    }

    private func see(_ label: String) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: 40), "no \(label)")
        return found
    }
}
