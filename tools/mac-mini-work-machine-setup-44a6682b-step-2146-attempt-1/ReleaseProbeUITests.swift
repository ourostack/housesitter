import XCTest

@MainActor final class ReleaseProbeUITests: XCTestCase {
    private let app = XCUIApplication()
    private func element(_ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }
    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
    private func control(_ name: String) async throws {
        _ = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:4173/sample/chat/\(name)")!)
    }
    private func launch() {
        continueAfterFailure = false
        app.launchArguments = ["-fresh", "YES", "-kvms", "(\"http://127.0.0.1:4173\")"]
        app.launch()
        XCTAssertTrue(element("Studio").waitForExistence(timeout: 40))
    }
    func testRealLateFirstReadAndRecovery() async throws {
        launch()
        try await control("late-read")
        element("Ask Housesitter").tap()
        XCTAssertTrue(element("Getting your conversation").waitForExistence(timeout: 8))
        shot("first-connecting")
        sleep(18)
        guard let build = ProcessInfo.processInfo.environment["PROOF_BUILD"] else {
            return XCTFail("The release build identity was not passed to the simulator test runner")
        }
        let warning = element("reach Housesitter")
        let loading = element("Waiting for your conversation to load")
        print("RELEASE-UI build \(build): first late failure warning=\(warning.exists), loading=\(loading.exists)")
        shot("after-first-late-failure")
        XCTAssertEqual(warning.exists, build == "38")
        if build == "39" { XCTAssertTrue(loading.exists) }
        try await control("read-again")
        XCTAssertTrue(element("Housesitter looks after your Macs").waitForExistence(timeout: 20))
        shot("recovered")
    }
    func testRealExplicitError() async throws {
        launch()
        try await control("refused")
        element("Ask Housesitter").tap()
        XCTAssertTrue(element("The KVM refused this read").waitForExistence(timeout: 40))
        shot("explicit-error")
        try await control("read-again")
    }
    func testFirstFleetFrame() {
        continueAfterFailure = false
        app.launchArguments = ["-fresh", "YES", "-tailnet", "(\"http://127.0.0.1:9\")"]
        app.launch()
        XCTAssertTrue(element("Looking for your Macs").waitForExistence(timeout: 10))
        shot("fleet-first-frame")
        print("RELEASE-UI first fleet frame: \(element("Looking for your Macs").label)")
    }
}
