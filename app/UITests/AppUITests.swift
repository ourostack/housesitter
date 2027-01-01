import OuroFeel
import OuroFeelCore
import Vision
import XCTest

@MainActor extension XCTestCase {
    /// Read overlapping portions of a record, including one taller than the viewport.
    func readWholeRecord(_ entry: XCUIElement, in app: XCUIApplication, above controls: XCUIElement? = nil, named name: String) {
        guard entry.waitForExistence(timeout: 20) else {
            XCTFail("no recorded entry: \(name)")
            return
        }
        guard let scroll = app.scrollViews.allElementsBoundByIndex.first(where: { $0.isHittable }) else {
            XCTFail("no visible scrolling record: \(name)")
            return
        }
        let screen = app.windows.firstMatch
        let bounds = screen.frame
        let viewport = scroll.frame.intersection(bounds)
        let navigation = app.navigationBars.firstMatch
        let top = max(viewport.minY, navigation.exists ? navigation.frame.maxY : viewport.minY)
        let bottom = min(viewport.maxY, controls?.frame.minY ?? viewport.maxY)
        let span = bottom - top
        XCTAssertGreaterThan(span, 100, name)
        func drag(up: Bool, distance: CGFloat) {
            let x = min(viewport.maxX - 12, max(viewport.minX + 12, entry.frame.midX))
            let y = top + span * (up ? 0.7 : 0.3)
            let move = min(span * 0.4, max(span * 0.2, distance))
            let start = screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - bounds.minX, dy: y - bounds.minY))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: up ? -move : move)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        for _ in 0..<30 {
            if entry.frame.minY >= top && entry.frame.minY < bottom { break }
            let up = entry.frame.minY >= bottom
            drag(up: up, distance: abs(entry.frame.minY - top) + 2)
        }
        XCTAssertGreaterThanOrEqual(entry.frame.minY, top, "first line is below navigation: \(name)")
        XCTAssertLessThan(entry.frame.minY, bottom, name)
        var covered: CGFloat = 0
        for index in 0..<30 {
            let frame = entry.frame
            let from = max(0, top - frame.minY), through = min(frame.height, bottom - frame.minY)
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            (shot.name, shot.lifetime) = ("\(name), portion \(index), full phone", .keepAlways)
            add(shot)
            guard from <= covered + 1, through > covered else {
                XCTFail("reading stopped before the final line: \(name); frame \(frame), viewport \(viewport), top \(top), bottom \(bottom), covered \(covered), from \(from), through \(through)")
                return
            }
            covered = through
            if frame.maxY <= bottom + 1 {
                XCTAssertEqual(covered, frame.height, accuracy: 1, "the final line was read: \(name)")
                return
            }
            drag(up: true, distance: frame.maxY - bottom + 2)
        }
        XCTFail("did not reach the final line: \(name)")
    }
}

private extension XCUIElementQuery {
    // Looking for the firstMatch took many seconds in stalled runs, with the app answering each step (#1608).
    // Take the first result of the label query instead: a retry can leave two copies of a message.
    func firstLabel(containing text: String) -> XCUIElement {
        matching(NSPredicate(format: "label CONTAINS %@", text)).element(boundBy: 0)
    }
}

