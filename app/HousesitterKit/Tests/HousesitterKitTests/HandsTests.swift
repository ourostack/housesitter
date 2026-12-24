import CoreGraphics
import Foundation
import Testing
@testable import HousesitterKit

@MainActor final class Heard {
    var lines: [String] = []
    lazy var hands = Hands(send: { type, event in
        switch type {
        case "key": self.lines.append("\(event["state"] as! Bool ? "+" : "-")\(event["key"]!)")
        case "mouse_button": self.lines.append("\(event["state"] as! Bool ? "+" : "-")\(event["button"]!)")
        case "mouse_wheel": self.lines.append("wheel \((event["delta"] as! [String: Int])["y"]!)")
        default: let to = event["to"] as! [String: Int]; self.lines.append("to \(to["x"]!) \(to["y"]!)")
        }
    })
}

@MainActor @Suite struct HandsTests {
    let heard = Heard()

    @Test func theScreensCornersAreTheKVMs() {
        #expect([0, 0.5, 1, 7].map(Hands.place) == [-32767, 0, 32767, 32767])
    }

    @Test func heldKeysOutlastTheClick() async {
        heard.hands.click(holding: ["MetaLeft"])
        await heard.hands.settled()
        #expect(heard.lines == ["+MetaLeft", "+left", "-left", "-MetaLeft"])
    }

    @Test func typesInOrder() async {
        #expect(heard.hands.type("aB") == "")
        heard.hands.press("Enter")
        await heard.hands.settled()
        #expect(heard.lines == ["+KeyA", "+ShiftLeft", "+KeyB", "-ShiftLeft", "+Enter"])
    }
}

@MainActor @Suite struct TrackpadTests {
    let heard = Heard()
    let pad: Trackpad
    init() {
        pad = Trackpad(heard.hands)
        pad.picture = CGSize(width: 400, height: 200)
        pad.down(1, .zero, at: 0) // the first touch only finds the pointer
        pad.up(1, at: 0.1)
        #expect(heard.lines == ["to 0 0"])
        heard.lines = []
    }

    private func tap(at t: TimeInterval) { pad.down(1, .zero, at: t); pad.up(1, at: t + 0.05) }

    @Test func tapClicks() {
        tap(at: 5)
        #expect(heard.lines == ["+left", "-left"])
    }

    @Test func slideMovesAndDoesNotClick() {
        pad.down(1, .zero, at: 5)
        pad.slide(1, CGPoint(x: 40, y: 0))
        pad.up(1, at: 5.2)
        #expect(heard.lines.count == 1)
        #expect(heard.hands.at.x > 0.8)
        #expect(heard.hands.at.y == 0.5)
    }

    /// A corner can lock the Mac. The edges can be reached, and however often you swipe, a corner can't.
    @Test func swipesStopShortOfEveryCorner() {
        for (x, y) in [(-1.0, 1.0), (1, 1), (1, -1), (-1, -1)] {
            for n in 0..<3 {
                pad.down(1, .zero, at: Double(n) * 9)
                pad.slide(1, CGPoint(x: x * 900, y: y * 900))
                pad.up(1, at: Double(n) * 9 + 1)
            }
            #expect(heard.hands.at == CGPoint(x: x < 0 ? 0.01 : 0.99, y: y < 0 ? 0 : 1))
        }
        pad.down(1, .zero, at: 90)
        pad.slide(1, CGPoint(x: -900, y: 20))
        #expect(heard.hands.at.x == 0)
    }

    @Test func tapThenSlideDrags() {
        tap(at: 5)
        pad.down(1, .zero, at: 5.2)
        pad.slide(1, CGPoint(x: 0, y: 20))
        pad.up(1, at: 5.6)
        #expect(heard.lines.filter { $0.hasSuffix("left") } == ["+left", "-left", "+left", "-left"])
        #expect(heard.lines[3].hasPrefix("to "), "it moves with the button down")
    }

    @Test func twoFingersScrollAndNeverClick() {
        pad.down(1, .zero, at: 5)
        pad.down(2, CGPoint(x: 50, y: 0), at: 5)
        pad.slide(1, CGPoint(x: 0, y: 24))
        pad.slide(2, CGPoint(x: 50, y: 24))
        pad.up(1, at: 6)
        pad.up(2, at: 6)
        #expect(heard.lines == ["wheel 1", "wheel 1"])
    }

    @Test func holdClicksRightOnce() async throws {
        pad.down(1, .zero, at: 5)
        for _ in 0..<100 where heard.lines.isEmpty { try await Task.sleep(for: .milliseconds(50)) }
        pad.up(1, at: 6)
        #expect(heard.lines == ["+right", "-right"])
    }

    @Test func aTouchTheSystemTookIsNoClick() {
        pad.down(1, .zero, at: 5)
        pad.up(1, at: 5.1, cancelled: true)
        #expect(heard.lines.isEmpty)
    }
}
