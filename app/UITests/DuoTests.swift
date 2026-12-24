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
        let whole = app.buttons["Full screen"].firstMatch, done = app.buttons["Close full screen"].firstMatch, seen = one("The screen of Studio")
        let ask = app.buttons["Ask Housesitter"].firstMatch, close = app.buttons["Close"].firstMatch
        for round in 1...9 {
            let turn = round % 4 != 0, watch = true
            log("ROUND \(round) turned: \(turn)")
            app.terminate()
            try hinge.set(.closed)
            sleep(2)
            app.launch()
            _ = one("Studio").waitForExistence(timeout: 40)
            sleep(2)
            one("Studio").tap()
            _ = whole.waitForExistence(timeout: 20)
            if watch {
                whole.tap(); sleep(3)
                try hinge.shot("a-\(round)")
                if turn {
                    try hinge.rotateRight(); sleep(3)
                    try hinge.shot("b-\(round)")
                    log("turned: seen \(seen.frame)")
                    for _ in 1...3 { try hinge.rotateRight() }
                }
                if !done.isHittable { seen.tap(); sleep(1) }
                done.tap(); sleep(1)
            }
            try hinge.set(.open)
            sleep(6)
            for n in 1...4 {
                log("try \(n) hittable \(ask.isHittable) frame \(ask.frame) app \(app.frame)")
                ask.tap()
                log("tapped"); sleep(2)
                log("chat \(close.exists)")
                if close.exists { close.tap(); break }
                log("missed; Control hittable \(app.buttons["Control Studio"].firstMatch.isHittable), full screen there \(seen.exists)")
                if n == 1 { try hinge.shot("miss-\(round)") }
                sleep(5)
            }
            sleep(1)
        }
    }
}
