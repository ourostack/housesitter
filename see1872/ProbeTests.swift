import XCTest

/// Someone using the chat and the house, on whichever build this app is. It records what is there; only a broken set-up fails it.
@MainActor final class ProbeTests: XCTestCase {
    private let sample = "http://127.0.0.1:4173"
    private let app = XCUIApplication()
    private let ask = "Ask Housesitter"

    override func setUp() async throws {
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
        XCUIDevice.shared.appearance = .light
    }
    override func tearDown() async throws { get("/sample/chat/new"); XCUIDevice.shared.appearance = .light }

    // MARK: helpers
    private func seen(_ what: String) { print("SEEN \(name) | \(what)") }
    @discardableResult private func get(_ path: String) -> String { (try? String(contentsOf: URL(string: sample + path)!, encoding: .utf8)) ?? "FAILED" }
    private func text(_ t: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", t)).element(boundBy: 0) }
    private func button(_ t: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label CONTAINS %@", t)).element(boundBy: 0) }
    private var more: XCUIElement { app.buttons["Show earlier messages"].firstMatch }
    private var jump: XCUIElement { app.buttons["Jump to latest"].firstMatch }
    private var words: XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", [XCUIElement.ElementType.textView, .textField].map(\.rawValue))).firstMatch
    }
    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }
    private func launch(port: Int = 4173, looked: Bool = true, _ extra: [String] = []) {
        app.launchArguments = ["-fresh", "YES", "-looked", looked ? "YES" : "NO", "-hour", "13", "-kvms", "(\"http://127.0.0.1:\(port)\")"] + extra
        app.launch()
    }
    private func openChat(_ size: String = "264", _ extra: [String] = []) {
        get("/sample/chat/\(size)")
        launch(extra)
        XCTAssertTrue(app.buttons[ask].firstMatch.waitForExistence(timeout: 60)); app.buttons[ask].firstMatch.tap()
        XCTAssertTrue(app.navigationBars.staticTexts["Housesitter"].firstMatch.waitForExistence(timeout: 30))
        if size == "264" { XCTAssertTrue(more.waitForExistence(timeout: 60)) }
        sleep(2)
    }
    /// The lightest pixel in the title's box against the darkest, as WCAG counts it. White on white is about 1.
    private func contrast() -> Double {
        let title = app.navigationBars.staticTexts["Housesitter"].firstMatch
        guard title.exists else { return -1 }
        let frame = title.frame, image = XCUIScreen.main.screenshot().image
        guard let part = image.cgImage?.cropping(to: frame.applying(CGAffineTransform(scaleX: image.scale, y: image.scale))) else { return -1 }
        var bytes = [UInt8](repeating: 0, count: part.width * part.height * 4)
        let drawn = CGContext(data: &bytes, width: part.width, height: part.height, bitsPerComponent: 8, bytesPerRow: part.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        drawn?.draw(part, in: CGRect(x: 0, y: 0, width: part.width, height: part.height))
        func light(_ byte: UInt8) -> Double { let c = Double(byte) / 255; return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        let all = stride(from: 0, to: bytes.count, by: 4).map { 0.2126 * light(bytes[$0]) + 0.7152 * light(bytes[$0 + 1]) + 0.0722 * light(bytes[$0 + 2]) }
        return ((all.max() ?? 0) + 0.05) / ((all.min() ?? 0) + 0.05)
    }
    private func title(_ what: String, always: Bool = false) {
        let c = contrast()
        seen("title \(what): \(String(format: "%.2f", c)):1 \(c < 4.5 ? "UNREADABLE" : "ok")")
        if always || c < 4.5 { picture("title " + what) }
    }
    private func drag(_ by: CGFloat) {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: by)), withVelocity: .slow, thenHoldForDuration: 0.3)
        sleep(1)
    }
    /// Every line of the chat or house that a slow Housesitter, or the hint, could be saying.
    private func lines() -> [String] {
        let keys = ["slow to answer", "Still", "Waiting for", "Getting your", "checking", "Tap a", "disturb", "isn’t answering", "Can’t reach", "Working on it", "working on it", "Sending"]
        return app.staticTexts.allElementsBoundByIndex.compactMap { $0.exists ? $0.label : nil }.filter { l in keys.contains { l.contains($0) } && l.count < 200 }
    }

    // MARK: #1848
    /// As reported, three times: scroll up a little, 20 answers at once, look 15 seconds later. Then jump to the newest.
    func test1TitleAfterTwentyArrive() {
        for round in 1...3 {
            openChat()
            for _ in 0..<3 { app.swipeDown(velocity: .slow) }
            title("round \(round) before arrivals")
            get("/sample/arrive/20"); sleep(15)
            seen("round \(round): newest on screen by itself \(text("Arrival number 20.").exists && text("Arrival number 20.").isHittable), jump button \(jump.exists)")
            title("round \(round) 15 s after 20 arrive", always: true)
            if jump.exists { jump.tap(); sleep(2) }
            title("round \(round) at the newest", always: round == 1)
        }
    }

    /// One answer, then a few more, at the end and while reading back.
    func test2TitleOtherArrivals() {
        openChat()
        get("/sample/arrive/1"); sleep(10); title("one arrives at the end", always: true)
        for _ in 0..<2 { app.swipeDown(velocity: .slow) }
        get("/sample/arrive/1"); sleep(10); title("one arrives reading back")
        get("/sample/arrive/5"); sleep(10); title("five arrive reading back")
        for _ in 0..<12 where !more.isHittable { app.swipeDown(velocity: .slow) }
        if more.isHittable { more.tap(); sleep(2); title("earlier messages opened") }
        get("/sample/arrive/20"); sleep(12); title("20 arrive in earlier messages", always: true)
    }

    private func scroll(_ what: String) {
        var bad = 0
        for step in 0..<18 {
            if step > 0 { drag(70) }
            let c = contrast(); if c < 4.5 { bad += 1; if bad == 1 { picture("title \(what) step \(step)") } }
            seen("title \(what) step \(step): \(String(format: "%.2f", c)) \(c < 4.5 ? "UNREADABLE" : "ok")")
        }
        seen("title \(what): unreadable at \(bad) of 18 places"); picture("title \(what) last")
    }
    /// Every sort of message passing behind the bar, by light and in the dark.
    func test3TitleOverEveryMessageLight() { openChat(); scroll("scrolling light") }
    func test4TitleOverEveryMessageDark() { XCUIDevice.shared.appearance = .dark; openChat("264", ["-dark", "YES"]); scroll("scrolling dark") }

    /// The phone turns dark or light with the chat open, at each place; leaving and coming back; the keyboard; sending.
    func test5TitleAsThePhoneChanges() {
        openChat()
        for place in 0..<5 {
            for _ in 0..<(place == 0 ? 0 : 3) { drag(70) }
            XCUIDevice.shared.appearance = .dark; sleep(3); title("place \(place) turned dark", always: place == 2)
            XCUIDevice.shared.appearance = .light; sleep(3); title("place \(place) turned light again", always: place == 2)
            XCUIDevice.shared.press(.home); sleep(3); app.activate(); sleep(3); title("place \(place) back from home")
        }
        words.tap(); sleep(2); title("keyboard up")
        words.typeText("thanks"); app.buttons["Send"].firstMatch.tap(); sleep(3)
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 3) { no.tap() }
        title("just sent", always: true); sleep(15); title("answered")
        app.buttons["Close"].firstMatch.tap(); sleep(2); app.buttons[ask].firstMatch.tap(); sleep(4); title("closed and opened again")
    }
    func test6TitleBiggestLetters() { openChat("264", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]); scroll("biggest letters") }

    // MARK: #1825, the chat line
    private func watch(_ what: String, seconds: Int = 26) {
        var last: [String]? = nil, shot = false
        let start = ProcessInfo.processInfo.systemUptime
        while ProcessInfo.processInfo.systemUptime - start < Double(seconds) {
            let now = lines(), at = Int(ProcessInfo.processInfo.systemUptime - start)
            if now != last { seen("\(what) at \(at) s: \(now)"); last = now }
            if at >= 6, !shot { picture(what); shot = true }
            usleep(500_000)
        }
        picture(what + " after")
    }
    func test7SlowNothingYet() {
        get("/sample/chat/8"); launch(); XCTAssertTrue(app.buttons[ask].firstMatch.waitForExistence(timeout: 60))
        get("/sample/busy"); app.buttons[ask].firstMatch.tap(); watch("slow chat, nothing yet")
    }
    func test8SlowWithAConversation() {
        openChat("8"); app.buttons["Close"].firstMatch.tap(); sleep(2)
        get("/sample/busy"); app.buttons[ask].firstMatch.tap(); watch("slow chat, answers already there")
    }
    func test9SlowWhileOpenAndSending() {
        openChat("8")
        get("/sample/busy"); watch("slow chat, left open", seconds: 26)
        get("/sample/busy"); words.tap(); words.typeText("is the build stuck"); app.buttons["Send"].firstMatch.tap()
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"].firstMatch
        if no.waitForExistence(timeout: 2) { no.tap() }
        watch("slow chat, just sent")
    }

    // MARK: #1825, the line above the Macs
    /// What stands under the line, and whether tapping each one shows its details without reaching for its keyboard and mouse.
    private func house(_ port: Int, _ macs: [String]) {
        for mac in macs {
            launch(port: port, looked: false)
            let there = button(mac).waitForExistence(timeout: 40)
            sleep(3)
            if mac == macs[0] { seen("house \(port): \(lines())"); picture("house \(port)"); app.swipeUp(); sleep(1); picture("house \(port) lower"); app.swipeDown(); sleep(1) }
            guard there else { seen("house \(port): no \(mac)"); continue }
            let hint = text("Tap a").exists, before = get("/sample/hands")
            for _ in 0..<5 where !button(mac).isHittable { app.swipeUp(velocity: .slow) }
            let label = button(mac).label; button(mac).tap(); sleep(5)
            seen("house \(port): line there \(hint); tapped '\(label)'; now in \(app.navigationBars.allElementsBoundByIndex.map(\.identifier)); line gone \(!text("Tap a").exists); hands before \(before) after \(get("/sample/hands"))")
            picture("house \(port) tapped \(mac)")
        }
    }
    func testAHouseWithACard() { house(4185, ["Ada’s Mac mini", "Studio", "Attic Mac", "Kitchen iMac", "Ada’s old MacBook"]) }
    func testBHouseOneUnreachable() { house(4183, ["Ada’s Mac mini", "Evangeline’s Mac mini"]) }
    func testCHouseOfOne() { house(4181, ["Ada’s Mac mini"]) }
    func testDHouseOfAGuest() { house(4187, ["Ada’s Mac mini"]) }
    func testETheSampleHouse() { house(4173, ["Studio", "Garage mini"]) }
}
