import XCTest

@MainActor final class ProbeTests: XCTestCase {
    func testWhatComesOverTheApp() {
        let app = XCUIApplication(), home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func shot(_ name: String) { let s = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); s.name = name; s.lifetime = .keepAlways; add(s) }
        func say(_ what: String) { let f = DateFormatter(); f.dateFormat = "HH:mm:ss"; f.timeZone = .init(identifier: "UTC"); print("PROBE", f.string(from: .now), what) }
        continueAfterFailure = true
        app.launchArguments = ["-fresh", "YES", "-kvms", "(\"http://127.0.0.1:4173\")"]
        app.launch()
        let studio = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Studio'")).firstMatch
        XCTAssertTrue(studio.waitForExistence(timeout: 60))
        studio.tap()
        let control = app.buttons["Control Studio"].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        app.navigationBars.buttons.firstMatch.tap()
        let offer = app.buttons["Get told when a Mac needs you"].firstMatch
        if offer.waitForExistence(timeout: 20) { app.swipeUp(); offer.tap(); let yes = home.buttons["Allow"].firstMatch; if yes.waitForExistence(timeout: 20) { yes.tap() }; sleep(3); app.swipeDown() }
        studio.tap()
        XCTAssertTrue(control.waitForExistence(timeout: 20))
        control.tap()
        sleep(6)
        say("controlling; waiting for a banner")
        let banner = home.otherElements.matching(NSPredicate(format: "label CONTAINS 'Probe banner'")).firstMatch
        say("banner seen: \(banner.waitForExistence(timeout: 40))"); shot("banner")
        sleep(10)
        let command = app.buttons["Command"].firstMatch; command.tap(); sleep(1); say("command chosen: \(command.isSelected)"); shot("command chosen")
        say("opening Control Center")
        home.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.005)).press(forDuration: 0.05, thenDragTo: home.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.6)))
        sleep(6); shot("control center")
        home.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)).tap()
        sleep(1); say("closed Control Center"); sleep(1); shot("after control center"); sleep(5)
        say("command chosen after: \(command.isSelected)")
        say("going home"); XCUIDevice.shared.press(.home); sleep(5); say("coming back"); app.activate(); sleep(5); shot("after home"); say("done")
    }
}
