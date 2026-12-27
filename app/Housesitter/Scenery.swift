import SwiftUI

extension Color {
    static func hex(_ h: UInt32) -> Color { Color(red: Double(h >> 16 & 255) / 255, green: Double(h >> 8 & 255) / 255, blue: Double(h & 255) / 255) }
}

/// The same numbers every time from the same start, so a scene doesn't change each time it is drawn.
struct Dice {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed &* 0x9E37_79B9_7F4A_7C15 | 1 }
    init(_ name: String) { self.init(name.utf8.reduce(14_695_981_039_346_656_037) { ($0 ^ UInt64($1)) &* 1_099_511_628_211 }) }
    mutating func roll() -> Double {
        state ^= state << 13; state ^= state >> 7; state ^= state << 17
        return Double(state >> 11) / Double(1 << 53)
    }
    mutating func roll(_ range: ClosedRange<Double>) -> Double { range.lowerBound + roll() * (range.upperBound - range.lowerBound) }
}

/// Where the sun stands outside, from the clock and the season. The phone isn't asked where it is, so it is as at 45° north.
struct Sun: Equatable {
    /// Degrees above the horizon.
    var altitude: Double
    /// From -1 in the east, over 0 at noon, to 1 in the west.
    var across: Double
    /// From 0 at new, over 0.5 at full, to 1.
    var moon: Double
    /// It is dark for the eyes and not outside, so no moon or stars.
    var dim = false
    var isUp: Bool { altitude > -2 }

    init(_ date: Date, _ calendar: Calendar = .current) {
        let day = Double(calendar.ordinality(of: .day, in: .year, for: date) ?? 1)
        let time = calendar.dateComponents([.hour, .minute], from: date)
        let summer = calendar.timeZone.daylightSavingTimeOffset(for: date) / 3600
        let angle = (Double(time.hour ?? 12) + Double(time.minute ?? 0) / 60 - 12.2 - summer) * .pi / 12
        let tilt = -23.44 * .pi / 180 * cos(2 * .pi * (day + 10) / 365), north = Double.pi / 4
        altitude = asin(sin(north) * sin(tilt) + cos(north) * cos(tilt) * cos(angle)) * 180 / .pi
        across = min(1, max(-1, angle / (.pi / 2)))
        moon = (date.timeIntervalSince1970 / 86400 - 10962.76).truncatingRemainder(dividingBy: 29.530588) / 29.530588
    }

    /// For someone who keeps their phone dark by day, it is just after sunset.
    func dimmed(_ dark: Bool) -> Sun {
        var it = self
        if dark { (it.altitude, it.dim) = (min(altitude, -7), isUp) }
        return it
    }

    /// The colour between those given for some altitudes, lowest first.
    func blend(_ stops: [(Double, UInt32)]) -> Color {
        guard let next = stops.firstIndex(where: { $0.0 > altitude }) else { return .hex(stops.last!.1) }
        guard next > 0 else { return .hex(stops[0].1) }
        let (a, b) = (stops[next - 1], stops[next]), t = (altitude - a.0) / (b.0 - a.0)
        let part = { (shift: UInt32) in Double(a.1 >> shift & 255) * (1 - t) + Double(b.1 >> shift & 255) * t }
        return Color(red: part(16) / 255, green: part(8) / 255, blue: part(0) / 255)
    }

    /// From -2 the app is in its daytime colours, so from there it is light enough for a black clock.
    var zenith: Color { blend([(-18, 0x030B12), (-8, 0x0E2233), (-3, 0x2A3A5E), (-2, 0x6A7FA6), (2, 0x6A7FA6), (8, 0x4C8698), (16, 0x36908F), (30, 0x2E8E88)]) }
    var middle: Color { blend([(-18, 0x08201F), (-8, 0x2B4356), (-3, 0xA8647E), (2, 0xEE9C82), (8, 0xF2C295), (16, 0xA6D6BC), (30, 0x82CBB4)]) }
    var horizon: Color { blend([(-18, 0x123A32), (-8, 0x9C5F62), (-3, 0xF58A5B), (2, 0xFFB765), (8, 0xFFDB9A), (16, 0xF3EECB), (30, 0xDDF3E2)]) }
    var farHill: Color { blend([(-18, 0x0B2A25), (-8, 0x1C4641), (-3, 0x5A5566), (2, 0x9A7F66), (8, 0x93AD79), (16, 0x78BC98), (30, 0x72BD98)]) }
    var nearHill: Color { blend([(-18, 0x071C17), (-8, 0x0F332A), (-3, 0x2C4B44), (2, 0x56754F), (8, 0x4F8F5E), (16, 0x3F9470), (30, 0x3A9470)]) }
    var lawn: Color { blend([(-18, 0x04130F), (-8, 0x09241D), (-3, 0x163C2E), (2, 0x2F5C3E), (8, 0x2C6B49), (16, 0x276E50), (30, 0x246B4E)]) }
    /// How golden the light is, from 0 when the sun is high or gone.
    var gold: Double { max(0, 1 - abs(altitude - 3) / 9) }
}

/// What New Year's Eve brings outside, by the phone's own clock: from dark on 31 December a firework now and then, far off; at
/// midnight a show that thins out and stops by one; and all of 1 January a few spent rockets on the lawn. Any other day, nothing.
struct NewYear: Equatable {
    /// How many of the moments a firework could go up in one does: none, a few in the evening, all of them at midnight.
    var sky = 0.0
    /// Whether spent rockets lie on the lawn.
    var lawn = false
    static let ordinary = NewYear()

    init() {}

    /// By the sun itself, not as it is dimmed for a phone kept dark by day.
    init(_ date: Date, _ calendar: Calendar = .current) {
        let at = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        let minutes = Double((at.hour ?? 0) * 60 + (at.minute ?? 0))
        switch (at.month ?? 0, at.day ?? 0) {
        case (12, 31): sky = minutes >= 12 * 60 && Sun(date, calendar).altitude < -6 ? 0.02 : 0 // the evening, not the night before
        case (1, 1): (sky, lawn) = (min(1, max(0, (60 - minutes) / 50)), true)
        default: break
        }
    }
}

