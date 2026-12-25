import OuroFeel
import OuroFeelCore
import OuroHXTesting
import XCTest

/// Ouro Feel on every main screen, against the page's made-up Macs: shut on every iPhone, and open and half open on
/// a Duo whose hinge moves.
@MainActor final class FeelTests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()

    override func setUp() async throws {
        continueAfterFailure = true
        // Another test can leave the phone on its side.
        XCUIDevice.shared.orientation = .portrait
    }

    /// By day and after dark, whatever time it is: the house changes colour with the hour.
    private let hours = [("by day", "13"), ("after dark", "22")]

    func testEveryScreen() async throws { for (light, hour) in hours { try await walk("shut, \(light)", hour: hour) } }

    /// The house's clock as you come and go: when the app opens, back from a Mac, and with Housesitter's work open and
    /// closed again. By day it was white, too faint to read, until you had been to another page (2026-12-24).
    func testTheClockOnTheHouse() {
        for (light, hour) in hours {
            let feel = OuroFeel(app)
            func look(_ when: String) {
                sleep(2)
                let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                picture.name = "the clock \(when), \(light)"
                picture.lifetime = .keepAlways
                add(picture)
                XCTContext.runActivity(named: "the clock \(when), \(light)") { _ in feel.expect(feel.clockStaysReadable(swipes: 1)) }
            }
            start(hour)
            look("when it opens")
            see("Studio").tap()
            XCTAssertTrue(app.buttons["Control Studio"].firstMatch.waitForExistence(timeout: 20))
            look("on a Mac")
            // Pulling a Mac's page down, as the look does, already goes back to the house.
            let back = app.buttons.matching(NSPredicate(format: "label IN %@", ["Back", "Home", "Back to Home"])).firstMatch
            if back.exists { back.tap() }
            XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.waitForExistence(timeout: 10))
            _ = see("Studio")
            look("back from a Mac")
            openItsWork()
            look("over its work")
            // The same pull closes its work.
            let close = app.buttons["Close"].firstMatch
            if close.exists { close.tap() }
            XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.waitForExistence(timeout: 10))
            look("with its work closed")
        }
    }

    /// The chat rests at its last message, and still shows it once the keyboard is up. Beside a Mac's page on the open Duo
    /// it didn't: the last answer was gone and "Jump to latest" showed (2026-12-25).
    func testTheChatKeepsItsLastMessage() async throws { try await typeInALongChat("shut") }

    /// Open and turned upright, the chat has the whole width.
    func testTheChatKeepsItsLastMessageOpenUpright() async throws {
        try await typeInALongChat("open, upright", on: openDuo(upright: true))
    }

    func testTheChatKeepsItsLastMessageBesideAMac() async throws {
        try await typeInALongChat("beside a Mac", on: openDuo(upright: false))
    }

    /// The Duo opened, on its side with the house beside a Mac or turned upright.
    private func openDuo(upright: Bool) throws -> OuroDuoHinge {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo job runs it.") }
        let hinge = try OuroDuoHinge()
        try hinge.set(.open)
        start("13")
        // The size can still be the one from before the last turn, so give each turn time to settle.
        func isUpright() -> Bool { sleep(3); let size = app.windows.firstMatch.frame.size; return size.height > size.width }
        for _ in 0..<3 {
            if isUpright() == upright { break }
            try hinge.rotateRight()
        }
        XCTAssertEqual(isUpright(), upright, "the open Duo is held the way this test needs")
        // Beside the house, the Mac has its own button to ask from.
        XCTAssertEqual(app.buttons["Ask about it"].firstMatch.exists, !upright, "the house is beside a Mac only on its side")
        return hinge
    }

    private func typeInALongChat(_ held: String, on hinge: OuroDuoHinge? = nil) async throws {
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/chat/long")!)
        start("13")
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.wait(for: \.isHittable, toEqual: true, timeout: 60), "just after the hinge moves, a tap can miss")
        ask.tap()
        let kinds = [XCUIElement.ElementType.textView, .textField].map(\.rawValue)
        let box = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", kinds)).firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 20))
        func showsTheLast(_ when: String) throws {
            sleep(3)
            try hinge?.shot("last message \(held) \(when)")
            XCTContext.runActivity(named: "\(held), \(when)") { _ in app.seesLastAnswer(over: box) }
        }
        try showsTheLast("before typing")
        box.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        try showsTheLast("with the keyboard up")
    }

    /// Shut is `testEveryScreen`, which CI runs on a shut Duo of its own.
    func testEveryScreenInEveryFold() async throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo job runs it.") }
        let hinge = try OuroDuoHinge()
        // Another test can leave the Duo on its side, and only its own button turns it back.
        try hinge.set(.closed)
        start("13")
        for _ in 0..<3 where app.frame.width > app.frame.height { try hinge.rotateRight() }
        XCTAssertGreaterThan(app.frame.height, app.frame.width, "the shut Duo is upright")
        for (posture, name) in [(OuroDuoHinge.Posture.open, "open"), (.partiallyOpen, "half open")] {
            try hinge.set(posture)
            for (light, hour) in hours {
                start(hour)
                sleep(2)
                try hinge.shot("feel \(name) \(light) the clock")
                let feel = OuroFeel(app)
                XCTContext.runActivity(named: "the clock on the house, \(name), \(light)") { _ in feel.expect(feel.clockStaysReadable(swipes: 1)) }
                try await walk("\(name), \(light)", hour: hour) { try hinge.shot("feel \(name) \(light) \($0)") }
            }
        }
    }

    func testTrees() {
        start("13")
        Thread.sleep(forTimeInterval: 3)
        saveTrees("house", app, in: self)
    }

    private func see(_ label: String) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: 40), "no \(label)")
        return found
    }

    private func start(_ hour: String) {
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour, "-kvms", "(\"\(sample)\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
        app.launch()
        _ = see("Studio")
    }

    private func openItsWork() {
        let note = see("Housesitter is working on")
        for _ in 0..<4 where !note.isHittable { app.swipeUp() }
        note.tap()
        _ = see("Setting up the kitchen iMac")
    }

    /// Each screen from a fresh start, so one that fails doesn't hide the next.
    private func walk(_ posture: String, hour: String, shot: (String) throws -> Void = { _ in }) async throws {
        let feel = OuroFeel(app)
        func look(_ screen: String) throws {
            sleep(2)
            try shot(screen)
            XCTContext.runActivity(named: "\(screen), \(posture)") { _ in feel.look().forEach { feel.expect($0) } }
        }
        start(hour)
        try look("the house")
        openItsWork()
        try look("its own work")

        start(hour)
        see("Studio").tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try look("a Mac")
        control.tap()
        _ = see("The screen of Studio")
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        try look("controlling a Mac, typing")

        // A long chat with the keyboard up.
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/chat/long")!)
        start(hour)
        let list = "Conversation with Housesitter"
        feel.expect(feel.listStaysFilled(list, for: 5) { [app] in app.buttons["Ask Housesitter"].firstMatch.tap() })
        try look("the chat")
        feel.expect(feel.listReachesTheSides(list))
        app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch.tap()
        feel.expect(feel.listStaysFilled(list))
        try look("the chat, typing")
        feel.expect(feel.clockStaysReadable(scrolling: list))
        try look("the chat, scrolled up")
        let jump = app.buttons["Jump to latest"].firstMatch
        if jump.exists { feel.expect(feel.listStaysFilled(list) { jump.tap() }) }
        app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch.tap()
        feel.expect(feel.keyboardHasAWayDown(in: list))
    }
}

/// Throwaway: what accessibility reads on one calm screen, for counting how much it asks of somebody.
@MainActor private func saveTrees(_ name: String, _ app: XCUIApplication, in test: XCTestCase) {
    print("[ouro-feel] probe only: saving trees")
    var last = ""
    for look in 0...8 {
        let now = app.debugDescription
        if now == last { return }
        last = now
        print("<<<TREE \(name)-\(look)\n\(now)\nTREE>>>")
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "tree-\(name)-\(look)"
        shot.lifetime = .keepAlways
        test.add(shot)
        app.swipeUp(velocity: .slow)
        Thread.sleep(forTimeInterval: 1)
    }
}
