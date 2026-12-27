import XCTest

@MainActor final class Observation: XCTestCase {
    private let app = XCUIApplication()
    private let base = "http://127.0.0.1:4173"

    private func select(_ key: String) throws {
        let result = try Data(contentsOf: XCTUnwrap(URL(string: base + "/case/" + key)))
        XCTAssertTrue(String(decoding: result, as: UTF8.self).contains(key))
    }

    private func launch(_ hour: String = "13") {
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour,
                               "-tailnet", "()", "-kvms", "(\"\(base)\")"]
        app.launch()
        XCTAssertTrue(app.buttons["Ask Housesitter"].firstMatch.waitForExistence(timeout: 30))
    }

    private func observe(_ name: String) {
        sleep(2)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "observe-" + name
        shot.lifetime = .keepAlways
        add(shot)
        print("OBSERVE \(name) viewport \(app.frame)")
        for row in app.debugDescription.split(separator: "\n") where row.contains("label:") {
            print("OBSERVE \(name) \(row.trimmingCharacters(in: .whitespaces))")
        }
    }

    func testHouse() throws {
        continueAfterFailure = false
        try select("two")
        launch()
        observe("two")
        try select("three")
        launch()
        observe("three")
        try select("warning")
        sleep(12)
        observe("reported-problem")
        try select("clear")
        sleep(12)
        observe("clear")
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        observe("landscape")
    }

    func testChat() throws {
        continueAfterFailure = false
        for theme in ["light", "dark"] {
            XCUIDevice.shared.appearance = theme == "light" ? .light : .dark
            for key in ["rich", "odd", "long"] {
                try select(key)
                launch(theme == "light" ? "13" : "22")
                let ask = app.buttons["Ask Housesitter"].firstMatch
                ask.tap()
                sleep(3)
                let name = theme + "-" + key
                observe(name)
                if key == "rich" {
                    app.buttons["Close"].firstMatch.tap()
                    ask.tap()
                    observe(name + "-again")
                }
                if key == "long" {
                    for _ in 0..<6 { app.swipeDown() }
                    observe(name + "-start")
                    for _ in 0..<6 { app.swipeUp() }
                    observe(name + "-end")
                }
            }
        }
    }
}