/// Outside: the sky as it is now, and the hills the house stands among.
struct Outdoors: View {
    let sun: Sun
    var newYear = NewYear.ordinary
    /// How far the phone is turned from how you hold it, from -1 to 1. What is further away goes with it more.
    var lean = CGPoint.zero
    /// VoiceOver says nothing of it. A UI test that sets the date finds what New Year brings by name.
    private static let tested = UserDefaults.standard.string(forKey: "date") != nil

    var body: some View {
        ZStack {
            ForEach(Array([14.0, 9, 6, 3.5, 0].enumerated()), id: \.offset) { depth, far in
                Distance(sun: sun, depth: depth).equatable().padding(-14).offset(x: lean.x * far, y: lean.y * far * 0.6)
                // Fireworks between the sky and the hills, and what came down of them on the lawn.
                if depth == 0, newYear.sky > 0 { Fireworks(often: newYear.sky).padding(-14).offset(x: lean.x * 11, y: lean.y * 11 * 0.6).named("Fireworks") }
                if depth == 4, newYear.lawn { SpentRockets(sun: sun).padding(-14).named("Spent rockets") }
            }
        }
        .ignoresSafeArea()
        .accessibilityHidden(!Self.tested)
    }
}

private extension View {
    func named(_ name: String) -> some View { accessibilityElement().accessibilityLabel(name).accessibilityIdentifier(name) }
}

/// Fireworks far off behind the hills. Each opens and fades softly, no more than three go up in a second, and with Reduce Motion
/// one hangs still. Nothing moves while the app is out of sight.
private struct Fireworks: View {
    let often: Double
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.scenePhase) private var phase
    /// One may go up every `beat` seconds, and each lasts `life`.
    private let beat = 0.4, life = 2.6

    var body: some View {
        let still = still
        TimelineView(.animation(minimumInterval: 1 / 30, paused: still || phase != .active)) { time in
            Canvas { c, s in
                let sky = CGSize(width: s.width, height: s.height * 0.60)
                c.blendMode = .plusLighter
                guard !still else { return burst(c, sky, Dice(31), age: 0.4) }
                let now = time.date.timeIntervalSinceReferenceDate, last = Int(now / beat)
                for k in (last - Int(life / beat))...last {
                    var dice = Dice(UInt64(max(0, k)))
                    if dice.roll() < often { burst(c, sky, dice, age: (now - Double(k) * beat) / life) }
                }
            }
        }
    }

    /// One burst, from `age` 0 as it opens to 1 as the last of it fades.
    private func burst(_ c: GraphicsContext, _ sky: CGSize, _ dice: Dice, age: Double) {
        guard age > 0.01, age < 1 else { return }
        var dice = dice
        // High, where the roof leaves sky: lower down, the house hides most of each one.
        let at = CGPoint(x: sky.width * dice.roll(0.10...0.90), y: sky.height * dice.roll(0.18...0.38))
        // At midnight they are the show: larger, with longer and brighter sparks. In the evening one is small and far off.
        let show = often >= 0.5, sparks = show ? 22 : 18, width = show ? 2.4 : 1.5, from = show ? 0.45 : 0.7
        let size = min(sky.width, 460) * (show ? dice.roll(0.10...0.15) : dice.roll(0.04...0.06))
        let color = Color.hex([0xFFD27A, 0xFF9AAE, 0x9EF0C9, 0xA9CCFF, 0xFFF1D6][Int(dice.roll() * 5)])
        // It opens fast and slows, sinks a little, and comes and goes gently: never a flash.
        let reach = size * (1 - pow(1 - age, 3)), light = min(1, age / 0.15) * pow(1 - age, 1.5)
        let middle = CGPoint(x: at.x, y: at.y + size * 0.5 * age * age)
        c.fill(Path(ellipseIn: CGRect(x: middle.x - reach * 1.4, y: middle.y - reach * 1.4, width: reach * 2.8, height: reach * 2.8)),
               with: .radialGradient(Gradient(colors: [color.opacity((show ? 0.32 : 0.18) * light), .clear]), center: middle, startRadius: 0, endRadius: reach * 1.4))
        for i in 0..<sparks {
            let a = 2 * Double.pi * (Double(i) + dice.roll(-0.3...0.3)) / Double(sparks), r = reach * dice.roll(0.8...1)
            let tip = CGPoint(x: middle.x + cos(a) * r, y: middle.y + sin(a) * r), tail = CGPoint(x: middle.x + cos(a) * r * from, y: middle.y + sin(a) * r * from)
            var spark = Path()
            spark.move(to: tail); spark.addLine(to: tip)
            c.stroke(spark, with: .linearGradient(Gradient(colors: [color.opacity(0), color.opacity(light)]), startPoint: tail, endPoint: tip), style: StrokeStyle(lineWidth: width, lineCap: .round))
            if show { c.fill(Path(ellipseIn: CGRect(x: tip.x - width, y: tip.y - width, width: width * 2, height: width * 2)), with: .color(color.opacity(light))) }
        }
    }
}

/// The morning after: a few spent rockets on the lawn, out at the sides where the house leaves grass.
private struct SpentRockets: View {
    let sun: Sun

    var body: some View {
        Canvas { c, s in
            let dim = sun.isUp ? 0 : 0.55
            // How far in from its side (from the right when less than 0), how far down, which way it lies, and its paper.
            for (x, y, turn, paper) in [(29.0, 0.845, -0.35, 0xC8463C), (31.0, 0.885, 0.3, 0x3D6FB0), (-29.0, 0.86, 2.7, 0xD9A53A), (-31.0, 0.9, 3.4, 0xC8463C)] as [(Double, Double, Double, UInt32)] {
                c.drawLayer { r in
                    r.translateBy(x: x < 0 ? s.width + x : x, y: s.height * y)
                    r.rotate(by: .radians(turn))
                    // Its stick, its tube and the burnt end.
                    r.fill(Path(CGRect(x: -13, y: -0.4, width: 16, height: 0.8)), with: .color(Color.hex(0x9A7B55).mix(with: .black, by: dim)))
                    r.fill(Path(roundedRect: CGRect(x: 2, y: -1.6, width: 9, height: 3.2), cornerRadius: 1), with: .color(Color.hex(paper).mix(with: .black, by: dim)))
                    r.fill(Path(CGRect(x: 10, y: -1.6, width: 2, height: 3.2)), with: .color(Color.hex(0x2A2522).mix(with: .black, by: dim)))
                }
            }
        }
    }
}

