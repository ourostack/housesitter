import OuroFeel
import OuroFeelCore
import OuroHXTesting
import XCTest

/// Ouro Feel on every main screen, against the page's made-up Macs: shut on every iPhone, and shut, open and half open on
/// a Duo whose hinge moves.
@MainActor final class FeelTests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = true }

    func testEveryScreen() async throws { try await walk("shut") }

    func testEveryScreenInEveryFold() async throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo job runs it.") }
        let hinge = try OuroDuoHinge()
        for (posture, name) in [(OuroDuoHinge.Posture.closed, "shut"), (.open, "open"), (.partiallyOpen, "half open")] {
            try hinge.set(posture)
            try await walk(name) { try hinge.shot("feel \(name) \($0)") }
        }
    }

    private func see(_ label: String) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(found.waitForExistence(timeout: 40), "no \(label)")
        return found
    }

    /// Each screen from a fresh start, so one that fails doesn't hide the next.
    private func walk(_ posture: String, shot: (String) throws -> Void = { _ in }) async throws {
        let feel = OuroFeel(app)
        func look(_ screen: String) throws {
            sleep(2)
            try shot(screen)
            XCTContext.runActivity(named: "\(screen), \(posture)") { _ in feel.look().forEach { feel.expect($0) } }
        }
        func start() {
            app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-kvms", "(\"\(sample)\")"]
            app.launch()
            _ = see("Studio")
        }
        start()
        try look("the house")
        let note = see("Housesitter is working on")
        for _ in 0..<4 where !note.isHittable { app.swipeUp() }
        note.tap()
        _ = see("Setting up the kitchen iMac")
        try look("its own work")

        start()
        see("Studio").tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try look("a Mac")
        control.tap()
        _ = see("The screen of Studio")
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        try look("controlling a Mac, typing")

        // The chat as Ari used it: long, with the keyboard up (2026-12-24).
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/chat/long")!)
        start()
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
