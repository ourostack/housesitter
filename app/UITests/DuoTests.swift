import OuroHXTesting
import XCTest

/// The app on an iPhone Duo whose hinge really moves (ouro-ui-apple's Duo tour, in app.yml), against the page's made-up Macs.
/// One test, in order, because the hinge is the simulator's state.
@MainActor final class DuoTests: XCTestCase {
    func testAMacFollowsTheFold() throws {
        guard let dir = ProcessInfo.processInfo.environment["OURO_DUO_POSTURE_DIR"] else { throw XCTSkip("no") }
        continueAfterFailure = true
        let hinge = try OuroDuoHinge(), app = XCUIApplication()
        let file = dir + "/shots/probe.log"
        try FileManager.default.createDirectory(atPath: dir + "/shots", withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: file, contents: nil)
        func log(_ s: String) {
            let h = FileHandle(forWritingAtPath: file)!
            h.seekToEndOfFile(); h.write(Data("\(Date().timeIntervalSince1970) TEST \(s)\n".utf8)); try? h.close()
        }
        func one(_ label: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch }
        app.launchArguments = ["-fresh", "YES", "-kvms", "(\"http://127.0.0.1:4173\")"]
        app.launchEnvironment["PROBE_FILE"] = file
                let ask = app.buttons["Ask Housesitter"].firstMatch, close = app.buttons["Close"].firstMatch
        app.launch()
        _ = one("Studio").waitForExistence(timeout: 40)
        try hinge.set(.open)
        sleep(6)
        for n in 1...3 {
            ask.tap(); sleep(3)
            log("try \(n) chat \(close.exists)")
            if close.exists { break }
        }
        try hinge.shot("chat-after-dark")
        close.tap(); sleep(2)
        try hinge.shot("chat-closed")
    }
}