/// One distance of it, from the sky at 0 to the lawn at 4, drawn again only when the light changes.
private struct Distance: View, @MainActor Equatable {
    let sun: Sun
    let depth: Int

    var body: some View {
        Canvas { c, s in
            let ground = s.height * 0.60
            // The further away, the more of the sky is in it.
            switch depth {
            case 1: return hill(c, s, y: ground, [-0.150, -0.085, -0.04, -0.06, -0.115, -0.185], sun.farHill.mix(with: sun.middle, by: 0.66), trees: 0, tall: 0, seed: 5)
            case 2:
                hill(c, s, y: ground, [-0.045, -0.105, -0.05, -0.03, -0.118, -0.062], sun.farHill.mix(with: sun.horizon, by: 0.36), trees: 0, tall: 0, seed: 6)
                return hill(c, s, y: ground, [0.02, -0.075, -0.02, -0.06, 0.03], sun.farHill, trees: 13, tall: 0.030, seed: 3)
            case 3: return hill(c, s, y: ground + s.height * 0.075, [-0.045, 0.012, 0.03, 0.0, -0.05], sun.nearHill, trees: 9, tall: 0.062, seed: 8)
            case 4: return hill(c, s, y: s.height * 0.80, [0.0, -0.012, -0.018, -0.012, 0.0], sun.lawn, trees: 0, tall: 0, seed: 1)
            default: break
            }
            c.fill(Path(CGRect(origin: .zero, size: s)), with: .linearGradient(
                Gradient(stops: [.init(color: sun.zenith, location: 0), .init(color: sun.middle, location: 0.6), .init(color: sun.horizon, location: 1)]),
                startPoint: .zero, endPoint: CGPoint(x: 0, y: ground + 30)))
            if !sun.dim { stars(c, CGSize(width: s.width, height: ground)) }
            if sun.altitude > -4 { disc(c, s, ground) } else if !sun.dim { moon(c, s) }
            clouds(c, CGSize(width: s.width, height: ground))
        }
    }

    private func stars(_ c: GraphicsContext, _ s: CGSize) {
        let dark = min(1, max(0, (-5 - sun.altitude) / 9))
        guard dark > 0 else { return }
        var dice = Dice(11)
        for _ in 0..<110 {
            let p = CGPoint(x: dice.roll() * s.width, y: pow(dice.roll(), 1.3) * s.height), size = 0.7 + pow(dice.roll(), 5) * 1.9
            c.fill(Path(ellipseIn: CGRect(x: p.x, y: p.y, width: size, height: size)), with: .color(.white.opacity(dark * dice.roll(0.35...0.95))))
        }
    }

    private func disc(_ c: GraphicsContext, _ s: CGSize, _ ground: Double) {
        let at = CGPoint(x: s.width * (0.5 + sun.across * 0.40), y: ground - (ground - s.height * 0.10) * min(1, max(-0.05, sun.altitude / 42)))
        let low = sun.altitude < 12, halo = s.width * (low ? 0.75 : 0.5)
        c.fill(Path(CGRect(origin: .zero, size: s)), with: .radialGradient(
            Gradient(colors: [(low ? Color.hex(0xFFE2A8) : .white).opacity(0.85), (low ? Color.hex(0xFFC68A) : .hex(0xF4FFE9)).opacity(0.28), .clear]), center: at, startRadius: 0, endRadius: halo))
        c.fill(Path(ellipseIn: CGRect(x: at.x - 19, y: at.y - 19, width: 38, height: 38)), with: .color(low ? .hex(0xFFF3D2) : .hex(0xFFFDF2)))
    }

    /// Tonight's moon, as full as it is.
    private func moon(_ c: GraphicsContext, _ s: CGSize) {
        let at = CGPoint(x: s.width * 0.18, y: s.height * 0.118), r = 14.0, lit = 0.5 - 0.5 * cos(2 * .pi * sun.moon)
        c.fill(Path(ellipseIn: CGRect(x: at.x - 90, y: at.y - 90, width: 180, height: 180)), with: .radialGradient(Gradient(colors: [.hex(0xDDF1E6).opacity(0.34 * lit), .hex(0xDDF1E6).opacity(0.10 * lit), .hex(0xDDF1E6).opacity(0.02 * lit), .clear]), center: at, startRadius: 6, endRadius: 90))
        c.fill(Path(ellipseIn: CGRect(x: at.x - r, y: at.y - r, width: 2 * r, height: 2 * r)), with: .color(.white.opacity(0.07)))
        let waxing = sun.moon < 0.5, bulge = r * cos(2 * .pi * sun.moon)
        var p = Path()
        for i in 0...40 { let a = -Double.pi / 2 + .pi * Double(i) / 40; let q = CGPoint(x: at.x + (waxing ? 1 : -1) * r * cos(a), y: at.y + r * sin(a)); if i == 0 { p.move(to: q) } else { p.addLine(to: q) } }
        for i in 0...40 { let a = Double.pi / 2 - .pi * Double(i) / 40; p.addLine(to: CGPoint(x: at.x + (waxing ? 1 : -1) * bulge * cos(a), y: at.y + r * sin(a))) }
        c.fill(p, with: .color(.hex(0xF6F3DF)))
    }

