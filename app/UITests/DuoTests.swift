import OuroFeel
import OuroHXTesting
import XCTest

/// The app on an iPhone Duo whose hinge really moves (ouro-ui-apple's Duo tour, in app.yml), against the page's made-up Macs.
/// Each test sets the hinge first, because it is the simulator's state.
@MainActor final class DuoTests: XCTestCase {
    /// Opens the phone. On the simulator iOS can stay stuck after a fold and give the app no touches, with the app idle and drawn
    /// (ourostack/ouro-ui-apple#460): then it is folded once more, and the log says so. Stuck twice, the test fails.
    private func open(_ hinge: OuroDuoHinge, until element: XCUIElement) throws {
        for again in [false, true] {
            if again {
                print("iOS gave the app no touches after the fold: folding once more")
                try hinge.set(.closed)
                sleep(3)
            }
            try hinge.set(.open)
            sleep(3)
            let touched = expectation(for: NSPredicate(format: "exists == true AND isHittable == true"), evaluatedWith: element)
            if XCTWaiter().wait(for: [touched], timeout: 20) == .completed { return }
        }
        XCTFail("\(element) can't be touched on the open phone")
    }

    /// Half opens the shut phone. On the simulator iOS can stop partway and go back to the cover with the hinge half open (#2142):
    /// then it is shut and half opened once more, and the log says so. Sent back twice, the test fails. Only iOS picks the display,
    /// so the window's size tells this apart from a fault in the app.
    private func halfOpen(_ hinge: OuroDuoHinge, _ app: XCUIApplication) throws {
        func sides() -> [CGFloat] {
            let size = app.windows.firstMatch.frame.size
            return [size.width, size.height].sorted()
        }
        let cover = sides()
        for again in [false, true] {
            if again {
                print("iOS went back to the cover with the hinge half open: folding once more")
                try hinge.set(.closed)
                sleep(3)
            }
            try hinge.set(.partiallyOpen)
            sleep(3)
            let inside = expectation(for: NSPredicate { _, _ in MainActor.assumeIsolated { sides() != cover } }, evaluatedWith: nil)
            if XCTWaiter().wait(for: [inside], timeout: 20) == .completed { return }
        }
        XCTFail("iOS kept the app on the cover, \(cover), with the hinge half open")
    }

    func testAMacFollowsTheFold() throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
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
        let whole = app.buttons["Full screen"].firstMatch, seen = one("The screen of Studio")
        func watched(_ name: String) throws {
            sleep(3)
            try hinge.shot(name)
            // Unfolded, `app.frame` can still be as it was before the last turn. The picture says which way it lies.
            let shown = seen.frame, window = app.frame
            XCTAssertEqual(max(shown.width, shown.height), max(window.width, window.height), accuracy: 1, name)
            XCTAssertEqual(min(shown.width, shown.height), min(window.width, window.height), accuracy: 1, name)
        }
        func leave() {
            XCTAssertTrue(app.leavesFullScreen(of: seen, to: whole))
        }
        tapAboveTheBox(one("Studio"), in: app)
        XCTAssertTrue(whole.waitForExistence(timeout: 20))
        whole.tap()
        try watched("1a-closed-full")
        try hinge.rotateRight()
        try watched("1b-closed-full-sideways")
        for _ in 1...3 { try hinge.rotateRight() }
        leave()
        XCTAssertTrue(whole.waitForExistence(timeout: 10))

