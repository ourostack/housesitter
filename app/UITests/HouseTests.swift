import OuroFeel
import OuroFeelCore
import OuroHXTesting
import XCTest

/// Houses of one, two, three and five Macs (`house` in scripts/page-sample.py), as someone first sees them.
@MainActor final class HouseTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = true }

    private func house(_ port: Int, _ more: [String] = [], looked: Bool = true) {
        app.launchArguments = ["-fresh", "YES", "-looked", looked ? "YES" : "NO", "-kvms", "(\"http://127.0.0.1:\(port)\")"] + more
        app.launch()
    }

    private func button(_ name: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch }

    /// `lines` is how it says that where a name makes it too long for one line.
    private func says(_ words: String, lines: String? = nil) {
        let either = app.staticTexts.matching(NSPredicate(format: "label IN %@", [words, lines ?? words])).firstMatch
        XCTAssertTrue(either.waitForExistence(timeout: 40), "the gable says \(words)")
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    /// Whoever's Mac it is, however it is and however many there are, its window is as large as the next.
    private func same(_ names: [String]) {
        var sizes: [CGSize] = []
        for name in names {
            let window = button(name)
            guard window.waitForExistence(timeout: 20) else { XCTFail("no window for \(name)"); continue }
            sizes.append(window.frame.size)
            let label = window.label
            for part in label.components(separatedBy: ", ").dropFirst() { XCTAssertFalse(part.hasPrefix(String(name.prefix { $0 != "’" })), "\(label) says a name twice") }
        }
        for size in sizes { XCTAssertEqual(size.width, sizes[0].width, accuracy: 1, "\(names): \(sizes)") }
    }

    func testEveryMacHasTheSameWindow() {
        for hour in ["13", "22"] {
            house(4181, ["-hour", hour])
            says("All is well")
            same(["Ada’s Mac mini"])
            sleep(4)
            picture("one at \(hour)")

            house(4182, ["-hour", hour])
            says("All is well")
            same(["Ada’s Mac mini", "Grace’s Mac mini"])
            XCTAssertFalse(button("Ada’s old MacBook").exists, "no Housesitter, no window")
            sleep(4)
            picture("two at \(hour)")

            house(4183, ["-hour", hour])
            says("Can’t reach Evangeline’s Mac mini", lines: "Can’t reach\nEvangeline’s Mac mini")
            same(["Ada’s Mac mini", "Grace’s Mac mini", "Evangeline’s Mac mini"])
            sleep(4)
            picture("three at \(hour)")
            app.swipeUp()
            picture("three at \(hour), further down")

            house(4185, ["-hour", hour])
            says("3 Macs need a look")
            same(["Ada’s Mac mini", "Grace’s Mac mini", "Studio", "Attic Mac", "Kitchen iMac"])
            sleep(4)
            picture("five at \(hour)")
            app.swipeUp()
            picture("five at \(hour), further down")
            app.swipeUp()
            picture("five at \(hour), at the bottom")
        }
    }

    /// A Mac's page opened before its KVM has answered told its own owner that only the owner can see its screen (#1792).
    func testAMacNotHeardFromYetIsOnlyConnecting() async throws {
        func sample(_ what: String) async throws { _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/macs/\(what)")!) }
        func line(_ words: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", words)).firstMatch }
        for (port, who) in [(4181, "its owner"), (4187, "someone else")] {
            house(port, ["-hour", "13"])
            says("All is well")
            sleep(2)
            app.terminate()

            try await sample("hold")
            app.launchArguments = ["-looked", "YES", "-hour", "13", "-kvms", "(\"http://127.0.0.1:\(port)\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
            app.launch()
            XCTAssertTrue(button("Ada’s Mac mini").waitForExistence(timeout: 30), "it remembers the Mac")
            button("Ada’s Mac mini").tap()
            // Coming back starts its patience over, so a slow simulator still sees it connecting.
            XCUIDevice.shared.press(.home)
            app.activate()
            XCTAssertTrue(app.staticTexts["Ada’s Mac mini"].firstMatch.waitForExistence(timeout: 10))
            XCTAssertFalse(line("owner").exists || line("who owns").exists, "nothing about who may see it, to \(who)")
            XCTAssertTrue(line("Connecting… Last known: awake").exists, "it says what it knows, to \(who)")
            picture("not heard from yet, to \(who)")

            let theirs = app.buttons["Control Ada’s Mac mini"].firstMatch, answered = port == 4181 ? theirs : line("You can check on this Mac here")
            let feel = OuroFeel(app)
            let known = feel.record(feel.saysOnlyWhatItKnows(when: "a remembered Mac, to \(who)") {
                XCTAssertTrue(line("Connecting… Last known: awake").exists, "still not heard from as the answer comes, to \(who)")
                _ = try? Data(contentsOf: URL(string: "http://127.0.0.1:4173/sample/macs/go")!)
                return answered.waitForExistence(timeout: 30)
            }, name: "says only what it knows, to \(who)")
            // What it finds is for whoever reads the report, but it has to have looked.
            XCTAssertFalse(known.findings.contains(where: \.unchecked), known.text)
            XCTAssertTrue(answered.exists, "it says what \(who) can do")
            XCTAssertEqual(theirs.exists, port == 4181)
            if port == 4181 { XCTAssertFalse(line("owner").exists || line("who owns").exists) }
            XCTAssertFalse(line("Connecting").exists)
            sleep(2)
            picture("heard from, to \(who)")
        }
    }

    override func tearDown() async throws { _ = try? await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/macs/go")!) }

    func testExistingMacsHaveOneRecognizableCaptionEach() {
        house(4184, ["-hour", "13", "-tailnet", "()"])
        says("All is well")
        let names = ["Birch’s Mac mini", "Birchwood’s Mac mini"]
        same(names)
        for name in names {
            let window = button(name)
            XCTAssertEqual(window.label, name)
            print("Existing Mac: \(window.label) \(window.frame)")
        }
        XCTAssertEqual(button(names[0]).frame.height, button(names[1]).frame.height, accuracy: 1)
        XCTAssertFalse(button("birch-mini").exists || button("birchwood-mini").exists)
        picture("existing Macs after ordinary check-in")
        button(names[0]).tap()
        XCTAssertTrue(app.buttons["Control \(names[0])"].firstMatch.waitForExistence(timeout: 15))
    }

    /// Without a window, a Mac in trouble is still named, with what is wrong, and opens.
    func testTroubleOnAMacWithoutAWindowIsStillTold() {
        house(4185, ["-hour", "13"], looked: false)
        says("3 Macs need a look")
        let ask = button("Ask Housesitter"), frozen = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Frozen since")).firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 20))
        XCTAssertTrue(frozen.waitForExistence(timeout: 20), "the frozen Mac's state is present")
        XCTAssertTrue(frozen.isHittable)
        XCTAssertLessThanOrEqual(frozen.frame.maxY, ask.frame.minY, "the state stays above Ask Housesitter")
        let hint = app.staticTexts["Tap a Mac to see its details. Looking won’t disturb it."].firstMatch
        XCTAssertTrue(hint.waitForExistence(timeout: 20))
        XCTAssertTrue(button("Studio").waitForExistence(timeout: 20), "a window is shown too")
        let note = button("Ada’s old MacBook")
        XCTAssertTrue(note.waitForExistence(timeout: 20))
        XCTAssertTrue(note.label.contains("Needs a look") && note.label.contains("Disk 3 GB free"), note.label)
        picture("first look at a mixed house")
        note.tap()
        XCTAssertTrue(app.staticTexts["Disk 3 GB free, below 20 GB."].firstMatch.waitForExistence(timeout: 20))
        XCTAssertFalse(hint.exists)
        picture("a Mac without a window")
    }

    func testAMacsStateStaysAboveAskWithTheLargestText() {
        house(4185, ["-hour", "13", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"], looked: false)
        says("3 Macs need a look")
        let ask = button("Ask Housesitter"), frozen = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Frozen since")).firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 20))
        XCTAssertTrue(frozen.waitForExistence(timeout: 20))
        for _ in 0..<8 where !frozen.isHittable || frozen.frame.maxY > ask.frame.minY { app.swipeUp() }
        XCTAssertTrue(frozen.isHittable, "the Mac's state can be read with the largest text")
        XCTAssertLessThanOrEqual(frozen.frame.maxY, ask.frame.minY, "the state is not hidden behind Ask Housesitter")
        picture("the Mac's state above Ask with the largest text")
    }

    func testAnEmptyHousesitterIsNamedButNotCountedAsAMacNeedingALook() {
      for size in [[], ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]] {
        house(4193, ["-hour", "13"] + size, looked: false)
        says("3 Macs need a look")
        let empty = button("A box without a Mac")
        for _ in 0..<8 where !empty.isHittable { app.swipeUp() }
        XCTAssertTrue(empty.waitForExistence(timeout: 20))
        XCTAssertTrue(empty.label.localizedCaseInsensitiveContains("no Mac connected"), empty.label)
        empty.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not another Mac'")).firstMatch.waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["Control A box without a Mac"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Restart A box without a Mac"].firstMatch.exists)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
        readWholeRecord(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not another Mac'")).firstMatch, in: app, above: app.buttons["Ask about it"].firstMatch, named: "standalone empty-box setup in portrait")
        picture("an empty box, not a Mac fault")
        for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
            XCUIDevice.shared.orientation = orientation
            let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not another Mac'")).firstMatch
            XCTAssertTrue(explanation.waitForExistence(timeout: 20))
            for _ in 0..<4 where !explanation.isHittable { app.swipeUp() }
            XCTAssertTrue(explanation.isHittable, "empty-box guidance remains in landscape")
            readWholeRecord(explanation, in: app, above: app.buttons["Ask about it"].firstMatch, named: "standalone empty-box setup in \(orientation)")
            XCTAssertFalse(app.buttons["Control A box without a Mac"].firstMatch.exists)
            XCTAssertFalse(app.buttons["Restart A box without a Mac"].firstMatch.exists)
            XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
            picture("an empty box in \(orientation)")
        }
        XCUIDevice.shared.orientation = .portrait
      }
    }

    func testAnEmptyBoxKeepsItsSetupStateWhenUnreachable() async throws {
      addTeardownBlock {
          await MainActor.run { XCUIDevice.shared.orientation = .portrait }
          _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/macs/go")!)
      }
      for (port, kind) in [(4194, "current"), (4193, "legacy standalone")] {
        for (name, size) in [("ordinary text", []), ("largest text", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
          house(port, ["-hour", "13"] + size)
          let feel = OuroFeel(app)
          says(port == 4194 ? "No Mac connected yet" : "3 Macs need a look")
          picture("connected \(kind) empty-box count on Home, \(name)")
          let empty = button("A box without a Mac")
          XCTAssertTrue(empty.waitForExistence(timeout: 20))
          for _ in 0..<8 where !empty.isHittable { app.swipeUp() }
          XCTAssertTrue(empty.isHittable)
          empty.tap()
          XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not another Mac'")).firstMatch.waitForExistence(timeout: 20))
          XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Control ' OR label BEGINSWITH 'Restart '")).firstMatch.exists)
          XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
          let setup = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'not another Mac'")).firstMatch
          readWholeRecord(setup, in: app, above: app.buttons["Ask about it"].firstMatch, named: "connected \(kind) empty-box setup in portrait, \(name)")
          feel.look().forEach { feel.expect($0) }
          picture("connected \(kind) empty box has setup, not Mac controls, \(name)")
          for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
              XCUIDevice.shared.orientation = orientation
              XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Control ' OR label BEGINSWITH 'Restart '")).firstMatch.exists)
              XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
              readWholeRecord(setup, in: app, above: app.buttons["Ask about it"].firstMatch, named: "connected \(kind) empty-box setup in \(orientation), \(name)")
              feel.look().forEach { feel.expect($0) }
              picture("connected \(kind) empty box in \(orientation), \(name)")
          }
          XCUIDevice.shared.orientation = .portrait
          app.terminate()
          _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/macs/hold")!)
          app.launchArguments = ["-looked", "YES", "-hour", "13", "-patience", "1", "-kvms", "(\"http://127.0.0.1:\(port)\")", "-tailnet", "(\"http://127.0.0.1:9\")"] + size
          app.launch()
          let lost = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'This phone hasn’t reached a box beside your Macs' OR label CONTAINS 'Turn on Tailscale on this phone'")).firstMatch
          XCTAssertTrue(lost.waitForExistence(timeout: 30))
          readWholeRecord(lost, in: app, above: app.buttons["Ask Housesitter"].firstMatch, named: "unreachable \(kind) empty-box Home terminal status, \(name)")
          picture("unreachable \(kind) empty-box Home, \(name)")
          XCTAssertTrue(empty.waitForExistence(timeout: 30))
          for _ in 0..<8 where !empty.isHittable { app.swipeUp() }
          XCTAssertTrue(empty.isHittable)
          picture("unreachable \(kind) empty-box window on Home, \(name)")
          empty.tap()
          let last = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Last known: No Mac connected'")).firstMatch
          XCTAssertTrue(last.waitForExistence(timeout: 30))
          XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Control ' OR label BEGINSWITH 'Restart '")).firstMatch.exists)
          XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
          readWholeRecord(last, in: app, above: app.buttons["Ask about it"].firstMatch, named: "unreachable \(kind) empty-box setup in portrait, \(name)")
          let unreachable = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Can’t reach it right now'")).firstMatch
          readWholeRecord(unreachable, in: app, above: app.buttons["Ask about it"].firstMatch, named: "unreachable \(kind) empty-box terminal status in portrait, \(name)")
          feel.look().forEach { feel.expect($0) }
          picture("unreachable \(kind) empty box keeps last known setup state, \(name)")
          for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
              XCUIDevice.shared.orientation = orientation
              XCTAssertTrue(last.exists)
              XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Control ' OR label BEGINSWITH 'Restart '")).firstMatch.exists)
              XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'No Mac yet'")).firstMatch.exists)
              readWholeRecord(last, in: app, above: app.buttons["Ask about it"].firstMatch, named: "unreachable \(kind) empty-box setup in \(orientation), \(name)")
              readWholeRecord(unreachable, in: app, above: app.buttons["Ask about it"].firstMatch, named: "unreachable \(kind) empty-box terminal status in \(orientation), \(name)")
              feel.look().forEach { feel.expect($0) }
              picture("unreachable \(kind) empty box in \(orientation), \(name)")
          }
          XCUIDevice.shared.orientation = .portrait
          _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/macs/go")!)
        }
      }
    }

    /// What you would see at midnight on New Year's Eve with every Mac well: the show over the house, and it goes on.
    func testFireworksAtMidnightWithEveryMacWell() {
        house(4182, ["-date", "2027-01-01T00:00"])
        says("All is well")
        same(["Ada’s Mac mini", "Grace’s Mac mini"])
        let fireworks = app.descendants(matching: .any).matching(identifier: "Fireworks").firstMatch
        XCTAssertTrue(fireworks.waitForExistence(timeout: 10), "fireworks with every Mac well")
        sleep(8)
        XCTAssertTrue(fireworks.exists, "still there once every Mac has answered")
        says("All is well")
        picture("two at midnight on new year's eve")
    }

    /// Trouble is never dressed up, and a plug that is off is trouble too, even while its Mac says it is well.
    func testNoFireworksWhileAPlugIsOff() {
        house(4186, ["-date", "2027-01-01T00:00"])
        says("Grace’s Mac mini: its plug is off", lines: "Look in on\nGrace’s Mac mini")
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "Fireworks").firstMatch.waitForNonExistence(timeout: 10), "fireworks over a Mac whose plug is off")
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "Spent rockets").firstMatch.exists)
        picture("a plug is off at midnight on new year's eve")
    }

    /// A phone kept dark by day has a dark sky, without a moon.
    func testADarkPhoneByDay() {
        house(4182, ["-hour", "9", "-dark", "YES"])
        says("All is well")
        sleep(4)
        picture("two at 9, on a dark phone")
    }
}
