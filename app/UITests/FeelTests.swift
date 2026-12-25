import XCTest

/// Throwaway: saves the house's element tree, against the page's made-up Macs only.
@MainActor final class FeelTests: XCTestCase {
    func testTrees() {
        let app = XCUIApplication()
        app.launchArguments = ["-fresh", "YES", "-looked", "YES", "-hour", "13", "-kvms", "(\"http://127.0.0.1:4173\")", "-tailnet", "(\"http://127.0.0.1:9\")"]
        app.launch()
        let mac = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Studio")).firstMatch
        XCTAssertTrue(mac.waitForExistence(timeout: 40), "no Studio")
        Thread.sleep(forTimeInterval: 3)
        saveTrees("house", app, in: self)
    }
}

/// Throwaway: what accessibility reads on one calm screen, for counting how much it asks of somebody.
@MainActor private func saveTrees(_ name: String, _ app: XCUIApplication, in test: XCTestCase) {
    print("[ouro-feel] probe only: saving trees")
    var last = ""
    for look in 0...8 {
        let now = app.debugDescription
        if now == last { return }
        last = now
        print("<<<TREE \(name)-\(look)\n\(now)\nTREE>>>")
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "tree-\(name)-\(look)"
        shot.lifetime = .keepAlways
        test.add(shot)
        app.swipeUp(velocity: .slow)
        Thread.sleep(forTimeInterval: 1)
    }
}