        // Open like a book: the house on one page and a Mac on the other.
        try open(hinge, until: app.buttons["Ask Housesitter"].firstMatch)
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20), "the Mac is beside the house")
        XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.exists, "the house stays")
        sleep(3)
        try hinge.shot("2-book")
        // Just unfolded, XCTest can place the button at (-1, -1) and tap nothing: wait until it can be tapped.
        let ask = app.buttons["Ask Housesitter"].firstMatch
        wait(for: [expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: ask)], timeout: 20)
        ask.tap()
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
        let book = screen.frame
        XCTAssertGreaterThan(book.width, app.frame.width * 0.8, "the picture has the width")
        XCTAssertTrue(pad.frame.insetBy(dx: -1, dy: -1).contains(book), "and is the pad")
        XCTAssertGreaterThan(app.buttons["Zoom"].firstMatch.frame.minY, book.maxY, "the keys are clear of it")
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
        let tall = screen.frame
        XCTAssertGreaterThan(tall.width, app.frame.width * 0.8, "the picture has the width")
        XCTAssertLessThan(tall.maxY, pad.frame.minY, "the picture is above the pad")
        XCTAssertLessThan(app.buttons["Return"].firstMatch.frame.maxX, app.frame.maxX, "no key is cut off")
        stop.tap()

        // Half folded: the Mac's screen stands above the fold, and your hands are below it.
        try hinge.set(.partiallyOpen)
        sleep(3)
        try hinge.shot("7-tabletop")
        if !control.waitForExistence(timeout: 5) { tapAboveTheBox(one("Studio"), in: app) }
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

    /// A long conversation on the open phone, by day and after dark.
    func testTheChatOnTheOpenPhone() throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
        continueAfterFailure = true
        let hinge = try OuroDuoHinge(), app = XCUIApplication(), sample = "http://127.0.0.1:4173"
        _ = try Data(contentsOf: URL(string: sample + "/sample/chat/long")!)
        defer { _ = try? Data(contentsOf: URL(string: sample + "/sample/chat/new")!); XCUIDevice.shared.appearance = .light }
        try hinge.set(.open)
        let ask = app.buttons["Ask Housesitter"].firstMatch, close = app.buttons["Close"].firstMatch
        for (name, look, hour) in [("light", XCUIDevice.Appearance.light, "12"), ("dark", .dark, "23")] {
            XCUIDevice.shared.appearance = look
            app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour, "-kvms", "(\"\(sample)\")"]
            app.launch()
            XCTAssertTrue(ask.waitForExistence(timeout: 40))
            tapTheMiddle(of: ask, in: app)
            let words = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
            XCTAssertTrue(words.waitForExistence(timeout: 20))
            sleep(3)
            try hinge.shot("a-chat-\(name)")
            words.tap()
            sleep(3)
            try hinge.shot("b-chat-\(name)-typing")
            close.tap()
            XCTAssertTrue(close.waitForNonExistence(timeout: 10))
            tapAboveTheBox(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Housesitter is working on'")).firstMatch, in: app)
            XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Setting up the kitchen iMac'")).firstMatch.waitForExistence(timeout: 10), "its work opens")
            sleep(2)
            try hinge.shot("c-work-\(name)")
            close.tap()
            XCTAssertTrue(close.waitForNonExistence(timeout: 10))
        }
    }
}

@MainActor extension XCTestCase {
    /// Taps a window or a row on the house as a person does, once its middle is clear of "Ask Housesitter". XCTest calls one under that box tappable, and its tap opens the chat (#2078).
    /// The drag is measured from the app's window: an open Duo counts as turned, and one from the app's own corner moves nothing there.
    func tapAboveTheBox(_ window: XCUIElement, in app: XCUIApplication) {
        scrollAboveTheBox(window, in: app)
        window.tap()
    }

    /// Taps something's middle, as a finger does. `tap()` lets XCTest choose the point, and just after a restart its picture of the screen can still be the app it ended:
    /// with the keyboard up in that one, it tapped the corner of "Ask Housesitter", outside its round end, and nothing opened (#2104).
    func tapTheMiddle(of element: XCUIElement, in app: XCUIApplication) {
        let screen = app.windows.firstMatch, place = element.frame, all = screen.frame
        guard !place.isEmpty, all.contains(CGPoint(x: place.midX, y: place.midY)) else { return XCTFail("the middle of \(element) is on the screen: \(place) in \(all)") }
        screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: place.midX - all.minX, dy: place.midY - all.minY)).tap()
    }

    func scrollAboveTheBox(_ window: XCUIElement, in app: XCUIApplication) {
        let box = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 20))
        for _ in 0..<4 where window.frame.midY > box.frame.minY - 10 {
            let from = box.frame.minY - 20, by = min(window.frame.midY - box.frame.minY / 2, from - 60)
            let screen = app.windows.firstMatch
            let finger = screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: window.frame.midX - screen.frame.minX, dy: from - screen.frame.minY))
            // Held at the end, so the house stops where the finger does.
            finger.press(forDuration: 0.05, thenDragTo: finger.withOffset(CGVector(dx: 0, dy: -by)), withVelocity: .default, thenHoldForDuration: 0.3)
        }
        XCTAssertLessThan(window.frame.midY, box.frame.minY, "\(window.label) can be scrolled clear of the box")
    }
}