    private func clouds(_ c: GraphicsContext, _ s: CGSize) {
        var soft = c
        soft.addFilter(.blur(radius: 7))
        let tint = sun.blend([(-18, 0x1B4038), (-8, 0x6F6570), (-3, 0xF2A98A), (2, 0xFFE0BC), (9, 0xFFFFFF)])
        for (x, y, w) in [(0.80, 0.205, 0.40), (0.10, 0.36, 0.46), (0.98, 0.50, 0.42)] {
            for (dx, dy, k) in [(0.0, 0.0, 1.0), (0.10, -0.016, 0.55), (-0.12, 0.012, 0.6)] {
                let width = s.width * w * k
                soft.fill(Path(ellipseIn: CGRect(x: s.width * (x + dx) - width / 2, y: s.height * (y + dy), width: width, height: width * 0.085)), with: .color(tint.opacity(sun.altitude < -8 ? 0.28 : 0.5)))
            }
        }
    }

    private func hill(_ c: GraphicsContext, _ s: CGSize, y: Double, _ rises: [Double], _ color: Color, trees: Int, tall: Double, seed: UInt64) {
        let points = rises.enumerated().map { CGPoint(x: s.width * Double($0) / Double(rises.count - 1), y: y + $1 * s.height) }
        var top = Path()
        top.move(to: points[0])
        for (a, b) in zip(points, points.dropFirst()) {
            let half = (b.x - a.x) / 2
            top.addCurve(to: b, control1: CGPoint(x: a.x + half, y: a.y), control2: CGPoint(x: b.x - half, y: b.y))
        }
        var dice = Dice(seed), wood = Path()
        for i in 0..<trees {
            let t = (Double(i) + dice.roll()) / Double(trees)
            guard let foot = top.trimmedPath(from: 0, to: max(0.001, t)).currentPoint else { continue }
            let h = s.height * tall * dice.roll(0.55...1), w = h * 0.42
            for layer in 0..<4 {
                let k = Double(layer) / 4, at = foot.y + 3 - h * k * 0.8, half = w / 2 * (1 - k * 0.72)
                wood.move(to: CGPoint(x: foot.x, y: at - h * 0.42 * (1 - k * 0.3)))
                wood.addLine(to: CGPoint(x: foot.x + half, y: at)); wood.addLine(to: CGPoint(x: foot.x - half, y: at)); wood.closeSubpath()
            }
        }
        var land = top
        land.addLine(to: CGPoint(x: s.width, y: s.height)); land.addLine(to: CGPoint(x: 0, y: s.height)); land.closeSubpath()
        c.fill(wood, with: .color(color.mix(with: .black, by: 0.12)))
        c.fill(land, with: .linearGradient(Gradient(colors: [color.mix(with: .white, by: sun.isUp ? 0.10 : 0.03), color.mix(with: .black, by: 0.22)]), startPoint: CGPoint(x: 0, y: y - s.height * 0.06), endPoint: CGPoint(x: 0, y: y + s.height * 0.32)))
    }
}

/// What the house is made of, lit by day or by its own windows at night.
struct Paint {
    let night: Bool
    var wall: Color { night ? .hex(0x1D4032) : .hex(0xFBFCF8) }
    var shade: Color { night ? .hex(0x122C22) : .hex(0xE2EBE4) }
    var trim: Color { night ? .hex(0x3A6B56) : .white }
    var trimShade: Color { night ? .hex(0x20463A) : .hex(0xD5E1D9) }
    var ink: Color { night ? .hex(0xF1F7F3) : .hex(0x12352A) }
    var soft: Color { night ? .hex(0xB1CFC1) : .hex(0x466659) }
    var alarm: Color { night ? .hex(0xFFA79E) : .hex(0xAE2219) }
    static let lamp = Color.hex(0xFFC65C)
}

/// Painted boards, one above the other.
struct Siding: View {
    let paint: Paint
    var board = 15.0
    var body: some View {
        Canvas { c, s in
            c.fill(Path(CGRect(origin: .zero, size: s)), with: .linearGradient(Gradient(colors: [paint.wall, paint.wall, paint.shade]), startPoint: .zero, endPoint: CGPoint(x: 0, y: s.height)))
            for y in stride(from: board, to: s.height, by: board) {
                c.fill(Path(CGRect(x: 0, y: y - 3, width: s.width, height: 3)), with: .linearGradient(Gradient(colors: [.clear, .black.opacity(paint.night ? 0.16 : 0.045)]), startPoint: CGPoint(x: 0, y: y - 3), endPoint: CGPoint(x: 0, y: y)))
                c.fill(Path(CGRect(x: 0, y: y, width: s.width, height: 1)), with: .color(.white.opacity(paint.night ? 0.035 : 0.9)))
            }
        }
    }
}

/// The roof's two boards, from eave to ridge to eave.
struct Ridge: Shape {
    func path(in r: CGRect) -> Path {
        Path { p in
            p.move(to: CGPoint(x: r.minX, y: r.maxY)); p.addLine(to: CGPoint(x: r.midX, y: r.minY)); p.addLine(to: CGPoint(x: r.maxX, y: r.maxY))
        }
    }
}

private struct Front: Shape {
    let roof: Double
    func path(in r: CGRect) -> Path {
        Path { p in
            p.move(to: CGPoint(x: r.midX, y: r.minY)); p.addLine(to: CGPoint(x: r.maxX, y: r.minY + roof))
            p.addLine(to: CGPoint(x: r.maxX, y: r.maxY)); p.addLine(to: CGPoint(x: r.minX, y: r.maxY)); p.addLine(to: CGPoint(x: r.minX, y: r.minY + roof)); p.closeSubpath()
        }
    }
}

/// The house itself: boards, a roof that shades them, a chimney that smokes while someone is at work inside.
struct Shell<Inside: View>: View {
    let paint: Paint
    var sun: Sun
    var busy = false
    var roof = 124.0
    @ViewBuilder let inside: Inside

