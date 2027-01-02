import OuroFeel
import OuroFeelCore
import OuroHXTesting
import XCTest

/// Ouro Feel on every main screen, against the page's made-up Macs, on an iPhone Duo shut, open and half open.
@MainActor final class FeelTests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()
    private var starts = 0

    override func setUp() async throws {
        continueAfterFailure = true
        // Another test can leave the phone on its side.
        XCUIDevice.shared.orientation = .portrait
    }

    // Every screen, by day and after dark whatever time it is: the house changes colour with the hour. Each of these, and each
    // fold below, is its own test, so that CI can share them between Macs (app.yml).
    func testTheHouseShutByDay() throws { try walkTheHouse("shut, by day", hour: "13") }
    func testTheHouseShutAfterDark() throws { try walkTheHouse("shut, after dark", hour: "22") }
    func testWhatYouAskedForShutByDay() throws { try walkWhatYouAskedFor("shut, by day", hour: "13") }
    func testWhatYouAskedForShutAfterDark() throws { try walkWhatYouAskedFor("shut, after dark", hour: "22") }
    func testAMacAndAChatShutByDay() async throws { try await walkAMacAndAChat("shut, by day", hour: "13") }
    func testAMacAndAChatShutAfterDark() async throws { try await walkAMacAndAChat("shut, after dark", hour: "22") }

    /// Straight after launch: the first, and the next, which remembers its Macs.
    func testNothingOpensUnasked() {
        for (when, kept) in [("the first launch", ["-fresh", "YES"]), ("the next launch", ["-looked", "YES"])] {
            app.launchArguments = kept + ["-hour", "13", "-kvms", "(\"\(sample)\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
            starts += 1
            app.launch()
            XCTContext.runActivity(named: when) { _ in
                let feel = OuroFeel(app)
                feel.expect(feel.nothingOpensUnasked())
                _ = see("Studio")
            }
        }
    }

    // No feel.keepsMoving: nothing of Housesitter's own travels when tapped; it fades, and iOS does the zooms and pushes.

    /// The house's clock as you come and go: when the app opens, back from a Mac, and with Housesitter's work open and
    /// closed again. By day it was white, too faint to read, until you had been to another page (2026-12-24).
    func testTheClockOnTheHouseByDay() { theClockOnTheHouse("by day", hour: "13") }
    func testTheClockOnTheHouseAfterDark() { theClockOnTheHouse("after dark", hour: "22") }

    private func theClockOnTheHouse(_ light: String, hour: String) {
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
        tapAboveTheBox(see("Studio"), in: app)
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

    // Every screen with the Duo open and half open. Shut is the tests above, which CI runs on a shut Duo of its own.
    func testTheHouseOpenByDay() throws { try houseInAFold(.open, "open, by day", hour: "13") }
    func testTheHouseOpenAfterDark() throws { try houseInAFold(.open, "open, after dark", hour: "22") }
    func testTheHouseHalfOpenByDay() throws { try houseInAFold(.partiallyOpen, "half open, by day", hour: "13") }
    func testTheHouseHalfOpenAfterDark() throws { try houseInAFold(.partiallyOpen, "half open, after dark", hour: "22") }
    func testAMacOpenByDay() throws { try macInAFold(.open, "open, by day", hour: "13") }
    func testAMacOpenAfterDark() throws { try macInAFold(.open, "open, after dark", hour: "22") }
    func testAMacHalfOpenByDay() throws { try macInAFold(.partiallyOpen, "half open, by day", hour: "13") }
    func testAMacHalfOpenAfterDark() throws { try macInAFold(.partiallyOpen, "half open, after dark", hour: "22") }
    func testAChatOpenByDay() async throws { try await chatInAFold(.open, "open, by day", hour: "13", typeInTheChat) }
    func testAChatScrolledUpOpenByDay() async throws { try await chatInAFold(.open, "open, by day", hour: "13", scrollUpTheChat) }
    func testAChatOpenAfterDark() async throws { try await chatInAFold(.open, "open, after dark", hour: "22", typeInTheChat) }
    func testAChatScrolledUpOpenAfterDark() async throws { try await chatInAFold(.open, "open, after dark", hour: "22", scrollUpTheChat) }
    func testAChatHalfOpenByDay() async throws { try await chatInAFold(.partiallyOpen, "half open, by day", hour: "13", typeInTheChat) }
    func testAChatScrolledUpHalfOpenByDay() async throws { try await chatInAFold(.partiallyOpen, "half open, by day", hour: "13", scrollUpTheChat) }
    func testAChatHalfOpenAfterDark() async throws { try await chatInAFold(.partiallyOpen, "half open, after dark", hour: "22", typeInTheChat) }
    func testAChatScrolledUpHalfOpenAfterDark() async throws { try await chatInAFold(.partiallyOpen, "half open, after dark", hour: "22", scrollUpTheChat) }

    /// What is on the house, its clock first, on the house it then looks at.
    private func houseInAFold(_ posture: OuroDuoHinge.Posture, _ held: String, hour: String) throws {
        let hinge = try fold(posture), shot = pictures(hinge, held)
        try walkTheHouse(held, hour: hour, clock: {
            sleep(2)
            try shot("the clock")
            let feel = OuroFeel(self.app)
            XCTContext.runActivity(named: "the clock on the house, \(held)") { _ in feel.expect(feel.clockStaysReadable(swipes: 1)) }
        }, shot: shot)
        try walkWhatYouAskedFor(held, hour: hour, shot: shot)
    }

    private func macInAFold(_ posture: OuroDuoHinge.Posture, _ held: String, hour: String) throws {
        let hinge = try fold(posture)
        try walkAMac(held, hour: hour, shot: pictures(hinge, held))
    }

    private func chatInAFold(_ posture: OuroDuoHinge.Posture, _ held: String, hour: String,
                             _ walk: @MainActor (String, (String) throws -> Void) throws -> Void) async throws {
        let hinge = try fold(posture)
        try await openTheChat(hour)
        try walk(held, pictures(hinge, held))
    }

    private func pictures(_ hinge: OuroDuoHinge, _ held: String) -> (String) throws -> Void {
        { try hinge.shot("feel \(held.replacingOccurrences(of: ",", with: "")) \($0)") }
    }

    /// The Duo turned upright while shut, then put in this posture.
    private func fold(_ posture: OuroDuoHinge.Posture) throws -> OuroDuoHinge {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
        let hinge = try OuroDuoHinge()
        // Another test can leave the Duo on its side, and only its own button turns it back.
        try hinge.set(.closed)
        start("13")
        for _ in 0..<3 where app.frame.width > app.frame.height { try hinge.rotateRight() }
        XCTAssertGreaterThan(app.frame.height, app.frame.width, "the shut Duo is upright")
        try hinge.set(posture)
        return hinge
    }

    /// A long conversation used as a person does on the shut phone: open it, type, send, leave and come back. Its last
    /// message always shows, it never opens blank or away from its end, and the keyboard can always be put away.
    func testUsesALongChat() async throws {
        let box = try await openALongChat()
        func check(_ when: String, _ sees: () -> Void) {
            let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            picture.name = "the chat \(when)"
            picture.lifetime = .keepAlways
            add(picture)
            XCTContext.runActivity(named: "the chat \(when)") { _ in sees() }
        }
        func putTheKeyboardAway(_ when: String) {
            let away = app.buttons["Hide keyboard"].firstMatch
            XCTAssertTrue(away.waitForExistence(timeout: 10), "the keyboard has its button, \(when)")
            away.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "its button puts the keyboard away, \(when)")
        }
        func bringTheKeyboardUp() {
            box.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
            sleep(3)
        }
        /// Soon after it shows, so a chat that opens blank and fills in later fails, and again once it has settled.
        func comesBack(_ when: String) {
            XCTAssertTrue(box.waitForExistence(timeout: 20))
            XCTAssertTrue(app.newAnswer.waitForExistence(timeout: 3), "the chat isn't blank \(when)")
            sleep(1)
            check("\(when), at once") { app.seesNewAnswer(over: box) }
            sleep(3)
            check("\(when), settled") { app.seesNewAnswer(over: box) }
        }
        sleep(3)
        check("when it opens") { app.seesLastAnswer(over: box) }
        bringTheKeyboardUp()
        check("with the keyboard up") { app.seesLastAnswer(over: box) }
        putTheKeyboardAway("before sending")
        sleep(2)
        check("with the keyboard put away") { app.seesLastAnswer(over: box) }
        bringTheKeyboardUp()
        box.typeText("tell me in full what you did")
        sleep(1)
        check("with words typed") { app.seesLastAnswer(over: box) }
        // Taken 3 s late, as on a slow network: a message list once stopped watching its end by then (ouro-ui-apple#529).
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/late")!)
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.newAnswer.waitForExistence(timeout: 30), "the answer comes")
        let (late, _) = try await URLSession.shared.data(from: URL(string: sample + "/sample/took-late")!)
        XCTAssertEqual(try JSONDecoder().decode([String: Int].self, from: late), ["late": 1], "the message was taken late")
        check("once it answers") { app.seesNewAnswer(over: box) }
        XCUIDevice.shared.press(.home)
        sleep(8)
        app.activate()
        comesBack("back from the home screen")
        if !app.keyboards.firstMatch.exists { bringTheKeyboardUp() }
        putTheKeyboardAway("after sending")
        sleep(2)
        check("with the keyboard put away after sending") { app.seesNewAnswer(over: box) }
        app.buttons["Close"].firstMatch.tap()
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.wait(for: \.isHittable, toEqual: true, timeout: 20), "the chat closes")
        ask.tap()
        comesBack("opened again")
    }

    /// A tapped notification opens the conversation and leaves the app there: with the app in front, behind the home screen,
    /// and not running. On iOS 27 a tap could close it (#1790).
    func testTappingANotification() async throws {
        let phone = try XCTUnwrap(ProcessInfo.processInfo.environment["SIMULATOR_UDID"], "the sample sends to a simulator")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let box = try await openALongChat()
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'say what it stopped on'")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20), "the answer is shown before the notification offer")
        app.seesLastAnswer(over: box)
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.waitForExistence(timeout: 20))
        // iOS keeps the answer when CI tries this again on the same phone, and then there is no offer.
        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        if offer.waitForExistence(timeout: 10) {
            tapAboveTheBox(offer, in: app)
            let allow = springboard.alerts.buttons["Allow"].firstMatch
            XCTAssertTrue(allow.waitForExistence(timeout: 20), "iOS asks")
            allow.tap()
            XCTAssertTrue(offer.waitForNonExistence(timeout: 20), "notifications are on")
        }

        let chat = app.descendants(matching: .any)["Conversation with Housesitter"].firstMatch
        for (held, leave) in [("in front", {}), ("behind the home screen", { XCUIDevice.shared.press(.home) }), ("not running", { self.app.terminate() })] as [(String, () -> Void)] {
            leave()
            sleep(3)
            let words = "Answered while the app was \(held)"
            let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
            // A busy simulator can put a banner away before it is seen, so one that never showed is sent again.
            for _ in 0..<3 where !banner.exists {
                let (said, _) = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/push/\(phone)/\(held.replacingOccurrences(of: " ", with: "-"))")!)
                XCTAssertTrue(String(decoding: said, as: UTF8.self).contains("true"), "the simulator took it: \(String(decoding: said, as: UTF8.self))")
                if banner.waitForExistence(timeout: 15) { break }
            }
            guard banner.exists else { XCTFail("no banner with the app \(held)"); continue }
            banner.tap()
            XCTAssertTrue(chat.waitForExistence(timeout: 30), "a tap opens the conversation with the app \(held)")
            sleep(5)
            XCTAssertEqual(app.state, .runningForeground, "the app stays open after a tap with the app \(held)")
            let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            picture.name = "after a tap with the app \(held)"
            picture.lifetime = .keepAlways
            add(picture)
            guard app.state == .runningForeground else { start("13"); continue }
            app.buttons["Close"].firstMatch.tap()
            XCTAssertTrue(chat.waitForNonExistence(timeout: 10), "the conversation closes")
        }
    }

    /// Open and turned upright, the chat has the whole width.
    func testTheChatKeepsItsLastMessageOpenUpright() async throws {
        try await typeInALongChat("open, upright", on: openDuo(upright: true))
    }

    func testTheChatKeepsItsLastMessageBesideAMac() async throws {
        try await typeInALongChat("beside a Mac", on: openDuo(upright: false))
    }

    /// The Duo opened, on its side with the house beside a Mac or turned upright.
    private func openDuo(upright: Bool) throws -> OuroDuoHinge {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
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

    /// The sample's long conversation, open from the house. Gives back its message box.
    private func openALongChat() async throws -> XCUIElement {
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/chat/long")!)
        start("13")
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.wait(for: \.isHittable, toEqual: true, timeout: 60), "just after the hinge moves, a tap can miss")
        tapTheMiddle(of: ask, in: app)
        let kinds = [XCUIElement.ElementType.textView, .textField].map(\.rawValue)
        let box = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", kinds)).firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 20))
        return box
    }

    private func typeInALongChat(_ held: String, on hinge: OuroDuoHinge) async throws {
        let box = try await openALongChat()
        func showsTheLast(_ when: String) throws {
            sleep(3)
            try hinge.shot("last message \(held) \(when)")
            XCTContext.runActivity(named: "\(held), \(when)") { _ in app.seesLastAnswer(over: box) }
        }
        try showsTheLast("before typing")
        box.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        try showsTheLast("with the keyboard up")
    }

    private func see(_ label: String) -> XCUIElement {
        let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        let began = Date()
        if !found.waitForExistence(timeout: 40) { XCTFail(why(label, isMissing: found, after: Date().timeIntervalSince(began))) }
        return found
    }

    /// Which start it was on, and whether the sample or the app was the one that didn't answer (#1635). A 40 s wait that took
    /// over 50 is the Mac's: single looks at the screen ran for many seconds. CI reads those words and tries again by itself
    /// (Ouro UI's `scripts/ci-ui-infra.sh`).
    private func why(_ label: String, isMissing found: XCUIElement, after waited: TimeInterval) -> String {
        let asked = Date()
        let sample = (try? String(contentsOf: URL(string: sample + "/sample/asked")!, encoding: .utf8)) ?? "nothing"
        let took = Date().timeIntervalSince(asked)
        let later = found.waitForExistence(timeout: 30) ? "it came \(Int(Date().timeIntervalSince(asked))) s later" : "nor 30 s later"
        let stalled = waited > 50 ? "The Mac stalled: a 40 s wait took \(Int(waited)) s. " : ""
        return "\(stalled)no \(label) after \(Int(waited)) s, on start \(starts) of this test, \(later); the app's state is \(app.state.rawValue); the sample said \(sample) in \(Int(took)) s"
    }

    private func start(_ hour: String) {
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour, "-kvms", "(\"\(sample)\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
        starts += 1
        app.launch()
        _ = see("Studio")
    }

    /// Drags a sheet up under what isn't on the screen yet; on the house, use `tapAboveTheBox`. The drag is aimed at the window, because on an open Duo
    /// `app.swipeUp()` moved nothing: XCTest then scrolled the row up itself, and its tap could miss (ouro-ui-apple#486).
    private func scroll(to element: XCUIElement) {
        let window = app.windows.firstMatch
        for _ in 0..<6 where !element.isHittable {
            let frame = window.frame, height = frame.height, side = frame.minX
            let finger = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: element.frame.midX - side, dy: height * 0.7))
            finger.press(forDuration: 0.05, thenDragTo: finger.withOffset(CGVector(dx: 0, dy: -height * 0.35)), withVelocity: .slow, thenHoldForDuration: 0.2)
        }
    }

    private func openItsWork() {
        tapAboveTheBox(see("Housesitter is working on"), in: app)
        _ = see("Setting up the kitchen iMac")
    }

    /// Each part starts the app afresh, so a screen that fails doesn't hide the next.
    private func walkAMacAndAChat(_ posture: String, hour: String) async throws {
        try walkAMac(posture, hour: hour)
        try await openTheChat(hour)
        try typeInTheChat(posture) { _ in }
        try scrollUpTheChat(posture) { _ in }
    }

    private func look(_ screen: String, _ posture: String, _ shot: (String) throws -> Void) throws {
        sleep(2)
        try shot(screen)
        let feel = OuroFeel(app)
        XCTContext.runActivity(named: "\(screen), \(posture)") { _ in feel.look().forEach { feel.expect($0) } }
    }

    private func walkTheHouse(_ posture: String, hour: String, clock: () throws -> Void = {}, shot: (String) throws -> Void = { _ in }) throws {
        start(hour)
        try clock()
        try look("the house", posture, shot)
        openItsWork()
        try look("its own work", posture, shot)
    }

    private func walkWhatYouAskedFor(_ posture: String, hour: String, shot: (String) throws -> Void = { _ in }) throws {
        start(hour)
        tapAboveTheBox(see("What you asked for"), in: app)
        _ = see("Needs you")
        try look("what you asked for", posture, shot)
        let garden = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Prepare a garden open day'")).firstMatch
        scroll(to: garden)
        XCTAssertTrue(garden.isHittable)
        garden.tap()
        _ = see("Waiting: a review of the invitation")
        _ = see("No one is listed for this")
        try look("a part's recorded wait", posture, shot)
    }

    private func walkAMac(_ posture: String, hour: String, shot: (String) throws -> Void = { _ in }) throws {
        start(hour)
        tapAboveTheBox(see("Studio"), in: app)
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        try look("a Mac", posture, shot)
        control.tap()
        _ = see("The screen of Studio")
        app.buttons["Keyboard"].firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        try look("controlling a Mac, typing", posture, shot)
    }

    private let chat = "Conversation with Housesitter"

    private func openTheChat(_ hour: String) async throws {
        _ = try await URLSession.shared.data(from: URL(string: sample + "/sample/chat/long")!)
        start(hour)
        let feel = OuroFeel(app)
        feel.expect(feel.listStaysFilled(chat, for: 5) { [self] in tapTheMiddle(of: app.buttons["Ask Housesitter"].firstMatch, in: app) })
    }

    private func tapTheMessageBox() {
        app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch.tap()
    }

    /// The chat as it opens, and with the keyboard up.
    private func typeInTheChat(_ posture: String, shot: (String) throws -> Void) throws {
        let feel = OuroFeel(app)
        try look("the chat", posture, shot)
        feel.expect(feel.listReachesTheSides(chat))
        tapTheMessageBox()
        feel.expect(feel.listStaysFilled(chat))
        try look("the chat, typing", posture, shot)
        feel.expect(feel.keyboardHasAWayDown(in: chat))
    }

    /// Earlier messages with the keyboard up, and back to the latest.
    private func scrollUpTheChat(_ posture: String, shot: (String) throws -> Void) throws {
        let feel = OuroFeel(app)
        tapTheMessageBox()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        feel.expect(feel.clockStaysReadable(scrolling: chat))
        try look("the chat, scrolled up", posture, shot)
        let jump = app.buttons["Jump to latest"].firstMatch
        if jump.exists { feel.expect(feel.listStaysFilled(chat) { jump.tap() }) }
    }
}