extension DuoTests {
    private func shutDuo() throws -> OuroDuoHinge {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
        continueAfterFailure = false
        let hinge = try OuroDuoHinge()
        try hinge.set(.closed)
        return hinge
    }

    private func launchHouse(_ app: XCUIApplication, on hinge: OuroDuoHinge, hour: String) throws -> XCUIElement {
        app.launchArguments = ["-fresh", "YES", "-hour", hour, "-tailnet", "(\"http://127.0.0.1:4173\")"]
        app.launch()
        let studio = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Studio'")).firstMatch
        XCTAssertTrue(studio.waitForExistence(timeout: 40))
        try turnUpright(app, on: hinge)
        return studio
    }

    private func turnUpright(_ app: XCUIApplication, on hinge: OuroDuoHinge) throws {
        // A launch can undo XCUIDevice's orientation request. Turn the physical Duo and read the settled cover window.
        let window = app.windows.firstMatch
        for _ in 0..<3 {
            let size = window.frame.size
            if size.height > size.width { break }
            try hinge.rotateRight()
        }
        let size = window.frame.size
        XCTAssertTrue(size.width > 0 && size.height > size.width, "Expected the upright cover after launch, got \(size)")
        print("Upright cover after launch: \(size)")
    }

    private func launchUpright(_ app: XCUIApplication, on hinge: OuroDuoHinge, _ more: [String], until element: XCUIElement) throws {
        app.launchArguments = ["-fresh", "YES"] + more
        app.launch()
        XCTAssertTrue(element.waitForExistence(timeout: 40))
        try turnUpright(app, on: hinge)
    }