    var body: some View {
        inside
            .frame(maxWidth: .infinity)
            .background {
                ZStack(alignment: .top) {
                    Siding(paint: paint)
                    // The side the sun is on is a little brighter.
                    LinearGradient(colors: [.black.opacity(paint.night ? 0.12 : 0.05), .clear, .white.opacity(paint.night ? 0.03 : 0.5)], startPoint: sun.across < 0 ? .trailing : .leading, endPoint: sun.across < 0 ? .leading : .trailing)
                    if !paint.night { LinearGradient(colors: [.hex(0xFFB35C).opacity(0.42 * sun.gold), .hex(0xFFC98A).opacity(0.14 * sun.gold)], startPoint: sun.across < 0 ? .leading : .trailing, endPoint: sun.across < 0 ? .trailing : .leading).blendMode(.multiply) }
                    Ridge().stroke(.black.opacity(paint.night ? 0.55 : 0.20), style: StrokeStyle(lineWidth: 40, lineJoin: .round)).frame(height: roof).offset(y: 17).blur(radius: 9)
                    VStack { Spacer(); Rectangle().fill(paint.night ? Color.hex(0x0C1F18) : .hex(0xB9C8BE)).frame(height: 9).overlay(alignment: .top) { Rectangle().fill(.white.opacity(paint.night ? 0.06 : 0.6)).frame(height: 1) } }
                }
                .clipShape(Front(roof: roof))
            }
            .overlay(alignment: .top) {
                // Past the walls, thick, with light along its upper edge.
                ZStack {
                    let line = { (w: Double) in StrokeStyle(lineWidth: w, lineCap: .round, lineJoin: .round) }
                    Ridge().stroke(paint.trimShade, style: line(17)).offset(y: 2)
                    Ridge().stroke(LinearGradient(colors: [paint.trim, paint.trim.mix(with: paint.trimShade, by: 0.45)], startPoint: .top, endPoint: .bottom), style: line(14))
                    Ridge().stroke(.white.opacity(paint.night ? 0.16 : 1), style: line(1.5)).offset(y: -6)
                }
                .frame(height: roof + 7).padding(.horizontal, -15)
                .allowsHitTesting(false)
            }
            .background(alignment: .top) { Chimney(paint: paint, busy: busy).offset(x: 88, y: -12) }
            .background(alignment: .bottom) {
                ZStack {
                    if paint.night { Ellipse().fill(Paint.lamp.opacity(0.20)).frame(height: 70).padding(.horizontal, 12).offset(y: 38).blur(radius: 20) }
                    Ellipse().fill(.black.opacity(paint.night ? 0.55 : 0.30)).frame(height: 26).padding(.horizontal, -14).blur(radius: 8)
                }
                .frame(height: 26).offset(y: 12)
            }
            .overlay(alignment: .bottomLeading) { Shrub(color: sun.nearHill, seed: 2).frame(width: 54, height: 34).offset(x: -24, y: 7) }
            .overlay(alignment: .bottomTrailing) { Shrub(color: sun.nearHill, seed: 6).frame(width: 66, height: 27).offset(x: 28, y: 7) }
    }
}

private struct Shrub: View {
    let color: Color
    let seed: UInt64
    var body: some View {
        Canvas { c, s in
            var dice = Dice(seed)
            for i in 0..<26 {
                let x = dice.roll(0.12...0.88), size = s.height * dice.roll(0.34...0.52), high = (1 - pow(abs(x - 0.5) * 2, 2)) * dice.roll(0.25...1)
                let at = CGRect(x: x * s.width - size / 2, y: (s.height - size) * (1 - high * 0.9), width: size, height: size)
                c.fill(Path(ellipseIn: at), with: .linearGradient(Gradient(colors: [color.mix(with: .white, by: 0.02 + 0.10 * high), color.mix(with: .black, by: 0.34)]), startPoint: at.origin, endPoint: CGPoint(x: at.midX, y: at.maxY + Double(i % 3))))
            }
        }
        .accessibilityHidden(true)
    }
}

private struct Chimney: View {
    let paint: Paint
    let busy: Bool
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        VStack(spacing: 0) {
            RoundedRectangle(cornerRadius: 2).fill(paint.trim.mix(with: paint.trimShade, by: 0.2)).frame(width: 36, height: 8)
            Rectangle().fill(LinearGradient(colors: [paint.trimShade, paint.trimShade.mix(with: .black, by: 0.18)], startPoint: .leading, endPoint: .trailing)).frame(width: 28, height: 66)
        }
        .background(alignment: .top) {
            if busy { TimelineView(.animation(minimumInterval: 1 / 30, paused: still)) { smoke($0.date.timeIntervalSinceReferenceDate) }.frame(width: 120, height: 90).offset(x: 18, y: -88).transition(.opacity) }
        }
    }

    private func smoke(_ time: Double) -> some View {
        Canvas { c, s in
            c.addFilter(.blur(radius: 5))
            for i in 0..<7 {
                let t = (time / 5.5 + Double(i) / 7).truncatingRemainder(dividingBy: 1), size = 9 + t * 26
                let x = 42 + t * 30 + sin(t * 6 + Double(i)) * 5, y = s.height - 2 - t * (s.height - 14)
                c.fill(Path(ellipseIn: CGRect(x: x - size / 2, y: y - size / 2, width: size, height: size)), with: .color(.white.opacity((paint.night ? 0.30 : 0.75) * sin(.pi * min(1, t * 1.15 + 0.08)))))
            }
        }
    }
}

/// A window let into the wall: casing, depth, glass and sill. At night what is lit inside falls on the boards around it.
struct Casing<Inside: View>: View {
    let paint: Paint
    var lit: Bool
    var corner = 5.0
    var trim = 7.0
    /// What the frame grows from and back into, the sill and the light on the wall staying where they are.
    var door: (id: String, space: Namespace.ID)?
    @ViewBuilder let inside: Inside

