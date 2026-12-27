import CoreGraphics

/// Where the moon stands in the scene's sky, and where one of New Year's Eve's small evening fireworks may open beside it.
/// `size` is all of the scene, sky and ground.
public enum NightSky {
    /// How far the moon's glow reaches from its middle.
    public static let glow = 90.0
    /// A firework's own light reaches this many times as far as its sparks, and it sinks by this much of its size as it fades.
    public static let light = 1.4, sinks = 0.5

    public static func moon(in size: CGSize) -> CGPoint { CGPoint(x: size.width * 0.18, y: size.height * 0.118) }

    /// An evening firework: small, and in the open sky on the right, so that neither the moon's glow nor the roof hides it.
    public static func evening(in size: CGSize, _ roll: (ClosedRange<Double>) -> Double) -> (middle: CGPoint, size: Double) {
        let burst = min(size.width, 460) * roll(0.05...0.065)
        // The few points more are for the sky and the fireworks, which move a little apart as the phone is turned.
        let clear = moon(in: size).x + glow + burst * light + 6, left = max(clear, size.width * 0.60)
        return (CGPoint(x: roll(left...max(left, size.width * 0.90)), y: size.height * roll(0.09...0.144)), burst)
    }

    /// Whether one goes up in the evening at this `beat`: once in every 50, never in the last 10 of them, so two are never close
    /// together and nobody waits for two turns. `roll` gives a number from 0 to 1 for the turn.
    public static func goesUp(at beat: Int, _ roll: (Int) -> Double) -> Bool { beat % 50 == Int(roll(beat / 50) * 40) }
}
