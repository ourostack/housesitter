import XCTest

@MainActor final class Observation: XCTestCase {
    private let app = XCUIApplication()
    private let base = "http://127.0.0.1:4173"

    private func select(_ key: String) throws {
        let result = try Data(contentsOf: XCTUnwrap(URL(string: base + "/case/" + key)))
        XCTAssertTrue(String(decoding: result, as: UTF8.self).contains(key))
    }

    private func launch(_ hour: String = "13", ports: [Int] = [4173]) {
        let addresses = ports.map { "\"http://127.0.0.1:\($0)\"" }.joined(separator: ", ")
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", hour,
                               "-tailnet", "()", "-kvms", "(\(addresses))"]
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
        try select("healthy")
        launch(ports: [4173, 4174])
        sleep(5)
        observe("two")
        launch(ports: [4173, 4174, 4175])
        sleep(5)
        observe("three")
        app.swipeUp()
        observe("third")
        launch(ports: [4175, 4174, 4173])
        sleep(5)
        observe("reorder")
        for phase in ["one", "alternate", "reset", "first", "second", "clear"] {
            try select(phase)
            sleep(12)
            observe(phase)
        }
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
                    let first = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Literal'")).firstMatch
                    for _ in 0..<10 where !first.exists || !first.isHittable { app.swipeDown(velocity: .slow) }
                    observe(name + "-start")
                    let last = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'FinalWord'")).firstMatch
                    for _ in 0..<10 where !last.exists || !last.isHittable { app.swipeUp(velocity: .slow) }
                    observe(name + "-end")
                }
            }

        }
    }

    func testLiteralDraft() throws {
        continueAfterFailure = false
        try select("rich")
        launch()
        app.buttons["Ask Housesitter"].firstMatch.tap()
        let kinds = [XCUIElement.ElementType.textView, .textField].map(\.rawValue)
        let draft = app.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", kinds)).firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 15))
        draft.tap()
        draft.typeText("**Literal** _mine_ [North](https://example.invalid) `x_y`")
        print("OBSERVE draft \(String(describing: draft.value))")
        observe("unsent-draft")
    }

    func testExistingHouse() throws {
        continueAfterFailure = false
        let all = [4173, 4174, 4175]
        for key in ["existing", "named"] {
            try select(key)
            launch(ports: all)
            sleep(8)
            observe(key)
            app.swipeUp(velocity: .slow)
            observe(key + "-lower")
        }
        try select("offline")
        sleep(32)
        observe("away")
        try select("named")
        sleep(13)
        observe("reconnected")
    }
}