    var body: some View {
        let glass = RoundedRectangle(cornerRadius: corner, style: .continuous), glow = paint.night && lit
        VStack(spacing: 0) {
            inside
                .clipShape(glass)
                .overlay {
                    // The wall is thick, so its edge shades the glass.
                    glass.stroke(.black.opacity(0.55), lineWidth: 5).blur(radius: 3).offset(y: 2.5).clipShape(glass)
                    glass.strokeBorder(.black.opacity(0.35), lineWidth: 1)
                }
                .padding(trim)
                .background {
                    RoundedRectangle(cornerRadius: corner + trim * 0.6, style: .continuous)
                        .fill(LinearGradient(colors: [paint.trim, paint.trimShade], startPoint: .top, endPoint: .bottom))
                        .overlay { RoundedRectangle(cornerRadius: corner + trim * 0.6, style: .continuous).strokeBorder(.white.opacity(paint.night ? 0.12 : 1), lineWidth: 1) }
                        .overlay { glass.stroke(glow ? Paint.lamp.opacity(0.38) : .white.opacity(paint.night ? 0.05 : 0.8), lineWidth: 1.5).padding(trim - 1) }
                                }
                .modifier(Grows(from: door, corner: corner + trim * 0.6))
                .shadow(color: .black.opacity(paint.night ? 0.45 : 0.20), radius: 4, y: 3)
            RoundedRectangle(cornerRadius: 2.5)
                .fill(LinearGradient(colors: [glow ? paint.trim.mix(with: Paint.lamp, by: 0.45) : paint.trim, paint.trimShade.mix(with: .black, by: 0.06)], startPoint: .top, endPoint: .bottom))
                .frame(height: trim + 1).padding(.horizontal, -trim)
                .shadow(color: .black.opacity(paint.night ? 0.5 : 0.22), radius: 4, y: 5)
        }
        .background {
            GeometryReader { space in
                let w = space.size.width
                ZStack {
                    RoundedRectangle(cornerRadius: 12).fill(Paint.lamp.opacity(0.55)).frame(width: w + 6, height: space.size.height + 4).position(x: w / 2, y: space.size.height / 2).blur(radius: 16)
                    // Most of it falls down the wall.
                    Ellipse().fill(EllipticalGradient(colors: [.hex(0xFFB547).opacity(0.50), .hex(0xFFB547).opacity(0.13), .clear]))
                        .frame(width: w * 1.35, height: space.size.height * 1.1).position(x: w / 2, y: space.size.height * 1.05)
                }
                .blendMode(.plusLighter).opacity(glow ? 0.8 : 0)
            }
            .allowsHitTesting(false)
        }
    }
}

private struct Grows: ViewModifier {
    let from: (id: String, space: Namespace.ID)?
    let corner: Double
    func body(content: Content) -> some View {
        if let from { content.matchedTransitionSource(id: from.id, in: from.space) { $0.clipShape(.rect(cornerRadius: corner, style: .continuous)) } } else { content }
    }
}

/// The room behind a window with nothing to show: someone's desk, a different one for each name.
struct Room: View {
    let name: String
    let lit: Bool

