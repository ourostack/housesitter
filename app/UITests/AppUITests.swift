import OuroHXTesting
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
        for name in ["Control Studio", "Full screen", "Restart Studio", "Back"] {
            XCTAssertFalse(app.buttons[name].exists, "VoiceOver finds \(name) behind the Mac you control")
        }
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

    /// How often anything has reached for a made-up Mac's keyboard and mouse.
    private func timesTouched() async throws -> Int {
        let (data, _) = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/hands")!)
        return try XCTUnwrap((JSONSerialization.jsonObject(with: data) as? [String: Int])?["took"])
    }

    func testWatchesOnTheWholePhoneAndTouchesNothing() async throws {
        defer { XCUIDevice.shared.orientation = .portrait }
        launch()
        see("Studio").tap()
        let open = app.buttons["Full screen"].firstMatch, close = app.buttons["Close full screen"].firstMatch, control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 20))
        let before = try await timesTouched()
        sleep(3)
        picture("watching")
        open.tap()
        let screen = see("The screen of Studio")
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertTrue(app.alerts.images.matching(NSPredicate(format: "label BEGINSWITH %@", "The screen of Studio")).firstMatch.exists, "VoiceOver stays with it: the app says it covers everything else")
        XCTAssertFalse(control.exists || app.buttons["Back"].exists, "and finds nothing of the page behind")
        picture("full screen")
        XCTAssertEqual(screen.frame.width, app.frame.width, accuracy: 1)
        sleep(6)
        XCTAssertFalse(close.exists, "nothing lies on the Mac's screen")
        let all = screen.screenshot().pngRepresentation
        screen.doubleTap()
        sleep(2)
        picture("full screen closer")
        XCTAssertNotEqual(screen.screenshot().pngRepresentation, all, "two taps bring it closer")
        screen.swipeLeft()
        sleep(1)
        picture("full screen elsewhere")
        screen.pinch(withScale: 0.3, velocity: -2)
        screen.press(forDuration: 1)
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(4)
        picture("full screen sideways")
        XCTAssertGreaterThan(screen.frame.width, screen.frame.height)
        XCTAssertGreaterThanOrEqual(screen.frame.height, app.frame.height - 1)
        screen.tap()
        await fulfillment(of: [expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: close)], timeout: 5)
        close.tap()
        XCTAssertTrue(app.navigationBars.buttons.firstMatch.waitForExistence(timeout: 10), "turned sideways, the way back is the page's own")
        sleep(1)
        picture("sideways, not opened")
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        let after = try await timesTouched()
        XCTAssertEqual(after, before, "no touch reached the Mac")
        control.tap()
        _ = see("Trackpad")
        sleep(2)
        let controlled = try await timesTouched()
        XCTAssertGreaterThan(controlled, before, "and one would have been counted")
        app.buttons["Stop controlling"].firstMatch.tap()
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

    private var words: XCUIElement {
        // Not by its name: iOS 26 drops it until the app's Ouro has the fix (e204b1a in ouro-ui-apple).
        app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
    }

    /// A long conversation, used with the keyboard up on whatever phone this is: a shut iPhone Duo has the least room.
    func testUsesALongConversationWithTheKeyboardUp() throws { try useALongConversation(hour: "12") }

    func testProbeSend() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let wait = Int(env["WAIT"] ?? "2")!
        let ends = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'That is all of it'"))
        let chip = app.buttons["Don’t ask about Studio"].firstMatch
        for n in 1...Int(env["SENDS"] ?? "30")! {
            _ = try Data(contentsOf: URL(string: sample + "/sample/chat/long")!)
            let taken = env["TAKEN"]?.split(separator: ",").map(String.init) ?? []
            launch(["-looked", "YES", "-hour", n % 2 == 0 ? "23" : "12"] + (taken.isEmpty ? [] : ["-taken", taken[(n - 1) % taken.count]]))
            see("Studio").tap()
            see("Ask about it").tap()
            XCTAssertTrue(words.waitForExistence(timeout: 20))
            sleep(2)
            words.tap()
            words.typeText("tell me in full what you did")
            let before = ends.count
            app.buttons["Send"].firstMatch.tap()
            let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
            if no.waitForExistence(timeout: 1) { no.tap() }
            var sent = "-"
            if wait > 5 {
                sleep(5)
                let mine = app.staticTexts["tell me in full what you did"].firstMatch
                sent = mine.exists && mine.frame.minY >= app.navigationBars.firstMatch.frame.maxY && mine.frame.maxY <= chip.frame.minY && !app.buttons["Jump to latest"].exists ? "whole" : "cut"
                picture(String(format: "send %02d waiting", n))
            }
            // Measured only once the new answer is there: before that, the last one is an older answer.
            let by = Date.now.addingTimeInterval(TimeInterval(wait + 30))
            while ends.count <= before, .now < by { usleep(300_000) }
            let came = ends.count > before
            sleep(3)
            let end = ends.allElementsBoundByIndex.last?.frame.maxY ?? -1
            let good = came && end > app.navigationBars.firstMatch.frame.maxY && end <= chip.frame.minY && !app.buttons["Jump to latest"].exists
            let takes = taken.isEmpty ? (env["TAKES"] ?? "0").split(separator: ",").map(String.init) : taken
            // Two faults: it stops short with your own message in view, or it goes back above where it was and your message is out of view.
            let mine = app.staticTexts["tell me in full what you did"].firstMatch, at = mine.exists ? mine.frame.minY : -1
            print("PROBE \(n) \(good ? "GOOD" : came ? (at >= chip.frame.minY ? "BACK" : "SHORT") : "NOANSWER") taken=\(takes[(n - 1) % takes.count]) sent=\(sent) jump=\(app.buttons["Jump to latest"].exists) end=\(end) mine=\(at) chip=\(chip.frame.minY)")
            picture(String(format: "send %02d answered", n))
            app.seesNewAnswer(over: chip) // the check in #1558: it must fail where the line above says SHORT
        }
    }

    /// Scrolls up as the chat moves to its end after a send: it stays there when the answer comes.
    func testProbeScrollUp() throws {
        continueAfterFailure = true
        for n in 1...Int(ProcessInfo.processInfo.environment["SCROLLS"] ?? "10")! {
            _ = try Data(contentsOf: URL(string: sample + "/sample/chat/long")!)
            launch(["-looked", "YES", "-hour", n % 2 == 0 ? "23" : "12"])
            see("Studio").tap()
            see("Ask about it").tap()
            XCTAssertTrue(words.waitForExistence(timeout: 20))
            sleep(2)
            words.tap()
            words.typeText("tell me in full what you did")
            let ends = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'That is all of it'")), before = ends.count
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.2)), to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.45))
            app.buttons["Send"].firstMatch.tap()
            from.press(forDuration: 0.01, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
            let early = ends.count == before
            sleep(2)
            let mark = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'gets there or what comes of it'")).firstMatch
            let was = mark.frame.minY, left = app.buttons["Jump to latest"].exists, still = ends.count == before // scrolling hides the keyboard, so a short drag may never leave the end
            picture(String(format: "scroll %02d up", n))
            let by = Date.now.addingTimeInterval(40)
            while ends.count <= before, .now < by { usleep(300_000) }
            let came = ends.count > before
            sleep(3)
            let now = mark.frame.minY, jump = app.buttons["Jump to latest"].exists
            picture(String(format: "scroll %02d answered", n))
            print("SCROLL \(n) \(came && early && left && still ? abs(now - was) < 2 && jump ? "STAYED" : "MOVED" : "UNCLEAR") was=\(was) now=\(now) left=\(left) jump=\(jump)")
        }
    }

    func testUsesALongConversationAfterDark() throws { try useALongConversation(hour: "23") }

    private func useALongConversation(hour: String) throws {
        _ = try Data(contentsOf: URL(string: sample + "/sample/chat/long")!)
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!) }
        launch(["-looked", "YES", "-hour", hour])
        see("Ask Housesitter").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        sleep(3)
        picture("chat 1 opened")
        words.tap()
        let away = app.buttons["Hide keyboard"].firstMatch
        XCTAssertTrue(away.waitForExistence(timeout: 10))
        sleep(2)
        picture("chat 1b first tap")
        app.seesLastAnswer(over: words)
        away.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "its button puts the keyboard away")
        words.tap()
        sleep(3)
        picture("chat 2 keyboard up")
        words.typeText("ok thanks. two lines of words to see how the box grows while I type this")
        sleep(1)
        picture("chat 3 typed")
        app.swipeDown()
        sleep(2)
        picture("chat 4 pulled down")
        app.buttons["Close"].firstMatch.tap()
        see("Studio").tap()
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        sleep(2)
        words.tap()
        words.typeText("tell me in full what you did")
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 3) { no.tap() }
        sleep(3) // the sample answers after two seconds
        picture("chat 5 sent, keyboard up")
        app.seesNewAnswer(over: app.buttons["Don’t ask about Studio"].firstMatch)
        XCTAssertTrue(app.staticTexts["Housesitter"].firstMatch.isHittable, "the title stays")
        XCUIDevice.shared.press(.home)
        sleep(8)
        app.activate()
        sleep(1)
        picture("chat 6 back")
        sleep(3)
        picture("chat 7 back, a moment later")
        app.seesNewAnswer(over: app.buttons["Don’t ask about Studio"].firstMatch)
        app.buttons["Close"].firstMatch.tap()
        see("Ask about it").tap()
        picture("chat 8 opening again")
        sleep(3)
        picture("chat 9 open again")
        for mark in ["**", "###", "```", "]("] {
            XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND NOT label CONTAINS 'to me'", mark)).count, 0, "its Markdown shows as \(mark)")
        }
        let typed = app.staticTexts["and **exactly** what you did to me"]
        for _ in 0..<12 where !(typed.exists && typed.isHittable) { app.swipeDown() }
        XCTAssertTrue(typed.isHittable, "your own words stay as you typed them")
        picture("chat a your own words")
        // To the top and no further, or the swipe closes the chat. Then down to the table.
        let first = app.staticTexts["how's everything today?"]
        for _ in 0..<8 where !(first.exists && first.isHittable) { app.swipeDown(velocity: .slow) }
        let row = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '412 GB'")).firstMatch
        for _ in 0..<6 where !(row.exists && row.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(row.exists && row.isHittable, "a table shows its cells")
        sleep(1)
        picture("chat b a table")
    }

    /// You can say something more, or stop it, while it works, and see that it has read it.
    func testHearsYouWhileItWorks() {
        launch()
        see("Ask Housesitter").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        words.tap()
        words.typeText("Look at them one by one")
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 6) { no.tap() }
        _ = see("Has your message and is working on it")
        words.tap()
        words.typeText("Stop")
        let send = app.buttons["Send"].firstMatch
        XCTAssertTrue(send.isEnabled, "it is still working, and you can send")
        send.tap()
        _ = see("Not read yet", 10)
        picture("not read yet")
        _ = see("Stopped. I had looked at", 20)
        XCTAssertTrue(see("Read", 5).exists)
        picture("stopped")
    }

    /// Its own work is on the house, and opens to what is on hold and what it did before, each with why.
    func testShowsWhatHousesitterIsWorkingOn() {
        launch(adding: true, ["-looked", "YES"])
        let note = see("Housesitter is working on")
        XCTAssertTrue(note.label.contains("Making room") && note.label.contains("on hold"))
        for _ in 0..<4 where !note.isHittable { app.swipeUp() }
        sleep(1)
        picture("the note on the house")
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

    /// Which Mac you ask about goes with the message and stays out of your words. iOS asks about notifications once you wait for an answer.
    func testHousesitterAnswers() async throws {
        launch()
        see("Studio").tap()
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        let about = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "About Studio")), off = app.buttons["Don’t ask about Studio"].firstMatch
        XCTAssertTrue(about.firstMatch.waitForExistence(timeout: 10), "you see which Mac")
        XCTAssertFalse((words.value as? String ?? "").contains("Studio"), "and your words are only yours")
        words.tap()
        words.typeText("How is it?")
        picture("asking about one")
        let were = about.count // a second try finds the first one's message
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 10) { // once in a simulator's life
            picture("may it tell you")
            no.tap() // so a simulator never signs up for real notifications
        }
        _ = see("Studio froze at 9:16")
        XCTAssertTrue(app.staticTexts["How is it?"].firstMatch.exists, "what you sent is only your words")
        XCTAssertEqual(about.count, were + 1, "beside the message, and still in the box")
        picture("answered")
        off.tap()
        XCTAssertFalse(off.exists, "it can be taken off")
        app.buttons["Close"].firstMatch.tap()

        // About a Mac Housesitter can't reach, it says whether that was really passed on.
        app.navigationBars.buttons.firstMatch.tap()
        // It is further down the house, and a swipe while the Mac you left is still closing can be lost.
        let mini = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Mac mini")).firstMatch
        for _ in 0..<4 where !(mini.exists && mini.isHittable) { app.swipeUp() }
        mini.tap()
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        words.tap()
        words.typeText("Tidy it up")
        app.buttons["Send"].firstMatch.tap()
        _ = see("Left with Ada's agent for Build agent. This app can't see whether it arrived")
        picture("passed on")
        app.buttons["Close"].firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        app.swipeDown()
        see("Studio").tap()

        // Opened again while the KVM is too busy to answer: the conversation is there, and it says what is wrong.
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/busy")!)
        see("Ask about it").tap()
        XCTAssertTrue(see("Studio froze at 9:16", 3).exists)
        _ = see("Housesitter is slow to answer right now", 12)
        picture("slow")
        app.buttons["Close"].firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Open Settings"].firstMatch.waitForExistence(timeout: 20), "a no can be changed in Settings")
        XCTAssertFalse(app.buttons["Get told when a Mac needs you"].exists)
        app.swipeUp()
        picture("said no")
    }
}