    /// New Year on the cover, as on an iPhone: on a new phone where no Mac needs anyone, then at midnight with a Mac frozen.
    func testFireworksOnTheShutPhone() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        func seen(_ what: String) -> Bool { app.descendants(matching: .any).matching(identifier: what).firstMatch.exists }
        let looking = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Looking for your Macs'")).firstMatch
        for (date, name, fireworks, rockets) in [("2026-12-31T21:00", "1-eve", true, false), ("2027-01-01T00:00", "2-midnight", true, true),
                                                 ("2027-01-01T10:00", "3-morning-after", false, true), ("2027-01-02T00:00", "4-over", false, false)] {
            try launchUpright(app, on: hinge, ["-date", date, "-tailnet", "(\"http://127.0.0.1:9\")"], until: looking)
            sleep(2)
            try hinge.shot("new-year-\(name)")
            XCTAssertEqual(seen("Fireworks"), fireworks, "\(name): fireworks")
            XCTAssertEqual(seen("Spent rockets"), rockets, "\(name): spent rockets")
        }
        let studio = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Studio'")).firstMatch
        try launchUpright(app, on: hinge, ["-date", "2027-01-01T00:00", "-tailnet", "(\"http://127.0.0.1:4173\")"], until: studio)
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "Fireworks").firstMatch.waitForNonExistence(timeout: 10), "trouble is never dressed up")
        XCTAssertFalse(seen("Spent rockets"))
        sleep(2)
        try hinge.shot("new-year-5-a-mac-needs-you")
    }

    private func openStudio(_ studio: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(studio.wait(for: \.isHittable, toEqual: true, timeout: 10))
        tapAboveTheBox(studio, in: app)
        XCTAssertTrue(app.buttons["Control Studio"].firstMatch.waitForExistence(timeout: 20), "Studio must be open before testing Back")
        XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
    }

    // On the cover, iOS 27.1 exposes the native Back button in a toolbar.
    private func navigationButtons(in app: XCUIApplication) -> XCUIElementQuery {
        let bars = [XCUIElement.ElementType.toolbar, .navigationBar].map(\.rawValue)
        return app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", bars)).buttons
    }

    private func namedBack(in app: XCUIApplication, _ visit: String) -> XCUIElement {
        let buttons = navigationButtons(in: app)
        let back = buttons.matching(NSPredicate(format: "label IN %@", ["Back", "Home", "Back to Home"])).element
        XCTAssertTrue(back.waitForExistence(timeout: 10), "\(visit): navigation labels: \(buttons.allElementsBoundByIndex.map(\.label))")
        XCTAssertEqual(buttons.count, 1, "\(visit): expected one Back button")
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(visit): Back must be tappable")
        print("\(visit): \(back.label)")
        return back
    }

    func testBackFromAMacOnTheShutPhone() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        let appearance = XCUIDevice.shared.appearance
        defer { XCUIDevice.shared.appearance = appearance }
        let control = app.buttons["Control Studio"].firstMatch
        func returnedHome(_ studio: XCUIElement, after action: String) {
            XCTAssertTrue(control.waitForNonExistence(timeout: 10))
            XCTAssertTrue(navigationButtons(in: app).firstMatch.waitForNonExistence(timeout: 10))
            XCTAssertTrue(studio.waitForExistence(timeout: 10))
            XCTAssertTrue(studio.wait(for: \.isHittable, toEqual: true, timeout: 10))
            print("Studio is tappable on the house after \(action)")
        }
        for (name, look, hour) in [("light", XCUIDevice.Appearance.light, "13"), ("dark", .dark, "21")] {
            XCUIDevice.shared.appearance = look
            let studio = try launchHouse(app, on: hinge, hour: hour)
            openStudio(studio, in: app)
            try hinge.shot("shut-mac-\(name)")
            let visit = "Shut Duo, iOS \(UIDevice.current.systemVersion), \(name)"
            namedBack(in: app, visit).tap()
            returnedHome(studio, after: "\(name) Back tap")
            try hinge.shot("shut-home-\(name)")

            openStudio(studio, in: app)
            _ = namedBack(in: app, "\(visit), swipe from the left edge")
            let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.005, dy: 0.5))
            edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
            returnedHome(studio, after: "\(name) edge swipe")
        }
    }

    /// Beside the house, the page behind the Mac you control or see full screen can't be found, and is back when you leave.
    func testNothingBehindIsFoundOnTheOpenPhone() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        let studio = try launchHouse(app, on: hinge, hour: "13")
        continueAfterFailure = true
        openStudio(studio, in: app)
        try open(hinge, until: app.buttons["Control Studio"].firstMatch)
        let page = ["Control Studio", "Full screen", "Restart Studio", "Ask about it", "Ask Housesitter"]
        func isBack(_ when: String) {
            for name in page { XCTAssertTrue(app.buttons[name].firstMatch.waitForExistence(timeout: 20), "\(name) is there \(when)") }
        }
        func isHidden(_ when: String) {
            sleep(2)
            for name in page + ["Back"] { XCTAssertFalse(app.buttons[name].firstMatch.exists, "VoiceOver finds \(name) behind the Mac \(when)") }
        }
        isBack("beside the house")

        app.buttons["Control Studio"].firstMatch.tap()
        let stop = app.buttons["Stop controlling"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 20))
        isHidden("you control")
        try hinge.shot("open-controlling")
        XCTAssertTrue(stop.exists && app.buttons["Keyboard"].firstMatch.exists, "what you control it with stays")
        stop.tap()
        isBack("once you stop")
        try hinge.shot("open-stopped")

        app.buttons["Full screen"].firstMatch.tap()
        let seen = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'The screen of Studio'")).firstMatch
        let close = app.buttons["Close full screen"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 20))
        isHidden("on the full screen")
        // The button hides itself after 4 s, and could go between finding it and tapping it. So let it go, then bring it back.
        XCTAssertTrue(close.waitForNonExistence(timeout: 15))
        seen.tap()
        XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 10))
        close.tap()
        isBack("once you leave the full screen")
    }

    func testBackWhileFoldingOnAMac() throws {
        let hinge = try shutDuo(), app = XCUIApplication()
        let studio = try launchHouse(app, on: hinge, hour: "13")
        let control = app.buttons["Control Studio"].firstMatch
        let buttons = navigationButtons(in: app)
        openStudio(studio, in: app)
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
        let cover = app.windows.firstMatch.frame.size
        let screen = app.images.matching(NSPredicate(format: "label BEGINSWITH 'The screen of Studio,'")).element
        XCTAssertTrue((cover.width > cover.height ? screen : control).waitForExistence(timeout: 20), "Studio stays selected on the cover")
        _ = namedBack(in: app, "Folded shut on Studio")
        try hinge.shot("folded-shut-mac")
        try halfOpen(hinge, app)
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        XCTAssertTrue(studio.waitForNonExistence(timeout: 10))
        XCTAssertTrue(buttons.element.wait(for: \.label, toEqual: original, timeout: 10), "the tabletop keeps its original Back label")
        print("Back on the tabletop with Studio, original label restored: \(original)")
    }
}