    var body: some View {
        Canvas { c, s in
            var dice = Dice(name)
            let style = Int(dice.roll() * 4), flip = dice.roll() < 0.5, extra = Int(dice.roll() * 3), w = s.width, h = s.height
            if flip { c.translateBy(x: w, y: 0); c.scaleBy(x: -1, y: 1) }
            let (paper, deep) = [(0xF3BE6B, 0xB8692B), (0xEBA184, 0x9A4A38), (0xC9CB8C, 0x65753F), (0xA9BFC4, 0x40606B)][style] as (UInt32, UInt32)
            let wash = { (hex: UInt32) in lit ? Color.hex(hex) : Color.hex(hex).mix(with: .hex(0x0E2530), by: 0.80) }
            let full = Path(CGRect(origin: .zero, size: s)), lamp = CGPoint(x: w * 0.80, y: h * 0.40)
            c.fill(full, with: .linearGradient(Gradient(colors: [wash(paper), wash(deep)]), startPoint: CGPoint(x: w * 0.75, y: 0), endPoint: CGPoint(x: w * 0.1, y: h * 1.1)))
            // Paper on the wall, in stripes.
            for i in stride(from: 0.0, to: w, by: w * 0.075) { c.fill(Path(CGRect(x: i, y: 0, width: w * 0.0375, height: h)), with: .color(.white.opacity(0.045))) }
            if lit { c.fill(full, with: .radialGradient(Gradient(colors: [.hex(0xFFF3CF).opacity(0.95), .hex(0xFFDF9A).opacity(0.40), .clear]), center: lamp, startRadius: 0, endRadius: w * 0.52)) }
            let dark = Color.hex(lit ? 0x4A2A17 : 0x0B1A1E), wood = Color.hex(lit ? 0x7A4522 : 0x13272B)
            let block = { (x: Double, y: Double, bw: Double, bh: Double, r: Double) in Path(roundedRect: CGRect(x: w * x, y: h * y, width: w * bw, height: h * bh), cornerRadius: h * r) }

            switch extra {
            case 0: // a framed picture
                c.fill(block(0.08, 0.13, 0.17, 0.25, 0.01), with: .color(wood)); c.fill(block(0.093, 0.15, 0.144, 0.21, 0), with: .color(wash(0xF6EBD6)))
                var peak = Path(); peak.move(to: CGPoint(x: w * 0.10, y: h * 0.35)); peak.addLine(to: CGPoint(x: w * 0.15, y: h * 0.22)); peak.addLine(to: CGPoint(x: w * 0.185, y: h * 0.29)); peak.addLine(to: CGPoint(x: w * 0.205, y: h * 0.25)); peak.addLine(to: CGPoint(x: w * 0.23, y: h * 0.35)); peak.closeSubpath()
                c.fill(peak, with: .color(wash(0x3E8468)))
            case 1: // a shelf of books
                c.fill(block(0.05, 0.36, 0.26, 0.03, 0), with: .color(wood))
                var x = 0.065
                for hex in [0xB6463A, 0xE9D9B6, 0x2F7D5B, 0x35566B, 0xD99A3A, 0x7C4A6B] as [UInt32] { let bw = dice.roll(0.018...0.032), bh = dice.roll(0.15...0.22); c.fill(block(x, 0.36 - bh, bw, bh, 0.006), with: .color(wash(hex))); x += bw + 0.004 }
            default: // a plant that hangs
                c.fill(block(0.12, 0.0, 0.006, 0.12, 0), with: .color(dark)); c.fill(block(0.075, 0.12, 0.095, 0.10, 0.03), with: .color(wash(0xE8DCC2)))
                for _ in 0..<13 {
                    let from = CGPoint(x: w * dice.roll(0.08...0.165), y: h * 0.13), to = CGPoint(x: from.x + w * dice.roll(-0.075...0.075), y: h * dice.roll(0.2...0.5))
                    var vine = Path(); vine.move(to: from); vine.addQuadCurve(to: to, control: CGPoint(x: to.x, y: h * 0.12)); c.stroke(vine, with: .color(wash(0x3F7F4F)), style: StrokeStyle(lineWidth: h * 0.022, lineCap: .round))
                }
            }

            // The desk, the Mac on it, its screen on when it is.
            c.fill(block(-0.02, 0.80, 1.04, 0.24, 0), with: .linearGradient(Gradient(colors: [wood.mix(with: .hex(0xFFD08A), by: lit ? 0.35 : 0), wood, dark]), startPoint: CGPoint(x: 0, y: h * 0.80), endPoint: CGPoint(x: 0, y: h * 1.0)))
            let low = name.lowercased(), book = low.contains("book"), all = low.contains("imac"), metal = Color.hex(lit ? 0xD9DAD6 : 0x3A4B4F)
            let screen = book ? CGRect(x: 0.32, y: 0.46, width: 0.31, height: 0.33) : CGRect(x: 0.28, y: 0.30, width: 0.38, height: all ? 0.40 : 0.36)
            c.fill(block(screen.minX - 0.03, 0.815, screen.width + 0.06, 0.03, 0.015), with: .color(.black.opacity(0.28)))
            if book { c.fill(block(screen.minX - 0.03, 0.785, screen.width + 0.06, 0.03, 0.012), with: .color(metal)) } else {
                c.fill(block(screen.midX - 0.03, 0.62, 0.06, 0.19, 0), with: .color(metal.mix(with: .black, by: 0.2))); c.fill(block(screen.midX - 0.075, 0.795, 0.15, 0.022, 0.01), with: .color(metal))
                if !all { c.fill(block(screen.maxX + 0.03, 0.745, 0.10, 0.07, 0.018), with: .color(metal)); c.fill(block(screen.maxX + 0.045, 0.79, 0.008, 0.008, 0), with: .color(lit ? .white : metal)) }
            }
            if lit { var glow = c; glow.addFilter(.blur(radius: w * 0.035)); glow.fill(block(screen.minX, screen.minY, screen.width, screen.height, 0.03), with: .color(.hex(0xCFEFFF).opacity(0.75))) }
            c.fill(block(screen.minX, screen.minY, screen.width, screen.height, 0.028), with: .color(all ? metal : .hex(0x15191B)))
            let face = CGRect(x: w * (screen.minX + 0.012), y: h * (screen.minY + 0.02), width: w * (screen.width - 0.024), height: h * (screen.height - (all ? 0.095 : 0.04)))
            let hues: [UInt32] = [[0x4C7DD6, 0xF2B08A], [0x2E9C8F, 0xDDF0B8], [0x7A5BC0, 0xF7A6A0], [0x2B6CB0, 0x9BE3E0]][Int(dice.roll() * 4)]
            c.fill(Path(roundedRect: face, cornerRadius: h * 0.012), with: lit ? .linearGradient(Gradient(colors: hues.map(Color.hex)), startPoint: face.origin, endPoint: CGPoint(x: face.maxX, y: face.maxY)) : .color(.hex(0x0A1214)))
            if lit {
                c.fill(Path(CGRect(x: face.minX, y: face.minY, width: face.width, height: face.height * 0.05)), with: .color(.white.opacity(0.45)))
                c.fill(Path(roundedRect: CGRect(x: face.minX + face.width * 0.14, y: face.minY + face.height * 0.2, width: face.width * 0.5, height: face.height * 0.52), cornerRadius: h * 0.012), with: .color(.white.opacity(0.93)))
                for i in 0..<3 { c.fill(Path(CGRect(x: face.minX + face.width * 0.19, y: face.minY + face.height * (0.31 + 0.1 * Double(i)), width: face.width * [0.24, 0.36, 0.30][i], height: face.height * 0.025)), with: .color(.black.opacity(0.28))) }
            }

            // The lamp.
            c.fill(block(0.795, 0.48, 0.012, 0.32, 0), with: .color(dark)); c.fill(block(0.755, 0.79, 0.09, 0.022, 0.01), with: .color(dark))
            var hood = Path(); hood.move(to: CGPoint(x: w * 0.765, y: h * 0.29)); hood.addLine(to: CGPoint(x: w * 0.837, y: h * 0.29)); hood.addLine(to: CGPoint(x: w * 0.872, y: h * 0.50)); hood.addLine(to: CGPoint(x: w * 0.730, y: h * 0.50)); hood.closeSubpath()
            c.fill(hood, with: lit ? .linearGradient(Gradient(colors: [.hex(0xFFE9B4), .hex(0xFFFBEE)]), startPoint: CGPoint(x: 0, y: h * 0.29), endPoint: CGPoint(x: 0, y: h * 0.5)) : .color(.hex(0x2C4247)))
            c.fill(block(0.15, 0.725, 0.05, 0.085, 0.012), with: .color(wash(0xE7EDE6))) // a mug
        }
        .overlay { Glint() }
    }
}

/// Daylight caught by the glass.
struct Glint: View {
    var body: some View { LinearGradient(stops: [.init(color: .white.opacity(0.20), location: 0), .init(color: .white.opacity(0.06), location: 0.30), .init(color: .clear, location: 0.31), .init(color: .clear, location: 0.40), .init(color: .white.opacity(0.07), location: 0.41), .init(color: .clear, location: 0.52)], startPoint: .topLeading, endPoint: .bottomTrailing) }
}

/// Blinds that gather at the top as they go up, with the room's light behind them.
struct Blinds: View, @MainActor Animatable {
    var raised: Double
    let lit: Bool
    var animatableData: Double { get { raised } set { raised = newValue } }

