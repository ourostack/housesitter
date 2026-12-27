import CoreGraphics
import Testing
@testable import HousesitterKit

/// The fireworks on the evening of 31 December, before the midnight show.
struct NightSkyTests {
    /// The scene is drawn 14 points past each edge of the screen, and the moon and a firework can move 3 points apart as the phone is turned.
    private let past = 28.0, apart = 3.0

    /// None of a firework's light touches the moon's glow, from where it opens to where it fades.
    @Test(arguments: [CGSize(width: 402, height: 874), CGSize(width: 466, height: 678), CGSize(width: 375, height: 667), CGSize(width: 440, height: 956), CGSize(width: 960, height: 678)])
    func anEveningFireworkStaysClearOfTheMoon(screen: CGSize) { // an iPhone, a shut Duo, the smallest and largest iPhone, an open Duo
        let scene = CGSize(width: screen.width + past, height: screen.height + past), moon = NightSky.moon(in: scene)
        for i in 0..<1000 {
            // Every corner of where it may open and how large it is, then steps between.
            let steps = [i % 10, i / 10 % 10, i / 100].map { Double($0) / 9 }
            var next = steps.makeIterator()
            let (middle, size) = NightSky.evening(in: scene) { $0.lowerBound + next.next()! * ($0.upperBound - $0.lowerBound) }
            for sunk in [0, size * NightSky.sinks] {
                let away = hypot(middle.x - moon.x, middle.y + sunk - moon.y)
                #expect(away - size * NightSky.light - apart >= NightSky.glow, "\(middle) in \(screen)")
            }
            #expect(middle.x + size < scene.width - past / 2 && middle.y - size > past / 2, "all of it is on the screen")
        }
    }

    /// Rare, but anyone who watches for 40 seconds sees one, and never two at once.
    @Test func oneGoesUpAboutEveryTwentySeconds() {
        for roll in [{ _ in 0.0 }, { _ in 0.999 }, { $0 % 2 == 0 ? 0 : 0.999 }, { Double($0 * 7 % 10) / 10 }] as [(Int) -> Double] {
            let up = (0..<5000).filter { NightSky.goesUp(at: $0, roll) } // a beat is 0.4 s
            #expect(up.count == 100)
            for (a, b) in zip(up, up.dropFirst()) { #expect((11...89).contains(b - a)) }
        }
    }
}
