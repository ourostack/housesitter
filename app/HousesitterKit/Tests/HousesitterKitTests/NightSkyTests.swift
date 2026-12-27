import CoreGraphics
import Testing
@testable import HousesitterKit

/// The fireworks on the evening of 31 December, before the midnight show.
struct NightSkyTests {
    /// The scene is drawn 14 points past each edge of the screen, and the moon and a firework can move 3 points apart as the phone is turned.
    private let past = 28.0, apart = 3.0

    /// How large a screen is, and where the house of two or more Macs stands on it: the peak of its roof, how much each side of it
    /// drops for a point across, and the right edge of its chimney, which starts 12 points above the peak.
    struct Phone { var screen: CGSize, peak: CGPoint, drop: Double, chimney: Double }

    /// None of a firework's light touches the moon's glow, from where it opens to where it fades, and its middle is in open sky.
    @Test(arguments: [
        Phone(screen: CGSize(width: 402, height: 874), peak: CGPoint(x: 201, y: 129), drop: 0.70, chimney: 307), // an iPhone
        Phone(screen: CGSize(width: 440, height: 956), peak: CGPoint(x: 220, y: 129), drop: 0.60, chimney: 326), // a large one
        Phone(screen: CGSize(width: 402, height: 874), peak: CGPoint(x: 201, y: 75), drop: 0.60, chimney: 307), // with larger text, which moves the house up
        Phone(screen: CGSize(width: 375, height: 812), peak: CGPoint(x: 187, y: 66), drop: 0.60, chimney: 294), // a mini
        Phone(screen: CGSize(width: 375, height: 667), peak: CGPoint(x: 187, y: 36), drop: 0.60, chimney: 294), // the smallest
        Phone(screen: CGSize(width: 466, height: 678), peak: CGPoint(x: 191, y: 24), drop: 0.58, chimney: 297), // a shut Duo
    ])
    func anEveningFireworkIsInOpenSky(phone: Phone) {
        let screen = phone.screen, scene = CGSize(width: screen.width + past, height: screen.height + past), moon = NightSky.moon(in: scene)
        for i in 0..<1000 {
            // Every corner of where it may open and how large it is, then steps between.
            var next = [i % 10, i / 10 % 10, i / 100].map { Double($0) / 9 }.makeIterator()
            let (middle, size) = NightSky.evening(in: scene) { $0.lowerBound + next.next()! * ($0.upperBound - $0.lowerBound) }
            for sunk in [0, size * NightSky.sinks] {
                let away = hypot(middle.x - moon.x, middle.y + sunk - moon.y)
                #expect(away - size * NightSky.light - apart >= NightSky.glow, "\(middle) in \(screen) is in the moon's glow")
            }
            let x = middle.x - past / 2, y = middle.y - past / 2
            #expect(y < phone.peak.y + abs(x - phone.peak.x) * phone.drop - 8, "\(x), \(y) in \(screen) is behind the roof")
            #expect(x > phone.chimney || y < phone.peak.y - 12, "\(x), \(y) in \(screen) is behind the chimney")
            #expect(x + size <= screen.width && y - size > 0, "all of it is on the screen")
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