    var body: some View {
        Canvas { c, s in
            let slats = max(8, Int(s.height / 9)), drop = s.height * (1 - raised), step = drop / Double(slats)
            if raised == 0 { c.fill(Path(CGRect(origin: .zero, size: s)), with: .color(lit ? .hex(0xFFD27A) : .hex(0x0B1A1E))) }
            for i in 0..<slats {
                let r = CGRect(x: 0, y: Double(i) * step, width: s.width, height: step * 0.86)
                c.fill(Path(r), with: .linearGradient(Gradient(colors: lit ? [.hex(0xF6E3BC), .hex(0xE2C48C), .hex(0xBD9558)] : [.hex(0x6D8780), .hex(0x4B645E), .hex(0x33484A)]), startPoint: r.origin, endPoint: CGPoint(x: 0, y: r.maxY)))
            }
            // The lamp shows through where it stands.
            if lit { c.blendMode = .plusLighter; c.fill(Path(CGRect(x: 0, y: 0, width: s.width, height: drop)), with: .radialGradient(Gradient(colors: [.hex(0xFFC868).opacity(0.34), .clear]), center: CGPoint(x: s.width * 0.70, y: s.height * 0.5), startRadius: 0, endRadius: s.width * 0.48)); c.blendMode = .normal }
            for x in [0.17, 0.83] { c.fill(Path(CGRect(x: s.width * x, y: 0, width: 1.5, height: drop)), with: .color(.hex(0x7C6840).opacity(0.65))) }
            c.fill(Path(CGRect(x: 0, y: drop - 5, width: s.width, height: 5)), with: .color(lit ? .hex(0xF3E4C2) : .hex(0x5D7771)))
        }
        .opacity(raised >= 1 ? 0 : 1)
    }
}

/// Ice that grows in from the corners of the glass and leaves the middle clear.
struct Ice: View, @MainActor Animatable {
    var grown: Double
    var animatableData: Double { get { grown } set { grown = newValue } }

    var body: some View {
        Canvas { c, s in
            let reach = min(s.width * 0.30, s.height * 0.52)
            for (x, y, k) in [(0.0, 0.0, 1.0), (1.0, 0.0, 0.72), (0.0, 1.0, 0.80), (1.0, 1.0, 1.08)] {
                let at = CGPoint(x: x * s.width, y: y * s.height)
                c.fill(Path(CGRect(origin: .zero, size: s)), with: .radialGradient(Gradient(colors: [.hex(0xF2FAFF).opacity(0.88), .hex(0xD9ECF8).opacity(0.42), .clear]), center: at, startRadius: 0, endRadius: max(1, reach * k * grown)))
            }
            var fine = Path(), stems = Path(), dice = Dice(5)
            for (x, y, k) in [(0.0, 0.0, 1.0), (1.0, 0.0, 0.72), (0.0, 1.0, 0.80), (1.0, 1.0, 1.08)] {
                let inward = atan2(0.5 - y, (0.5 - x) * s.width / s.height)
                for i in 0..<8 {
                    let a = inward + (Double(i) - 3.5) * 0.23 + dice.roll(-0.09...0.09)
                    fern(&stems, &fine, CGPoint(x: x * s.width + dice.roll(-9...9), y: y * s.height + dice.roll(-9...9)), a, reach * k * dice.roll(0.55...1.25) * grown, dice.roll(-0.9...0.9), &dice)
                }
            }
            // Short needles along the edges between them.
            for i in 0..<34 {
                let along = dice.roll(), side = i % 4, l = reach * dice.roll(0.10...0.30) * grown
                let at = [CGPoint(x: along * s.width, y: 0), CGPoint(x: along * s.width, y: s.height), CGPoint(x: 0, y: along * s.height), CGPoint(x: s.width, y: along * s.height)][side]
                fern(&stems, &fine, at, [1.57, -1.57, 0, 3.14][side] + dice.roll(-0.5...0.5), l, 0, &dice)
            }
            let u = max(0.6, s.width / 360)
            var under = c; under.translateBy(x: 0, y: 0.8 * u)
            under.stroke(stems, with: .color(.hex(0x2A5A7A).opacity(0.35)), lineWidth: 0.9 * u)
            c.stroke(fine, with: .color(.hex(0xF4FBFF).opacity(0.80)), style: StrokeStyle(lineWidth: 0.6 * u, lineCap: .round))
            c.stroke(stems, with: .color(.white.opacity(0.92)), style: StrokeStyle(lineWidth: 0.75 * u, lineCap: .round))
        }
        .allowsHitTesting(false)
    }

    /// One frond: a stem that bends a little, with leaves at sixty degrees that shorten to its tip and carry their own.
    private func fern(_ stems: inout Path, _ fine: inout Path, _ from: CGPoint, _ angle: Double, _ length: Double, _ bend: Double, _ dice: inout Dice) {
        let steps = max(3, Int(length / 3.4))
        var at = from, a = angle
        stems.move(to: at)
        for i in 0..<steps {
            a += bend / Double(steps)
            at = CGPoint(x: at.x + cos(a) * length / Double(steps), y: at.y + sin(a) * length / Double(steps))
            stems.addLine(to: at)
            let t = Double(i) / Double(steps), leaf = length * 0.34 * (1 - t) * (0.45 + 0.55 * min(1, t * 5)) * dice.roll(0.65...1.1)
            for side in [-1.0, 1.0] {
                let b = a + side * 1.047, tip = CGPoint(x: at.x + cos(b) * leaf, y: at.y + sin(b) * leaf)
                fine.move(to: at); fine.addLine(to: tip)
                for q in [0.35, 0.6, 0.8] where leaf > 6 {
                    let m = CGPoint(x: at.x + cos(b) * leaf * q, y: at.y + sin(b) * leaf * q), l = leaf * 0.34 * (1.1 - q)
                    for turn in [-1.047, 1.047] { fine.move(to: m); fine.addLine(to: CGPoint(x: m.x + cos(b + turn) * l, y: m.y + sin(b + turn) * l)) }
                }
            }
            stems.move(to: at)
        }
    }
}