/// The app against the page's made-up Macs (`python3 scripts/page-sample.py 4173`, started before the tests).
@MainActor final class AppUITests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()

    override func setUp() async throws {
        continueAfterFailure = false
        // A late permission prompt must not be accepted by XCTest's default interruption handler.
        addUIInterruptionMonitor(withDescription: "Decline the sample app's notifications") { alert in
            let no = alert.buttons["Don’t Allow"].firstMatch
            guard alert.label.contains("Housesitter"), alert.label.contains("Would Like to Send You Notifications"), no.exists else { return false }
            self.picture("declining a late notification prompt")
            no.tap()
            return true
        }
    }

    private func launch(adding: Bool = true, _ more: [String] = []) {
        app.launchArguments = ["-fresh", "YES"] + more + (adding ? ["-kvms", "(\"\(sample)\")"] : [])
        app.launch()
    }

    private func see(_ label: String, _ wait: TimeInterval = 20) -> XCUIElement {
        let found = app.descendants(matching: .any).firstLabel(containing: label)
        XCTAssertTrue(found.waitForExistence(timeout: wait), "no \(label)")
        return found
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private struct Message: Decodable {
        let from: String, text: String
        let id: String?, about: String?
    }

    private func conversation(from source: URL? = nil) async throws -> [Message] {
        struct Record: Decodable { let said: [Message] }
        let (data, response) = try await URLSession.shared.data(from: (source ?? URL(string: sample)!).appendingPathComponent("api/talk"))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        return try JSONDecoder().decode(Record.self, from: data).said
    }

    /// Read the real sample agent's record, not just an older answer with the same words on screen.
    private func delivered(_ text: String, about: String, after before: [Message], answer: String) async throws {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines) // Talk.send trims only surrounding whitespace.
        let said = try await conversation(), earlier = Set(before.compactMap(\.id))
        let sent = said.filter { $0.from == "me" && $0.text == text && $0.id.map { !earlier.contains($0) } == true }
        XCTAssertEqual(sent.count, 1, "your new message reaches Housesitter exactly once")
        let message = try XCTUnwrap(sent.first)
        XCTAssertEqual(message.about, about, "Housesitter receives the Mac separately from your words")
        XCTAssertTrue(said.contains { $0.from == "agent" && $0.id == message.id && $0.text.contains(answer) }, "Housesitter answers this message, not an earlier one")
    }

    /// A new phone finds every Mac with nothing typed, and says what is wrong when Tailscale is off.
    func testANewPhoneFindsYourMacs() {
        launch(adding: false, ["-tailnet", "()"])
        _ = see("Tailscale isn’t on this phone")
        _ = see("small box connected to your Mac’s screen and keyboard")
        _ = see("same network as that box")
        XCTAssertTrue(app.buttons["Open Tailscale"].firstMatch.exists)
        XCTAssertFalse(app.textFields.firstMatch.exists, "nothing to type")
        picture("tailscale off")
        launch(adding: false, ["-tailnet", "(\"http://127.0.0.1:9\")"])
        _ = see("Looking for your Macs")
        picture("looking")
        _ = see("No Mac has answered yet", 40)
        _ = see("Check that the box has power")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'this phone is ready'")).firstMatch.exists)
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
        tapAboveTheBox(see("Garage mini"), in: app)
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
        tapAboveTheBox(see("Studio"), in: app)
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
        tapAboveTheBox(see("Studio"), in: app)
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
        XCTAssertTrue(app.leavesFullScreen(of: screen, to: app.navigationBars.buttons.firstMatch), "turned sideways, the way back is the page's own")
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
            tapAboveTheBox(see("Studio"), in: app)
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
        tapAboveTheBox(see("Studio"), in: app)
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

    func testUsesALongConversationAfterDark() throws { try useALongConversation(hour: "23") }

    /// A reader reaches the newest answer without waiting for the whole day's conversation.
    func testReadingTheLatestAnswerInALongChat() throws {
        XCUIDevice.shared.orientation = .portrait
        launch(["-looked", "YES", "-hour", "13"])
        _ = see("Studio")
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!) }

        typealias Reading = (tree: Double, find: Double, ready: Double, nodes: Int)
        func times(_ screen: String, lookingFor label: String, open: () -> Void = {}) throws -> Reading {
            func target() -> XCUIElement {
                app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
            }
            let start = ProcessInfo.processInfo.systemUptime
            open()
            XCTAssertTrue(target().wait(for: \.isHittable, toEqual: true, timeout: 30), label)
            let ready = ProcessInfo.processInfo.systemUptime - start
            var nodes = 0
            var trees = [Double](), finds = [Double]()
            for i in 0..<3 {
                func find() {
                    let start = ProcessInfo.processInfo.systemUptime
                    let found = target().exists
                    finds.append(ProcessInfo.processInfo.systemUptime - start)
                    XCTAssertTrue(found, label)
                }
                if i == 1 { find() }
                let start = ProcessInfo.processInfo.systemUptime
                let tree = try app.snapshot()
                trees.append(ProcessInfo.processInfo.systemUptime - start)
                if i != 1 { find() }
                var stack = [tree], found = false
                nodes = 0
                while let node = stack.popLast() {
                    nodes += 1
                    if node.label.contains(label) { found = true }
                    stack.append(contentsOf: node.children)
                }
                XCTAssertTrue(found, label)
            }
            print("Chat AX \(screen) (\(nodes) nodes): tree \(trees) s, find \(finds) s, ready \(ready) s")
            return (trees.sorted()[1], finds.sorted()[1], ready, nodes)
        }

        let ask = "Ask Housesitter"
        var short = [Reading](), long = [Reading](), house = [Reading]()
        for pair in 0..<4 {
            house.append(try times("house", lookingFor: ask))
            for count in pair.isMultiple(of: 2) ? [8, 264] : [264, 8] {
                let data = try Data(contentsOf: URL(string: sample + "/sample/chat/\(count)")!)
                struct Ends: Decodable { let first, latest, earlier: String }
                let ends = try JSONDecoder().decode(Ends.self, from: data)
                struct Record: Decodable { struct Said: Decodable { let text: String }; let said: [Said] }
                let said = try JSONDecoder().decode(Record.self, from: Data(contentsOf: URL(string: sample + "/api/talk")!)).said.map(\.text)
                XCTAssertEqual(said.count, count)
                XCTAssertEqual(said.filter { $0 == ends.latest }.count, 1)
                XCTAssertEqual(said.last, ends.latest)
                let reading = try times("\(count) messages", lookingFor: ends.latest) { app.buttons[ask].firstMatch.tap() }
                if count == 8 { short.append(reading) } else { long.append(reading) }
                if pair == 0 { picture("Latest of \(count) messages") }
                if count == 8 {
                    XCTAssertTrue(app.staticTexts[ends.first].firstMatch.exists)
                } else if pair == 3 {
                    let latest = app.staticTexts[ends.latest].firstMatch
                    let jump = app.buttons["Jump to latest"].firstMatch
                    XCTAssertLessThanOrEqual(latest.frame.maxY, words.frame.minY)
                    XCTAssertFalse(jump.exists)
                    let more = app.buttons["Show earlier messages"].firstMatch
                    XCTAssertTrue(more.exists)
                    for _ in 0..<12 where !more.isHittable { app.swipeDown(velocity: .slow) }
                    XCTAssertTrue(more.isHittable)
                    picture("At the start of the recent messages")
                    more.tap()
                    let earlier = app.staticTexts[ends.earlier].firstMatch
                    XCTAssertTrue(earlier.wait(for: \.isHittable, toEqual: true, timeout: 10), "The answer just before the recent messages")
                    picture("Reading an earlier answer")
                    jump.tap()
                    XCTAssertTrue(latest.wait(for: \.isHittable, toEqual: true, timeout: 10))
                    words.tap()
                    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
                    let above = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in latest.frame.maxY <= self.words.frame.minY && !jump.exists }, object: nil)
                    XCTAssertEqual(XCTWaiter().wait(for: [above], timeout: 10), .completed, "The latest answer above the keyboard")
                    picture("Back at the latest answer, typing")
                    app.buttons["Hide keyboard"].firstMatch.tap()
                }
                app.buttons["Close"].firstMatch.tap()
                XCTAssertTrue(app.buttons[ask].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 20))
            }
        }
        // The extra wait must exceed both a read of the house and 100 ms in at least three pairs.
        continueAfterFailure = true
        func compare(_ what: String, _ key: KeyPath<Reading, Double>, allowance: Double = 0.1) {
            let small = short.map { $0[keyPath: key] }, large = long.map { $0[keyPath: key] }
            let slow = small.indices.filter { i in
                large[i] > 2 * small[i] && large[i] - small[i] > max(allowance, house[i][keyPath: key])
            }
            XCTAssertLessThan(slow.count, 3, "\(what) in seconds: 8 messages \(small), 264 messages \(large)")
        }
        // However busy the simulator is: the chat opens with a few messages, not all of them.
        XCTAssertLessThan(long[0].nodes, 2 * short[0].nodes)
        compare("Reading the screen", \.tree)
        compare("Finding the latest answer", \.find)
        compare("Opening to the latest answer", \.ready, allowance: 1)
    }

    /// With messages so short that the list may still be at its end, earlier ones come into view and stay there.
    func testShowsEarlierShortMessages() throws {
        XCUIDevice.shared.orientation = .portrait
        _ = try Data(contentsOf: URL(string: sample + "/sample/chat/brief")!)
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!) }
        launch(["-looked", "YES", "-hour", "13"])
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.wait(for: \.isHittable, toEqual: true, timeout: 30))
        ask.tap()
        XCTAssertTrue(app.staticTexts["Word 39"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 30))
        XCTAssertFalse(app.staticTexts["Word 27"].exists)
        let more = app.buttons["Show earlier messages"].firstMatch
        for _ in 0..<6 where !more.isHittable { app.swipeDown(velocity: .slow) }
        more.tap()
        let earlier = app.staticTexts["Word 27"].firstMatch
        XCTAssertTrue(earlier.wait(for: \.isHittable, toEqual: true, timeout: 10))
        Thread.sleep(forTimeInterval: 2)
        XCTAssertTrue(earlier.isHittable, "It stays where the reader is")
        picture("Earlier short messages")
    }

    /// What you are reading stays where it is, however many answers come at once (ouro-ui-apple#699).
    func testAnswersThatArriveLeaveYouWhereYouAreReading() throws { try readAsAnswersArrive(1, openingEarlier: false) }

    func testManyAnswersAtOnceLeaveYouWhereYouAreReading() throws { try readAsAnswersArrive(20, openingEarlier: false) }

    func testManyAnswersAtOnceLeaveYouInEarlierMessages() throws { try readAsAnswersArrive(20, openingEarlier: true) }

    private func readAsAnswersArrive(_ count: Int, openingEarlier: Bool) throws {
        XCUIDevice.shared.orientation = .portrait
        _ = try Data(contentsOf: URL(string: sample + "/sample/chat/264")!)
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!) }
        launch(["-looked", "YES", "-hour", "13"])
        see("Ask Housesitter").tap()
        let more = app.buttons["Show earlier messages"].firstMatch, jump = app.buttons["Jump to latest"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 30))
        for _ in 0..<3 { app.swipeDown(velocity: .slow) }
        if openingEarlier {
            for _ in 0..<12 where !more.isHittable { app.swipeDown(velocity: .slow) }
            more.tap()
        }
        XCTAssertTrue(jump.waitForExistence(timeout: 10))
        sleep(3)
        /// The lines in the middle of the screen, and how high each is.
        func lines() throws -> [String] {
            var found = [String](), stack = [try app.snapshot()] as [any XCUIElementSnapshot]
            while let node = stack.popLast() {
                if node.elementType == .staticText, node.frame.minY > 200, node.frame.maxY < words.frame.minY - 60, !node.label.isEmpty { found.append("\(Int(node.frame.minY.rounded())): \(node.label)") }
                stack.append(contentsOf: node.children)
            }
            return found.sorted()
        }
        let before = try lines()
        XCTAssertFalse(before.isEmpty)
        picture("Reading, before \(count) arrive")
        _ = try Data(contentsOf: URL(string: sample + "/sample/arrive/\(count)")!)
        let last = app.staticTexts["Arrival number \(count)."].firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 60))
        sleep(3)
        picture("Reading, after \(count) arrived")
        XCTAssertEqual(try lines(), before, "What you were reading moved")
        XCTAssertTrue(jump.exists, "The way to the new answers")
        jump.tap()
        XCTAssertTrue(last.wait(for: \.isHittable, toEqual: true, timeout: 10))
    }

    /// The title reads whatever message is behind it: on iOS 26 it turned white on the white bar over a green one (#1848).
    func testTheChatsTitleReadsOverEveryMessage() throws { try readTheTitle(dark: false) }

    func testTheChatsTitleReadsOverEveryMessageAfterDark() throws { try readTheTitle(dark: true) }

    private func readTheTitle(dark: Bool) throws {
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
        _ = try Data(contentsOf: URL(string: sample + "/sample/chat/264")!)
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!) }
        launch(["-looked", "YES", "-hour", dark ? "23" : "13"] + (dark ? ["-dark", "YES"] : []))
        see("Ask Housesitter").tap()
        XCTAssertTrue(app.buttons["Show earlier messages"].firstMatch.waitForExistence(timeout: 30))
        let title = app.navigationBars.staticTexts["Housesitter"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        for step in 0..<16 {
            if step > 0 { from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: 70)), withVelocity: .slow, thenHoldForDuration: 0.3) }
            sleep(1)
            let ratio = contrast(XCUIScreen.main.screenshot().image, in: title.frame)
            print("Title dark \(dark) step \(step): \(ratio)")
            if ratio < 4.5 {
                picture("Title at step \(step)")
                XCTFail("The title reads at \(ratio):1 at step \(step)")
                return
            }
        }
        picture("Title, dark \(dark)")
    }

    /// The lightest pixel there against the darkest, as WCAG counts it.
    private func contrast(_ image: UIImage, in frame: CGRect) -> Double {
        guard let part = image.cgImage?.cropping(to: frame.applying(CGAffineTransform(scaleX: image.scale, y: image.scale))) else { return 0 }
        var bytes = [UInt8](repeating: 0, count: part.width * part.height * 4)
        let drawn = CGContext(data: &bytes, width: part.width, height: part.height, bitsPerComponent: 8, bytesPerRow: part.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        drawn?.draw(part, in: CGRect(x: 0, y: 0, width: part.width, height: part.height))
        func light(_ byte: UInt8) -> Double { let c = Double(byte) / 255; return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        let all = stride(from: 0, to: bytes.count, by: 4).map { 0.2126 * light(bytes[$0]) + 0.7152 * light(bytes[$0 + 1]) + 0.0722 * light(bytes[$0 + 2]) }
        guard let low = all.min(), let high = all.max() else { return 0 }
        return (high + 0.05) / (low + 0.05)
    }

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
        tapAboveTheBox(see("Studio"), in: app)
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        sleep(2)
        words.tap()
        words.typeText("tell me in full what you did")
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 3) { no.tap() }
        picture("chat 5 sent, keyboard up")
        XCTAssertTrue(app.newAnswer.waitForExistence(timeout: 30), "the answer comes") // two seconds, and longer on a busy machine
        sleep(1)
        picture("chat 5b answered, keyboard up")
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

    /// The house on a new phone at a set day and time (`-date`), where no Mac needs anyone, and whether New Year shows outside.
    private func newYear(_ date: String, _ name: String, fireworks: Bool, rockets: Bool) {
        launch(adding: false, ["-date", date, "-tailnet", "(\"http://127.0.0.1:9\")"])
        _ = see("Looking for your Macs")
        sleep(2)
        picture(name)
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "Fireworks").firstMatch.exists, fireworks, "\(name): fireworks")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "Spent rockets").firstMatch.exists, rockets, "\(name): spent rockets")
    }

    /// By the phone's own clock: a firework now and then from dark on 31 December, a show at midnight, spent rockets the next day.
    func testFireworksOnNewYearsEve() {
        newYear("2026-12-31T21:00", "new year 1 eve", fireworks: true, rockets: false)
        newYear("2027-01-01T00:00", "new year 2 midnight", fireworks: true, rockets: true)
        newYear("2027-01-01T10:00", "new year 3 the morning after", fireworks: false, rockets: true)
    }

    func testNoFireworksOnAnOrdinaryDay() {
        newYear("2027-01-02T00:00", "new year 4 over", fireworks: false, rockets: false)
        newYear("2026-12-30T21:00", "the evening before", fireworks: false, rockets: false)
        newYear("2026-12-31T03:00", "the night before new year's eve", fireworks: false, rockets: false)
        newYear("2026-12-31T12:00", "new year's eve at noon", fireworks: false, rockets: false)
    }

    /// A KVM that answers but can't check who you are is there: nobody is sent to its power or its network.
    func testSaysWhenAKVMCannotCheckWhoYouAre() throws {
        let sure = URL(string: sample + "/sample/macs/sure")!
        addTeardownBlock { _ = try? Data(contentsOf: sure) }
        launch()
        _ = see("Garage mini")
        _ = try Data(contentsOf: URL(string: sample + "/sample/macs/unsure")!)
        _ = see("Can’t check who you are", 60)
        picture("no KVM can check who you are")
        tapAboveTheBox(see("Garage mini"), in: app)
        _ = see("Its box answers, but can’t check who you are")
        _ = see("Last known: frozen")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Can’t reach")).firstMatch.exists)
        picture("its KVM can’t check who you are")
        _ = try Data(contentsOf: sure)
        XCTAssertTrue(app.buttons["Restart Garage mini"].firstMatch.waitForExistence(timeout: 60))
    }

    /// What may have been done is never called unsent, or you would have it done twice.
    func testSaysWhenHousesitterMayHaveDoneIt() throws {
        let left: [String: Any] = [sample: [["text": "Restart Garage mini", "id": "10570000-0000-4000-8000-000000000000", "triedAt": Date.now.timeIntervalSinceReferenceDate - 600, "state": "unsure"]]]
        let data = try JSONSerialization.data(withJSONObject: left, options: .withoutEscapingSlashes)
        launch(["-theirs", "<\(data.map { String(format: "%02x", $0) }.joined())>"])
        _ = see("Studio")
        see("Ask Housesitter").tap()
        _ = see("Housesitter may have done this", 60)
        XCTAssertTrue(app.buttons["Send again"].firstMatch.exists)
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "Not sent", "didn’t go")).firstMatch.exists)
        picture("it may have been done")
    }

    /// Trouble is never dressed up: at midnight on New Year's Eve, with a Mac frozen, the sky is as on any other night.
    func testNoFireworksWhileAMacNeedsYou() {
        launch(["-date", "2027-01-01T00:00"])
        _ = see("Garage mini")
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "Fireworks").firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "Spent rockets").firstMatch.exists)
        sleep(2)
        picture("new year 5 a Mac needs you")
    }

    /// You can say something more, or stop it, while it works, and see that it has read it.
    func testHearsYouWhileItWorks() throws {
        // It reads the second message only once it was seen unread: one step can take half a minute on a busy simulator (#1608).
        let reads = URL(string: sample + "/sample/reads")!
        addTeardownBlock { _ = try? Data(contentsOf: reads) } // a failure here would skip a defer, and hold up the next test's answer
        _ = try Data(contentsOf: URL(string: sample + "/sample/unread")!)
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
        _ = see("Not read yet", 60)
        picture("not read yet")
        _ = try Data(contentsOf: reads)
        _ = see("Stopped. I had looked at", 60)
        XCTAssertTrue(see("Read", 60).exists)
        picture("stopped")
    }

    private func checkQuietRequest() throws {
        struct Report: Decodable { let mac: String, at: Double? }
        struct Feed: Decodable { let macs: [Report] }
        let data = try Data(contentsOf: URL(string: "\(sample)/api/asked")!)
        let reports = try JSONDecoder().decode(Feed.self, from: data).macs
        let at = try XCTUnwrap(reports.first { $0.mac == "Garage mini" }?.at)
        let time = Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .shortened)
        _ = see("Garage mini, Last heard from: \(time)")
        let trip = app.buttons.firstLabel(containing: "Find a train to the coast").label
        XCTAssertTrue(trip.contains("had it on Garage mini"), trip)
        XCTAssertFalse(trip.localizedCaseInsensitiveContains("last heard from") || trip.contains(time), "Only the Mac gives the time of its report: \(trip)")
    }

    /// Its own work is on the house, and opens to what is on hold and what it did before, each with why.
    func testShowsWhatHousesitterIsWorkingOn() {
        launch(adding: true, ["-looked", "YES"])
        let note = see("Housesitter is working on")
        XCTAssertTrue(note.label.contains("Making room") && note.label.contains("on hold"))
        scrollAboveTheBox(note, in: app)
        sleep(1)
        picture("the note on the house")
        note.tap()
        _ = see("Setting up the kitchen iMac")
        let speakers = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Housesitter' AND label CONTAINS 'assistant that looks after your Macs'"))
        XCTAssertEqual(speakers.count, 1, "VoiceOver says once whose notes these are")
        _ = see("Its power cord has to go in the smart plug")
        _ = see("Found out why the clock was wrong after a restart")
        picture("its own work")
        app.buttons["Close"].firstMatch.tap()
        tapAboveTheBox(see("Studio"), in: app)
        _ = see("Runs from a smart plug")
        picture("on a plug")
    }

    /// What you asked for comes with what needs you first, and a part opens the chat with Housesitter, with that part in the draft.
    func testShowsWhatYouAskedForAndAsksHousesitterAboutAPart() async throws {
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/chat/new")!)
        launch(adding: true, ["-looked", "YES"])
        let note = see("What you asked for", 40)
        XCTAssertTrue(note.label.contains("2 things need you"), note.label)
        picture("what you asked for, on the house")
        tapAboveTheBox(note, in: app)
        _ = see("Pick a colour for the garden shed")
        _ = see("Build agent needs your OK")
        _ = see("Request “leave” on Kitchen iMac")
        XCTAssertTrue(app.buttons["Request details for leave"].firstMatch.exists)
        picture("what needs you")
        for (group, name) in [("Being worked on now", "being worked on"), ("An agent is working on it", "an agent has the whole of it"), ("No one listed", "no one listed"), ("An agent may be on this", "an agent may be on it"), ("Find a train to the coast", "not heard from")] {
            let it = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", group)).firstMatch
            for _ in 0..<8 where !(it.exists && it.isHittable) { app.swipeUp() }
            XCTAssertTrue(it.exists && it.isHittable, "no \(group)")
            picture(name)
        }
        XCTAssertNoThrow(try checkQuietRequest())
        let photos = app.buttons.matching(NSPredicate(format: "label CONTAINS 'photos in one album'")).firstMatch
        let title = app.navigationBars["What you asked for"].firstMatch // a row behind it counts as hittable
        for _ in 0..<8 where !(photos.exists && photos.isHittable && photos.frame.minY > title.frame.maxY) { app.swipeDown() }
        XCTAssertTrue(photos.label.contains("1 of 3 parts done") && photos.label.contains("Ada’s agent is on it, on Studio"), photos.label)
        XCTAssertFalse(photos.label.contains("latest"), photos.label)
        photos.tap()
        _ = see("No one is listed for this")
        picture("one thing you asked for")
        see("Make the album").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        sleep(2)
        let draft = words.value as? String ?? ""
        XCTAssertTrue(draft.hasPrefix("About “Make the album”, part of “Put last summer’s photos"), draft)
        XCTAssertTrue(app.buttons["Don’t ask about Studio"].firstMatch.exists, "it says which Mac")
        // words.tap() touches the first letter's edge, which rightly puts the caret before it.
        words.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 1)).withOffset(CGVector(dx: -5, dy: -5)).tap()
        words.typeText("How far is it, in full?")
        let sent = try XCTUnwrap(words.value as? String)
        XCTAssertEqual(sent, draft + "How far is it, in full?", "your question comes after the part it is about")
        let before = try await conversation()
        picture("asking about a part")
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 5) { no.tap() }
        XCTAssertTrue(app.newAnswer.waitForExistence(timeout: 30), "Housesitter answers")
        try await delivered(sent, about: "Studio", after: before, answer: "That is all of it.")
        picture("Housesitter answers about a part")
    }

    /// Actual feed records keep wait reasons distinct from missing ownership and completed work.
    func testRecordedWaitsStaySeparateFromWhoHasThePart() {
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            tapAboveTheBox(see("What you asked for", 40), in: app)
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Prepare a garden open day'")).firstMatch
            for _ in 0..<8 where !(row.exists && row.isHittable) { app.swipeUp() }
            XCTAssertTrue(row.exists && row.isHittable)
            row.tap()
            let review = see("Waiting: a review of the invitation wording")
            XCTAssertTrue(review.label.contains("Waiting began") && !review.label.contains("wasn’t recorded"), review.label)
            _ = see("No one is listed for this")
            let person = see("Waiting: a person to confirm the date. When waiting began wasn’t recorded")
            XCTAssertTrue(person.label.contains("doesn’t name anyone who needs to act"), person.label)
            let ready = see("Wait ended: the print layout review finished")
            XCTAssertTrue(ready.label.contains("Wait ended") && !ready.label.contains("Since"), ready.label)
            let parts = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Waiting:' OR label CONTAINS 'Wait ended:' OR label CONTAINS 'Choose the flowers'")).allElementsBoundByIndex
            XCTAssertEqual(parts.count, 4, "every unfinished part is walked, including the part without a wait")
            for (index, entry) in parts.enumerated() {
                readRecord(entry, named: "recorded wait \(index), \(name)")
            }
            readRecord(see("Find a venue"), named: "completed part without obsolete wait, \(name)")
            XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Waiting: the print layout review'")).firstMatch.exists)
            XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'obsolete wait'")).firstMatch.exists)
        }
    }

    func testAnApprovalOpensADetailsQuestionNotAnApproval() async throws {
        let reset = URL(string: "\(sample)/sample/requests/single")!
        addTeardownBlock { _ = try await URLSession.shared.data(from: reset) }
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/requests/multiple")!)
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            var drafts: [String] = []
            for id in ["request-one", "request-two"] {
                _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/chat/new")!)
                launch(adding: true, ["-looked", "YES"] + size)
                let house = see("What you asked for", 40)
                XCTAssertTrue(house.label.contains("3 things need you"), house.label)
                let feel = OuroFeel(app)
                feel.look().forEach { feel.expect($0) }
                tapAboveTheBox(house, in: app)
                let details = app.buttons["Request details for \(id)"].firstMatch
                let before = try await conversation()
                tapVisible(details)
                let explanation = see("The exact action and the location")
                XCTAssertTrue(explanation.label.contains(id) && explanation.label.contains("can’t approve it here"), explanation.label)
                feel.look().forEach { feel.expect($0) }
                readRecord(explanation, named: "unavailable approval action \(id), \(name)")
                readRecord(see("Reported requester:"), named: "recorded request identity \(id), \(name)")
                readRecord(see("This opens an unsent question"), named: "request nonapproval footer \(id), \(name)")
                let ask = app.buttons["Ask Housesitter for missing details"].firstMatch
                tapVisible(ask)
                XCTAssertTrue(words.waitForExistence(timeout: 20))
                let draft = words.value as? String ?? ""
                XCTAssertTrue(draft.contains(id) && draft.contains("expiring") && draft.contains("Build agent") && draft.contains("shell") && draft.contains("Kitchen iMac with a rather long name"), draft)
                XCTAssertTrue(draft.contains("not giving approval"), draft)
                try readUnsentQuestion(draft, named: "complete unsent question for \(id), \(name)")
                drafts.append(draft)
                let after = try await conversation()
                XCTAssertEqual(after.count, before.count, "opening request and question sends no message or approval")
                picture("unsent question for \(id), \(name)")
            }
            XCTAssertNotEqual(drafts[0], drafts[1], "simultaneous requests never share an ambiguous question")
        }
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/requests/expired")!)
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            let house = see("What you asked for", 40)
            tapVisible(house) {
                XCTAssertFalse(house.label.contains("3 things need you") || house.label.contains("needs your OK"), house.label)
                let feel = OuroFeel(app)
                feel.look().forEach { feel.expect($0) }
                picture("expired requests are not current decisions on Home, \(name), full phone")
            }
            tapVisible(app.buttons["Request details for request-one"].firstMatch)
            readRecord(see("The recorded request expired"), named: "expired approval request, \(name)")
            readRecord(see("Reported requester:"), named: "expired request identity, \(name)")
            readRecord(see("This request has expired"), named: "expired request terminal status, \(name)")
            XCTAssertFalse(app.buttons["Ask Housesitter for missing details"].firstMatch.exists)
            picture("expired request has no approval or question action")
        }
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/requests/no-chat")!)
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            tapVisible(see("What you asked for", 40))
            tapVisible(app.buttons["Request details for request-one"].firstMatch)
            readRecord(see("The exact action and the location"), named: "complete unavailable request, \(name)")
            readRecord(see("Reported requester:"), named: "unavailable request identity, \(name)")
            readRecord(see("Housesitter isn’t reachable"), named: "request without chat, \(name)")
            XCTAssertFalse(app.buttons["Ask Housesitter for missing details"].firstMatch.exists)
            tapTheMiddle(of: app.navigationBars["Request details"].buttons.firstMatch, in: app)
            let garden = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Prepare a garden open day'")).firstMatch
            tapVisible(garden)
            let wait = see("Waiting: a review of the invitation wording")
            XCTAssertTrue(wait.label.contains("isn’t reachable to ask"), wait.label)
            XCTAssertFalse(wait.label.contains("Tap this part"), wait.label)
            readRecord(wait, named: "wait without chat, \(name)")
        }
        for (mode, canAsk) in [("sitter-down", true), ("sitter-down-no-chat", false)] {
          for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/requests/multiple")!)
            struct Report: Decodable {
                struct Mac: Decodable { let name: String; let page: URL? }
                let macs: [Mac]
            }
            let (data, _) = try await URLSession.shared.data(from: URL(string: "\(sample)/api/macs")!)
            let garage = try XCTUnwrap(JSONDecoder().decode(Report.self, from: data).macs.first { $0.name == "Garage mini" }?.page)
            let before = try await conversation(from: garage)
            launch(adding: true, ["-looked", "YES"] + size)
            _ = see("Ask Housesitter", 40)
            tapAboveTheBox(see("What you asked for", 40), in: app)
            _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/requests/\(mode)")!)
            tapVisible(app.buttons["Request details for request-one"].firstMatch)
            readRecord(see("The exact action and the location"), named: "complete request with \(mode), \(name)")
            readRecord(see("Reported requester:"), named: "request identity with \(mode), \(name)")
            if canAsk {
                readRecord(see("This opens an unsent question"), named: "fallback request nonapproval footer, \(name)")
                let (_, response) = try await URLSession.shared.data(from: URL(string: "\(sample)/api/talk")!)
                XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 503)
                tapVisible(app.buttons["Ask Housesitter for missing details"].firstMatch)
                XCTAssertTrue(words.waitForExistence(timeout: 20))
                _ = see("Housesitter looks after your Macs", 40)
                let draft = words.value as? String ?? ""
                XCTAssertTrue(draft.contains("request-one") && draft.contains("not giving approval"), draft)
                try readUnsentQuestion(draft, named: "complete unsent question through another box, \(name)")
                let after = try await conversation(from: garage)
                XCTAssertEqual(after.count, before.count, "opening a question through another strand sends nothing")
                picture("unsent question through another box, \(name)")
                tapTheMiddle(of: app.navigationBars["Housesitter"].buttons["Close"], in: app)
            } else {
                readRecord(see("Housesitter isn’t reachable", 45), named: "retained sitter with no reachable chat strand, \(name)")
                XCTAssertFalse(app.buttons["Ask Housesitter for missing details"].firstMatch.exists)
            }
            tapTheMiddle(of: app.navigationBars["Request details"].buttons.firstMatch, in: app)
            tapVisible(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Prepare a garden open day'")).firstMatch)
            let reported = see("Waiting: a review of the invitation wording")
            XCTAssertEqual(reported.label.contains("isn’t reachable to ask"), !canAsk, reported.label)
            XCTAssertEqual(reported.label.contains("Tap this part"), canAsk, reported.label)
            readRecord(reported, named: "wait from another box with \(mode), \(name)")
          }
        }
    }

    private func readUnsentQuestion(_ expected: String, named name: String) throws {
        func compact(_ text: String) -> String {
            text.lowercased().replacingOccurrences(of: "[^a-z0-9]", with: "", options: .regularExpression)
        }
        let whole = compact(expected)
        guard !whole.isEmpty else {
            XCTFail("no question to read: \(name)")
            return
        }
        let screen = app.windows.firstMatch
        var covered = 0, previous: String?
        for index in 0..<30 {
            let image = try XCTUnwrap(words.screenshot().image.cgImage, "no painted draft: \(name)")
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: image).perform([request])
            let lines = try XCTUnwrap(request.results, "could not read the draft picture: \(name)")
            let margin = 2 / CGFloat(image.height)
            let text = compact(lines.filter { $0.boundingBox.minY >= margin && $0.boundingBox.maxY <= 1 - margin }
                .sorted { $0.boundingBox.midY > $1.boundingBox.midY }
                .compactMap { $0.topCandidates(1).first?.string }.joined(separator: " "))
            picture("\(name), portion \(index), full phone")
            XCTAssertEqual(words.value as? String, expected, "reading leaves the question unchanged: \(name)")
            guard !text.isEmpty else {
                XCTFail("no readable painted draft words: \(name)")
                return
            }
            guard let range = whole.range(of: text) else {
                XCTFail("draft picture does not match the question: \(name), \(text)")
                return
            }
            let from = whole.distance(from: whole.startIndex, to: range.lowerBound)
            let through = whole.distance(from: whole.startIndex, to: range.upperBound)
            if covered == 0 && from > 0 {
                guard text != previous else {
                    XCTFail("draft stopped before its first line: \(name)")
                    return
                }
                previous = text
            } else {
                guard from <= covered && through > covered else {
                    XCTFail("draft stopped or skipped words: \(name), covered \(covered), from \(from), through \(through)")
                    return
                }
                covered = through
                if covered == whole.count { return }
            }
            let bounds = screen.frame, frame = words.frame.intersection(bounds)
            let keyboard = app.keyboards.firstMatch
            let bottom = min(frame.maxY, keyboard.exists ? keyboard.frame.minY : frame.maxY)
            let span = bottom - frame.minY
            guard frame.width > 40 && span > 40 else {
                XCTFail("no usable draft viewport: \(name), \(frame)")
                return
            }
            let up = covered > 0
            let start = screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX - bounds.minX, dy: frame.minY + span * (up ? 0.7 : 0.3) - bounds.minY))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: span * (up ? -0.35 : 0.35))), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        XCTFail("did not read the draft from its first line through nonapproval: \(name)")
    }

    private func tapVisible(_ button: XCUIElement, beforeTap: () -> Void = {}) {
        let scroll = app.scrollViews.allElementsBoundByIndex.first(where: { $0.isHittable })
        let screen = app.windows.firstMatch
        let bounds = screen.frame
        let viewport = (scroll?.frame ?? bounds).intersection(bounds)
        let navigation = app.navigationBars.firstMatch
        let top = max(viewport.minY, navigation.exists ? navigation.frame.maxY : viewport.minY)
        let ask = app.buttons["Ask Housesitter"].firstMatch
        let bottom = min(viewport.maxY, ask.exists && ask.isHittable ? ask.frame.minY : viewport.maxY)
        let span = bottom - top
        for _ in 0..<30 {
            // Lazy rows acquire a frame only when scrolling brings them near the viewport.
            let frame: CGRect? = button.exists ? button.frame : nil
            if let frame, frame.minY >= top && frame.maxY <= bottom && button.isHittable {
                beforeTap()
                tapTheMiddle(of: button, in: app)
                return
            }
            let up = frame.map { $0.minY >= top } ?? true
            let x = min(viewport.maxX - 12, max(viewport.minX + 12, frame?.midX ?? viewport.midX))
            let y = top + span * (up ? 0.7 : 0.3)
            guard scroll != nil else {
                XCTFail("the requested button is outside a scrolling surface")
                return
            }
            let start = screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - bounds.minX, dy: y - bounds.minY))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: (up ? -1 : 1) * span * 0.4)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        XCTFail("the requested button was not exposed after 30 bounded scrolls")
    }

    func testOldDeskNotesDoNotInventAMachineOrWhichFilesWereRemoved() async throws {
        let reset = URL(string: "\(sample)/sample/notes/current")!
        addTeardownBlock { _ = try await URLSession.shared.data(from: reset) }
        for history in ["current", "legacy", "mixed"] {
          _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/notes/\(history)")!)
          for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            tapAboveTheBox(see("Housesitter is working on", 40), in: app)
            let disk = see(history == "current" ? "The box beside Studio was nearly full" : "My disk was nearly full")
            let clock = see(history == "legacy" ? "It said 1970" : "The box beside Studio thought the year")
            for entry in [disk, clock] {
                readRecord(entry, named: "\(history) note \(entry == disk ? "disk" : "clock"), \(name)")
            }
            if history == "current" {
                XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'My disk'")).firstMatch.exists)
            } else {
                XCTAssertTrue(disk.label.contains("doesn’t identify the disk or any files removed"), disk.label)
            }
            if history == "legacy" {
                XCTAssertTrue(clock.label.contains("which machine’s clock or which unlock"), clock.label)
                XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not files on your Macs'")).firstMatch.exists, "old notes get no invented deletion assurance")
            } else {
                XCTAssertTrue(clock.label.contains("requests to unlock Studio"), clock.label)
            }
            readRecord(see("Started looking after the garage Mac"), named: "\(history) notes at their end, \(name)")
          }
        }
    }

    func testHistoricalPasswordReasonAndRequesterStayRecorded() {
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            tapAboveTheBox(see("Studio", 40), in: app)
            _ = see("Control Studio")
            let deed = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Typed a password for it'")).firstMatch
            let controls = app.buttons["Restart Studio"].firstMatch
            let records = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Recorded reason:' OR label CONTAINS 'No reason was recorded.'")).allElementsBoundByIndex
            XCTAssertGreaterThanOrEqual(records.count, 5, "the entire recorded history is present")
            for (index, record) in records.enumerated() {
                readRecord(record, above: controls, named: "complete Mac history record \(index), \(name)")
            }
            XCTAssertTrue(deed.label.contains("Recorded reason: “Allow the screen recorder in Privacy & Security”"), deed.label)
            XCTAssertTrue(deed.label.contains("Recorded requester: “builder”") && deed.label.contains("doesn’t establish whether"), deed.label)
            XCTAssertFalse(deed.label.contains("Build agent") || deed.label.contains("Builder asked") || deed.label.contains("permission granted") || deed.label.contains(".”."), deed.label)
            XCTAssertTrue(app.buttons["Ask about it"].firstMatch.isHittable && app.buttons["Control Studio"].firstMatch.isHittable)
            picture("historical password reason and exact requester, \(name), full phone")
            let last = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Housesitter last looked'")).firstMatch
            readRecord(last, above: controls, named: "Mac history at its end, \(name)")
            picture("Mac history at its end, \(name), full phone")
        }
    }

    func testPasswordHistoryDoesNotMatchSimilarNamesOrInventMissingDetails() async throws {
        let reset = URL(string: "\(sample)/sample/history/original")!
        addTeardownBlock { _ = try await URLSession.shared.data(from: reset) }
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/history/cases")!)
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            launch(adding: true, ["-looked", "YES"] + size)
            tapAboveTheBox(see("Studio", 40), in: app)
            let controls = app.buttons["Restart Studio"].firstMatch
            for requester in ["builder", "Build agent"] {
                let entry = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Typed a password for it' AND label CONTAINS %@", "Recorded requester: “\(requester)”")).firstMatch
                readRecord(entry, above: controls, named: "exact history requester \(requester), \(name)")
                XCTAssertTrue(entry.label.contains("doesn’t establish whether"), entry.label)
                XCTAssertFalse(entry.label.contains(".”."), entry.label)
            }
            let missing = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Typed a password for it' AND label CONTAINS 'Who requested it wasn’t recorded'")).firstMatch
            readRecord(missing, above: controls, named: "history without requester or reason, \(name)")
            XCTAssertTrue(missing.label.contains("No reason was recorded"), missing.label)
            XCTAssertFalse(missing.label.contains("Recorded requester:"), missing.label)
            let last = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Housesitter last looked'")).firstMatch
            readRecord(last, above: controls, named: "exact and missing Mac history at its end, \(name)")
        }
    }

    private func readRecord(_ entry: XCUIElement, above controls: XCUIElement? = nil, named name: String) {
        readWholeRecord(entry, in: app, above: controls, named: name)
    }

    /// The same after dark and with the largest letters.
    func testWhatYouAskedForAfterDarkInLargeType() {
        launch(adding: true, ["-looked", "YES", "-hour", "23", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        let note = see("What you asked for", 40)
        tapAboveTheBox(note, in: app)
        _ = see("Needs you")
        picture("what needs you, after dark in large type")
    }

    func testNotificationsWaitForAVisibleAnswerAndExplainTheirPurpose() async throws {
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/chat/new")!)
        launch(adding: true, ["-looked", "NO"])
        tapAboveTheBox(see("Studio"), in: app)
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertFalse(app.buttons["Get told when a Mac needs you"].exists)

        see("Ask Housesitter").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        words.tap()
        words.typeText("How is it?")
        app.buttons["Send"].firstMatch.tap()

        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        XCTAssertFalse(no.waitForExistence(timeout: 5), "sending a question does not interrupt the answer")
        let answer = see("Studio froze at 9:16")
        XCTAssertTrue(answer.isHittable, "the answer is on screen before the opt-in appears")
        app.buttons["Close"].firstMatch.tap()

        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        let settings = app.buttons["Open Settings"].firstMatch
        if offer.waitForExistence(timeout: 20) {
            for _ in 0..<8 where !offer.isHittable { app.swipeUp(velocity: .slow) }
            XCTAssertTrue(offer.isHittable, "the notification offer can be reached from the house")
            _ = see("Mac alerts, answers, and requests for your OK, even when you leave the app.")
            offer.tap()
            if no.waitForExistence(timeout: 10) { no.tap() }
        } else {
            XCTAssertTrue(settings.waitForExistence(timeout: 20), "a visible answer leaves either the notification offer or the existing Settings route")
            for _ in 0..<8 where !settings.isHittable { app.swipeUp(velocity: .slow) }
            XCTAssertTrue(settings.isHittable, "a previous no leaves the existing Settings route")
        }
    }

    /// Which Mac you ask about goes with the message and stays out of your words. Notifications are offered after an answer, from the house.
    func testHousesitterAnswers() async throws {
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/chat/new")!)
        launch()
        tapAboveTheBox(see("Studio"), in: app)
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        let about = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "About Studio")), off = app.buttons["Don’t ask about Studio"].firstMatch
        XCTAssertTrue(about.firstMatch.waitForExistence(timeout: 10), "you see which Mac")
        XCTAssertFalse((words.value as? String ?? "").contains("Studio"), "and your words are only yours")
        words.tap()
        words.typeText("How is it?")
        let beforeStudio = try await conversation()
        picture("asking about one")
        let were = about.count // a second try finds the first one's message
        app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        XCTAssertFalse(no.waitForExistence(timeout: 5), "permission waits until the person chooses it")
        _ = see("Studio froze at 9:16")
        try await delivered("How is it?", about: "Studio", after: beforeStudio, answer: "Studio froze at 9:16")
        XCTAssertTrue(app.staticTexts["How is it?"].firstMatch.exists, "what you sent is only your words")
        XCTAssertEqual(about.count, were + 1, "beside the message, and still in the box")
        picture("answered")
        off.tap()
        XCTAssertFalse(off.exists, "it can be taken off")
        app.buttons["Close"].firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        if offer.exists {
            _ = see("Mac alerts, answers, and requests for your OK, even when you leave the app.")
            offer.tap()
            if no.waitForExistence(timeout: 10) { no.tap() }
        }

        // About another Mac it is Housesitter all the same, whoever else lives there.
        // It is further down the house, and a swipe while the Mac you left is still closing can be lost.
        let mini = app.buttons.firstLabel(containing: "Kitchen iMac")
        XCTAssertTrue(mini.waitForExistence(timeout: 20))
        tapAboveTheBox(mini, in: app)
        see("Ask about it").tap()
        XCTAssertTrue(words.waitForExistence(timeout: 20))
        words.tap()
        XCTAssertEqual(words.placeholderValue, "Message Housesitter", "you see who gets it")
        words.typeText("Tidy it up")
        let beforeKitchen = try await conversation()
        app.buttons["Send"].firstMatch.tap()
        _ = see("7 windows", 20)
        try await delivered("Tidy it up", about: "Kitchen iMac with a rather long name", after: beforeKitchen, answer: "7 windows")
        let chat = app.scrollViews.containing(NSPredicate(format: "label CONTAINS '7 windows'")).firstMatch // the Mac's page behind it says "Build agent’s Mac"
        XCTAssertTrue(chat.exists, "the conversation")
        XCTAssertFalse(chat.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Build agent'")).firstMatch.exists, "nobody else answers here")
        picture("answered about another Mac")
        app.buttons["Close"].firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        app.swipeDown()
        tapAboveTheBox(see("Studio"), in: app)

        // Opened again while the KVM is too busy to answer: the conversation is there, and it says what is wrong.
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/busy")!)
        see("Ask about it").tap()
        _ = see("Studio froze at 9:16", 3)
        _ = see("Still checking for new messages", 12)
        picture("slow")
        app.buttons["Close"].firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        let settings = app.buttons["Open Settings"].firstMatch
        XCTAssertTrue(settings.exists || !app.buttons["Get told when a Mac needs you"].exists, "notifications are either enabled or have a Settings route")
        XCTAssertFalse(app.buttons["Get told when a Mac needs you"].exists)
        app.swipeUp()
        picture("said no")
    }

    func testAConversationThatIsSlowToLoad() async throws {
        launch()
        _ = see("Studio")
        _ = try await URLSession.shared.data(from: URL(string: "\(sample)/sample/busy")!)
        see("Ask Housesitter").tap()
        let waiting = see("Waiting for your conversation to load", 12)
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 30))
    }
}

