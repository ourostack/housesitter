import XCTest

@MainActor final class Probe2072UITests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws {
        continueAfterFailure = false
    }

    override func tearDown() async throws {
        capture("2072-final-full-window-\(name)")
        app.terminate()
    }

    private func launch(_ port: Int?, extra: [String] = []) {
        app.launchArguments = ["-fresh", "YES", "-hour", "13"] + extra
        if !extra.contains("-looked") {
            app.launchArguments += ["-looked", "NO"]
        }
        if let port {
            app.launchArguments += ["-kvms", "(\"http://127.0.0.1:\(port)\")"]
        }
        print("PROBE2072 launch arguments: \(app.launchArguments)")
        app.launch()
        capture("2072-cold-first-captured-window")
    }

    private func text(_ words: String, timeout: TimeInterval = 40) -> XCUIElement {
        let item = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: timeout), words)
        return item
    }

    private func capture(_ name: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "\(name)-accessibility"
        tree.lifetime = .keepAlways
        add(tree)
    }

    private func tapAboveAsk(_ item: XCUIElement) {
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 40))
        for _ in 0..<8 where !item.isHittable || (ask.exists && item.frame.midY >= ask.frame.minY) {
            dragAboveAsk(item)
        }
        XCTAssertTrue(item.isHittable)
        if ask.exists { XCTAssertLessThan(item.frame.midY, ask.frame.minY) }
        item.tap()
    }

    private func dragAboveAsk(_ item: XCUIElement) {
        let ask = app.buttons["Ask Housesitter"].firstMatch
        let window = app.windows.firstMatch
        let from = ask.frame.minY - 20
        let distance = min(max(item.frame.midY - ask.frame.minY / 2, 120), from - 60)
        let finger = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: item.frame.midX - window.frame.minX, dy: from - window.frame.minY))
        finger.press(forDuration: 0.05, thenDragTo: finger.withOffset(CGVector(dx: 0, dy: -distance)), withVelocity: .default, thenHoldForDuration: 0.3)
    }

    private func frozenRow(_ name: String) -> XCUIElement {
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS[c] %@", name, "Frozen since")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 40))
        return row
    }

    private func frozenCaption(in row: XCUIElement) -> XCUIElement {
        let caption = row.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Frozen since")).firstMatch
        XCTAssertTrue(caption.waitForExistence(timeout: 20))
        return caption
    }

    private func recordBounds(_ stage: String, caption: XCUIElement, ask: XCUIElement) {
        print("PROBE2072 \(stage): \(caption.label) bounds=\(caption.frame), Ask=\(ask.frame), hittable=\(caption.isHittable)")
        capture(stage)
    }

    private func assertReadable(_ caption: XCUIElement, above ask: XCUIElement) {
        XCTAssertFalse(caption.frame.isEmpty, "No painted status bounds")
        XCTAssertTrue(app.windows.firstMatch.frame.contains(caption.frame), "Status is outside the window: \(caption.frame)")
        XCTAssertLessThanOrEqual(caption.frame.maxY, ask.frame.minY, "Status \(caption.frame) is behind Ask \(ask.frame)")
    }

    private func assertInitialCaptionsClear(_ stage: String, above ask: XCUIElement) {
        let captions = app.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@ OR label IN %@",
            argumentArray: ["Frozen since", ["Off", "Needs a look", "No Mac yet"]]
        )).allElementsBoundByIndex
        XCTAssertFalse(captions.isEmpty, "No Mac status captions to inspect")
        XCTAssertTrue(captions.contains { !$0.frame.isEmpty }, "No painted status bounds available")
        for caption in captions {
            print("PROBE2072 \(stage): \(caption.label) bounds=\(caption.frame), Ask=\(ask.frame), overlap=\(caption.frame.intersects(ask.frame))")
        }
        capture(stage)
        let covered = captions.filter { $0.frame.intersects(ask.frame) }
        XCTAssertTrue(covered.isEmpty, "Initial captions behind Ask: \(covered.map { "\($0.label) \($0.frame)" }.joined(separator: "; ")); inspect \(stage)")
    }

    func testEmptyHouseCountsOnlyMacs() {
        launch(4173)
        _ = frozenRow("Garage mini")
        let count = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "[0-9]+ Macs need a look")).firstMatch
        XCTAssertTrue(count.waitForExistence(timeout: 20))
        capture("2072-empty-house-first-window")
        print("PROBE2072 actual Mac count: \(count.label)")
        XCTAssertEqual(count.label, "3 Macs need a look")
        let empty = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "New Housesitter")).firstMatch
        let caption = empty.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "No Mac yet")).firstMatch
        XCTAssertTrue(caption.waitForExistence(timeout: 20))
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        for _ in 0..<8 where caption.frame.maxY > ask.frame.minY { dragAboveAsk(caption) }
        recordBounds("2072-empty-house-last-row", caption: caption, ask: ask)
        assertReadable(caption, above: ask)
        XCTAssertTrue(empty.exists)
        XCTAssertTrue(empty.label.localizedCaseInsensitiveContains("no Mac yet"))
    }

    func testFirstStatusIsNotBehindAsk() {
        launch(4173)
        let caption = frozenCaption(in: frozenRow("Garage mini"))
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        recordBounds("2072-ordinary-first-status", caption: caption, ask: ask)
        assertReadable(caption, above: ask)
    }

    func testLargestInitialCaptionsAreNotBehindAsk() {
        launch(4173, extra: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        _ = frozenRow("Garage mini")
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        assertInitialCaptionsClear("2072-largest-initial-caption-bounds", above: ask)
    }

    func testLargestTextCanReadStatusAboveAsk() {
        launch(4173, extra: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let caption = frozenCaption(in: frozenRow("Garage mini"))
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        recordBounds("2072-largest-first-window", caption: caption, ask: ask)
        for _ in 0..<8 where caption.frame.maxY > ask.frame.minY { dragAboveAsk(caption) }
        recordBounds("2072-largest-readable-status", caption: caption, ask: ask)
        assertReadable(caption, above: ask)
    }

    func testMixedHouseCaptionsAreNotBehindAsk() {
        launch(4193)
        _ = frozenRow("Studio")
        XCTAssertTrue(app.staticTexts["Attic"].firstMatch.waitForExistence(timeout: 20), "The alternate HTTP fixture must be running, not the built-in house")
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        assertInitialCaptionsClear("2072-mixed-house-initial-caption-bounds", above: ask)
    }

    func testNoTailscaleGuidanceExplainsInstallationAndKVM() {
        launch(nil, extra: ["-tailnet", "()"])
        _ = text("Tailscale")
        capture("2072-no-tailscale-first-window")
        _ = text("Tailscale isn’t on this phone", timeout: 5)
        _ = text("same network as your Mac’s KVM", timeout: 5)
        _ = text("Housesitter must be running on that KVM", timeout: 5)
        XCTAssertTrue(app.buttons["Open Tailscale"].firstMatch.exists)
        XCTAssertFalse(app.textFields.firstMatch.exists)
    }

    func testRecordedWaitAndMissingOwnerRemainDifferent() {
        launch(4173, extra: ["-looked", "YES"])
        let wanted = text("What you asked for")
        let ask = app.buttons["Ask Housesitter"].firstMatch
        for _ in 0..<8 where !wanted.isHittable || (ask.exists && wanted.frame.midY >= ask.frame.minY) { app.swipeUp() }
        wanted.tap()
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Prepare a garden open day")).firstMatch
        for _ in 0..<8 where !row.isHittable { app.swipeUp() }
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        row.tap()
        capture("2072-recorded-wait-part-full-window")
        let known = text("Waiting: a review of the invitation", timeout: 5)
        XCTAssertTrue(known.label.contains("Since"))
        XCTAssertFalse(known.label.contains("Start time not recorded"))
        _ = text("No one is listed for this", timeout: 5)
        _ = text("Waiting: a person to confirm the date. Start time not recorded", timeout: 5)
        let ready = text("Wait ended: the sample review finished", timeout: 5)
        for _ in 0..<4 where !ready.isHittable { app.swipeUp() }
        capture("2072-ended-dependency-full-window")
        XCTAssertTrue(ready.isHittable)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Waiting: the sample review")).firstMatch.exists)
    }

    func testFirstAnswerIsNotInterruptedByNotifications() async throws {
        try await answerOnFirstUse(visitMac: true)
    }

    func testQuestionOnFirstUseWithoutVisitingAMac() async throws {
        try await answerOnFirstUse(visitMac: false)
    }

    private func answerOnFirstUse(visitMac: Bool) async throws {
        let (_, response) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/chat/new")!)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "The fictional chat must reset before first use")
        launch(4173)
        _ = text("Kitchen iMac with a rather long name")
        if visitMac {
            let studio = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Studio")).firstMatch
            tapAboveAsk(studio)
            let back = app.navigationBars.buttons.firstMatch
            XCTAssertTrue(back.waitForExistence(timeout: 20))
            back.tap()
        }
        print("PROBE2072 before question: visitedMac=\(visitMac), notificationOfferExists=\(app.buttons["Get told when a Mac needs you"].exists)")
        text("Ask Housesitter").tap()
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Studio froze at 9:16")).firstMatch.exists, "No prior answer may make this look like first use")
        capture("2072-before-first-question")
        field.tap()
        field.typeText("How is it?")
        app.buttons["Send"].firstMatch.tap()
        let permission = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        let interrupted = permission.waitForExistence(timeout: 5)
        capture("2072-first-answer-and-permission-state")
        XCTAssertFalse(interrupted, "The first answer must not be covered by the system notification question")
        let answer = text("Studio froze at 9:16", timeout: 20)
        XCTAssertTrue(answer.isHittable)
        capture("2072-visible-first-answer-full-window")
        app.buttons["Close"].firstMatch.tap()
        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        for _ in 0..<8 where !offer.isHittable { app.swipeUp() }
        capture("2072-after-visible-answer-notification-offer")
        XCTAssertTrue(offer.exists)
        _ = text("Mac alerts, answers, and requests for your OK, even when you leave the app.", timeout: 5)
    }
}
