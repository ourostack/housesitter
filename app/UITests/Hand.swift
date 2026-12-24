import XCTest

/// Does what someone asks, one line at a time, and shows them the screen after each: `N.do` in, `N.png` and `N.txt` out.
@MainActor final class Hand: XCTestCase {
    func testHand() throws {
        let env = ProcessInfo.processInfo.environment, dir = URL(filePath: env["HAND"]!)
        let app = XCUIApplication(), board = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        app.launchArguments = ["-hour", env["HOUR"] ?? "13", "-fresh", "YES", "-kvms", "(\"http://127.0.0.1:\(env["PORT"]!)\")"]
        if env["BIG"] == "1" { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
        app.launch()
        continueAfterFailure = true
        var n = 0, lines: [String] = []

        func kind(_ type: XCUIElement.ElementType) -> String {
            switch type {
            case .button: "button"
            case .staticText: "text"
            case .textField, .textView: "field"
            case .image: "picture"
            case .key: "key"
            default: "thing"
            }
        }
        func walk(_ e: any XCUIElementSnapshot) {
            if !e.label.isEmpty, e.elementType != .application, e.elementType != .window {
                lines.append("\(kind(e.elementType)) | \(e.label) | \(e.value.map { "\($0)" } ?? "") | \(Int(e.frame.midX)), \(Int(e.frame.midY))\(e.isEnabled ? "" : " | off")")
            }
            e.children.forEach(walk)
        }
        func show(_ said: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appending(path: "\(n).png"))
            lines = [said, "", "What is on the screen (kind | name | value | x, y in points):"]
            if let top = try? app.snapshot() { walk(top) }
            if board.alerts.firstMatch.exists, let alert = try? board.alerts.firstMatch.snapshot() { lines.append("-- iOS asks:"); walk(alert) }
            try lines.joined(separator: "\n").write(to: dir.appending(path: "\(n).txt"), atomically: true, encoding: .utf8)
        }

        sleep(6)
        try show("The app is open.")
        let end = Date.now + 3000
        while .now < end {
            guard let line = try? String(contentsOf: dir.appending(path: "\(n + 1).do"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines) else { usleep(300_000); continue }
            n += 1
            let parts = line.split(separator: " ", maxSplits: 1).map(String.init), rest = parts.count > 1 ? parts[1] : ""
            let at = rest.split(whereSeparator: { " ,".contains($0) }).compactMap { Double($0) }
            func point(_ i: Int) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: at[i], dy: at[i + 1])) }
            var said = "Did: \(line)"
            switch parts.first {
            case "tap" where at.count == 2: point(0).tap()
            case "hold" where at.count == 2: point(0).press(forDuration: 1.2)
            case "slide" where at.count == 4: point(0).press(forDuration: 0.05, thenDragTo: point(2))
            case "type": if app.keyboards.firstMatch.waitForExistence(timeout: 3) { app.typeText(rest) } else { said = "Nothing typed: there is no keyboard on the screen." }
            case "ios":
                let button = board.buttons[rest].firstMatch
                if button.waitForExistence(timeout: 3) { button.tap() } else { said = "iOS shows no button named \(rest)." }
            case "turn": XCUIDevice.shared.orientation = rest == "sideways" ? .landscapeLeft : .portrait
            case "wait": sleep(UInt32(min(60, at.first ?? 5)))
            case "leave": XCUIDevice.shared.press(.home); sleep(3); app.activate()
            case "end": try show("Ended."); return
            default: said = "Not understood: \(line)"
            }
            usleep(1_800_000)
            try show(said)
        }
    }
}