extension XCUIApplication {
    /// Closes the full screen as a person does. Its button hides after four seconds, and a tap can take the simulator as long:
    /// one that comes too late lands on the picture, which brings the button back for the next.
    func leavesFullScreen(of screen: XCUIElement, to page: XCUIElement) -> Bool {
        let close = buttons["Close full screen"].firstMatch
        for _ in 0..<6 {
            // Only one that has just come is sure to be there still.
            _ = close.waitForNonExistence(timeout: 6)
            screen.tap()
            guard close.waitForExistence(timeout: 3) else { continue }
            // It may be gone by the time the simulator taps. The next round tries again.
            let late = XCTExpectedFailure.Options()
            late.isStrict = false
            XCTExpectFailure("The button hid before the tap", options: late) { close.tap() }
            if page.waitForExistence(timeout: 3), !close.exists { return true }
        }
        return false
    }

    /// The sample's long chat with nothing scrolled: its whole last answer shows between the title and the message box.
    func seesLastAnswer(over box: XCUIElement, line: UInt = #line) {
        let last = staticTexts.matching(NSPredicate(format: "label CONTAINS 'say what it stopped on'")).firstMatch
        guard last.exists else { return XCTFail("the last answer isn't there", line: line) }
        let title = navigationBars.firstMatch.frame.maxY
        XCTAssertTrue(last.frame.minY >= title && last.frame.maxY <= box.frame.minY, "the last answer (\(last.frame)) shows whole between the title (\(title)) and the message box (\(box.frame))", line: line)
        XCTAssertFalse(buttons["Jump to latest"].exists, "you are still at the latest message", line: line)
    }

    /// The end of the sample's answer to "in full": no older answer has these words.
    var newAnswer: XCUIElement { staticTexts.firstLabel(containing: "That is all of it") }

    /// After a send, the long answer that came: it can be taller than the room, so its end is what shows above the message box.
    func seesNewAnswer(over box: XCUIElement, line: UInt = #line) {
        let end = newAnswer
        guard end.exists else { return XCTFail("the answer isn't there", line: line) }
        let title = navigationBars.firstMatch.frame.maxY
        XCTAssertTrue(end.frame.maxY > title && end.frame.maxY <= box.frame.minY, "the answer's end (\(end.frame)) shows between the title (\(title)) and the message box (\(box.frame))", line: line)
        XCTAssertFalse(buttons["Jump to latest"].exists, "you are at the latest message", line: line)
    }
}
