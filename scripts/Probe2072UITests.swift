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
        app.launch()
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

    private func firstFrozenHouse() -> XCUIElement {
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS[c] %@", "Studio", "Frozen since")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 40))
        return row
    }

    func testEmptyHouseCountsOnlyMacs() {
        launch(4193)
        _ = firstFrozenHouse()
        capture("2072-empty-house-first-window")
        _ = text("3 Macs need a look", timeout: 5)
        let empty = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "New Housesitter")).firstMatch
        let ask = app.buttons["Ask Housesitter"].firstMatch
        for _ in 0..<8 where !empty.isHittable || empty.frame.midY >= ask.frame.minY { dragAboveAsk(empty) }
        capture("2072-empty-house-last-row")
        XCTAssertTrue(empty.exists)
        XCTAssertTrue(empty.label.localizedCaseInsensitiveContains("no Mac yet"))
    }

    func testFirstStatusIsNotBehindAsk() {
        launch(4193)
        let frozen = firstFrozenHouse()
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        capture("2072-ordinary-first-status")
        XCTAssertTrue(frozen.isHittable)
        XCTAssertLessThanOrEqual(frozen.frame.maxY, ask.frame.minY)
    }

    func testLargestTextCanReadStatusAboveAsk() {
        launch(4193, extra: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let frozen = firstFrozenHouse()
        let ask = app.buttons["Ask Housesitter"].firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 40))
        capture("2072-largest-first-window")
        for _ in 0..<8 where !frozen.isHittable || frozen.frame.maxY > ask.frame.minY { dragAboveAsk(frozen) }
        capture("2072-largest-readable-status")
        XCTAssertTrue(frozen.isHittable)
        XCTAssertLessThanOrEqual(frozen.frame.maxY, ask.frame.minY)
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
        _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/chat/new")!)
        launch(4173)
        _ = text("Kitchen iMac with a rather long name")
        let studio = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Studio")).firstMatch
        tapAboveAsk(studio)
        let back = app.navigationBars.buttons.firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 20))
        back.tap()
        XCTAssertFalse(app.buttons["Get told when a Mac needs you"].exists)
        text("Ask Housesitter").tap()
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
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