extension XCUIApplication {
    /// The sample's long chat with nothing scrolled: its whole last answer shows between the title and the message box.
    func seesLastAnswer(over box: XCUIElement, line: UInt = #line) {
        let last = staticTexts.matching(NSPredicate(format: "label CONTAINS 'gets there or what comes of it'")).firstMatch
        guard last.exists else { return XCTFail("the last answer isn't there", line: line) }
        let title = navigationBars.firstMatch.frame.maxY
        XCTAssertTrue(last.frame.minY >= title && last.frame.maxY <= box.frame.minY, "the last answer (\(last.frame)) shows whole between the title (\(title)) and the message box (\(box.frame))", line: line)
        XCTAssertFalse(buttons["Jump to latest"].exists, "you are still at the latest message", line: line)
    }

    /// After a send, the long answer that came: it can be taller than the room, so its end is what shows above the message box.
    func seesNewAnswer(over box: XCUIElement, line: UInt = #line) {
        let end = staticTexts.matching(NSPredicate(format: "label CONTAINS 'That is all of it'")).firstMatch
        guard end.exists else { return XCTFail("the answer isn't there", line: line) }
        let title = navigationBars.firstMatch.frame.maxY
        XCTAssertTrue(end.frame.maxY > title && end.frame.maxY <= box.frame.minY, "the answer's end (\(end.frame)) shows between the title (\(title)) and the message box (\(box.frame))", line: line)
        XCTAssertFalse(buttons["Jump to latest"].exists, "you are at the latest message", line: line)
    }
}