/// The same houses on the shut and the open Duo.
extension DuoTests {
    /// Open like a book the house stays, and only the Mac beside it becomes another: its window moves or fades into the next.
    func testTheMacBesideTheHouseMovesOnToTheNext() throws {
        // GitHub's Mac draws an open Duo about every 0.08 s, too slowly for the check to name a hard cut: it says it can't tell when it saw
        // no picture between the two Macs. A fade shows one, so it goes again from the start and fails when three films have none.
        for take in 1...3 {
            let hinge = try shutDuo(), app = XCUIApplication()
            app.launchEnvironment = OuroFeel.injectedRecorderEnvironment ?? [:]
            openStudio(try launchHouse(app, on: hinge, hour: "13"), in: app)
            try open(hinge, until: app.buttons["Ask Housesitter"].firstMatch)
            XCTAssertTrue(app.buttons["Control Studio"].firstMatch.waitForExistence(timeout: 20), "the Mac is beside the house")
            let garage = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Garage mini'")).firstMatch
            XCTAssertTrue(garage.waitForExistence(timeout: 20))
            scrollAboveTheBox(garage, in: app)
            sleep(3)
            let feel = OuroFeel(app), moved = feel.picturesMoveOn(for: 3) { garage.tap() }
            feel.expect(moved)
            XCTAssertTrue(app.buttons["Restart Garage mini"].firstMatch.waitForExistence(timeout: 20), "the other Mac didn't open, so nothing was checked")
            if moved.measures["too slow to tell"] == 0 { return }
            print("take \(take) had no picture between the two Macs")
        }
        XCTFail("no picture between the two Macs in three films: a hard cut, or a Mac too slow to film a fade")
    }

    // A house for each number of Macs, in its own test so that CI can share them between Macs (app.yml).
    func testAHouseOfOneOnTheFoldingPhone() throws { try foldTheHouse(4181, "one", ["All is well"]) }
    func testAHouseOfTwoOnTheFoldingPhone() throws { try foldTheHouse(4182, "two", ["All is well"]) }
    func testAHouseOfThreeOnTheFoldingPhone() throws {
        try foldTheHouse(4183, "three", ["Can’t reach Evangeline’s Mac mini", "Can’t reach\nEvangeline’s Mac mini"])
    }
    func testAHouseOfFiveOnTheFoldingPhone() throws { try foldTheHouse(4185, "five", ["3 Macs need a look"]) }

    /// By day and after dark, shut then open, once the gable says how its Macs are.
    private func foldTheHouse(_ port: Int, _ name: String, _ gables: [String]) throws {
        guard ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] != nil else { throw XCTSkip("Needs a Duo that folds: CI's Duo jobs run it.") }
        let hinge = try OuroDuoHinge(), app = XCUIApplication()
        continueAfterFailure = true // every picture is wanted
        for hour in ["13", "22"] {
            try hinge.set(.closed)
            app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour, "-kvms", "(\"http://127.0.0.1:\(port)\")"]
            app.launch()
            let ada = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Mac mini'")).firstMatch
            XCTAssertTrue(ada.waitForExistence(timeout: 40))
            try turnUpright(app, on: hinge)
            // One that can't be reached is called so after a while.
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label IN %@", gables)).firstMatch.waitForExistence(timeout: 30),
                          "the house has heard from its Macs before its picture")
            try hinge.shot("house-\(name)-\(hour)-shut")
            if port == 4182 { // both windows and both names, without a swipe
                let ask = app.buttons["Ask Housesitter"].firstMatch.frame
                for mac in ["Ada’s Mac mini", "Grace’s Mac mini"] {
                    let window = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", mac)).firstMatch.frame
                    XCTAssertTrue(window.height > 0 && window.minY >= 0 && window.maxY <= ask.minY, "\(mac) at \(window) is clear of the box at \(ask)")
                }
            }
            try hinge.set(.open)
            sleep(4)
            try hinge.shot("house-\(name)-\(hour)-open")
        }
    }
}
