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

        // For the sample's first minute Housesitter is still at Studio's screen, and Studio's page says more.
        start()
        tapAboveTheBox(see("Studio"), in: app)
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 40), "the Mac didn't open")
        let busy = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Using its screen'")).firstMatch
        XCTAssertTrue(busy.waitForNonExistence(timeout: 180), "Housesitter is still using the Mac's screen")

        start()
        app.buttons["Ask Housesitter"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Close"].firstMatch.waitForExistence(timeout: 40), "the chat didn't open")
        save("The chat")

        start()
        tapAboveTheBox(see("Housesitter is working on"), in: app)
        _ = see("Setting up the kitchen iMac")
        save("Its own work")

        start()
        tapAboveTheBox(see("What you asked for"), in: app)
        _ = see("Needs you")
        save("What you asked for")
        app.buttons["Request details for leave"].firstMatch.tap()
        _ = see("The exact action and the location")
        save("Request details: the action is not recorded here")
        app.navigationBars.buttons.firstMatch.tap()
        let garden = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Prepare a garden open day'")).firstMatch
        for _ in 0..<8 where !(garden.exists && garden.isHittable) { app.swipeUp() }
        XCTAssertTrue(garden.exists && garden.isHittable)
        garden.tap()
        let review = see("Waiting: a review of the invitation wording")
        XCTAssertTrue(review.label.contains("Waiting began"), review.label)
        _ = see("No one is listed for this")
        _ = see("Waiting: a person to confirm the date. When waiting began wasn’t recorded")
        _ = see("Wait ended: the print layout review finished")
        save("Recorded waits: reasons, starts and a completed dependency")

        // The moments before an answer and without one, which everybody meets and whoever builds it seldom does (ouro-ui-apple#744).
        start()
        sleep(2)
        app.terminate()
        sample("hold")
        start(fresh: false, waiting: true)
        save("Not answered yet: The house")
        tapAboveTheBox(see("Studio"), in: app)
        _ = see("Connecting… Last known")
        save("Not answered yet: A Mac")
        start(fresh: false, until: "reach your Macs")
        save("No answer: The house")
        tapAboveTheBox(see("Studio"), in: app)
        _ = see("reach it right now")
        save("No answer: A Mac")
        start(kvm: nil, waiting: true, until: "Looking for your Macs")
        save("Not answered yet: Somebody new")
        start(kvm: nil, until: "No Mac has answered yet")
        save("No answer: Somebody new")
        sample("go")

        // A Mac somebody shares with you, which you may look in on and nothing more.
        start(kvm: 4187, until: "Ada’s Mac mini")
        see("Ada’s Mac mini").tap()
        _ = see("You can check on this Mac here")
        save("Not allowed: Somebody else’s Mac")

        // The same wait in a house that was well, whose gable has no trouble to say.
        app.terminate()
        sample("hold")
        start(fresh: false, kvm: 4187, waiting: true, until: "Connecting…")
        save("Not answered yet: A house that was well")
        sample("go")

        // Somebody new: a phone without Tailscale on, then the house with its hint still showing.
        app.launchArguments = ["-fresh", "YES", "-hour", "13", "-tailnet", "()"]
        app.launch()
        _ = see("Tailscale isn’t on this phone")
        save("First run 1: Tailscale is off")
        start(looked: "NO")
        save("First run 2: The house")

        // What people open Housesitter to do, a page at a time, so the review can count the taps. Last, because the review
        // then goes back to the house from where this ends and looks at it again.
        start()
        save("Main job 1: The house")
        tapAboveTheBox(see("Studio"), in: app)
        XCTAssertTrue(control.waitForExistence(timeout: 40), "the Mac didn't open")
        save("Main job 2: A Mac")
        control.tap()
        _ = see("Trackpad")
        save("Main job 3: Controlling it")
        // This screen has no Back or Close, so the review could not leave it by itself.
        app.buttons["Stop controlling"].firstMatch.tap()
    }

    /// Asks the made-up Macs to hold their answers, or to give them (scripts/page-sample.py).
    private func sample(_ what: String) {
        let asked = expectation(description: "the sample was asked to \(what)")
        URLSession.shared.dataTask(with: URL(string: "http://127.0.0.1:4173/sample/macs/\(what)")!) { _, _, _ in asked.fulfill() }.resume()
        wait(for: [asked], timeout: 20)
    }

    /// `waiting` keeps the app waiting for an answer for as long as it takes to save the page, however slow the simulator is.
    private func start(looked: String = "YES", fresh: Bool = true, kvm: Int? = 4173, waiting: Bool = false, until: String = "Studio") {
        app.launchArguments = (fresh ? ["-fresh", "YES"] : []) + (waiting ? ["-patience", "600"] : []) + (kvm.map { ["-kvms", "(\"http://127.0.0.1:\($0)\")"] } ?? [])
            + ["-looked", looked, "-hour", "13", "-tailnet", "(\"http://127.0.0.1:9\")"]
        app.launch()
        _ = see(until)
    }

    private func see(_ label: String) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: 40), "no \(label)")
        return found
    }
}
