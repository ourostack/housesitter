import HousesitterKit
import OuroHX
import SwiftUI

/// The app icon's house and its colours, by day and by night.
struct House {
    let night: Bool
    init(_ scheme: ColorScheme) { night = scheme == .dark }

    var sky: LinearGradient { LinearGradient(colors: night ? [.hex(0x06140E), .hex(0x0E2A1F)] : [.hex(0x4BA57F), .hex(0x2F7D5B)], startPoint: .top, endPoint: .bottom) }
    var wall: Color { night ? .hex(0x1B3D2F) : .white }
    var frame: Color { night ? .hex(0x0C2219) : .hex(0xD3E2DA) }
    var ink: Color { night ? .hex(0xEAF5EF) : .hex(0x12352A) }
    var soft: Color { night ? .hex(0xA9CBBB) : .hex(0x486A5E) }
    var alarm: Color { night ? .hex(0xFF9A90) : .hex(0xB3261E) }
    static let lamp = Color.hex(0xFFC65C)

    static let theme = OuroTokens.pearl.withPrimary(light: .hex(0x2A7554), dark: .hex(0x7FD1AC))
}

extension Color {
    static func hex(_ h: UInt32) -> Color { Color(red: Double(h >> 16 & 255) / 255, green: Double(h >> 8 & 255) / 255, blue: Double(h & 255) / 255) }
}

/// The icon's roof: low, with round eaves that stand out past the walls.
struct Roof: Shape {
    func path(in r: CGRect) -> Path {
        let k = 13.0, eave = CGPoint(x: r.maxX + 6, y: r.maxY - 2 * k + 4), other = CGPoint(x: r.minX - 6, y: eave.y)
        var p = Path()
        p.move(to: CGPoint(x: r.midX, y: r.minY))
        p.addArc(tangent1End: eave, tangent2End: CGPoint(x: r.maxX, y: r.maxY), radius: k)
        p.addArc(tangent1End: CGPoint(x: r.maxX, y: r.maxY), tangent2End: CGPoint(x: r.midX, y: r.maxY), radius: k)
        p.addArc(tangent1End: CGPoint(x: r.minX, y: r.maxY), tangent2End: other, radius: k)
        p.addArc(tangent1End: other, tangent2End: CGPoint(x: r.midX, y: r.minY), radius: k)
        p.closeSubpath()
        return p
    }
}

/// A house with its roof, some words in the gable, and what stands inside.
struct Housefront<Inside: View>: View {
    let words: String
    @ViewBuilder let inside: Inside
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let house = House(scheme)
        VStack(spacing: 0) {
            Roof().fill(house.wall).frame(height: 120).padding(.horizontal, 8)
                .overlay(alignment: .bottom) {
                    Text(words).font(.title2.bold()).foregroundStyle(house.ink).lineLimit(1).minimumScaleFactor(0.6)
                        .contentTransition(.opacity).padding(.horizontal, 64).padding(.bottom, 12)
                        .accessibilityAddTraits(.isHeader)
                }
            inside
                .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 24)
                .frame(maxWidth: .infinity)
                .background(house.wall, in: UnevenRoundedRectangle(bottomLeadingRadius: 34, bottomTrailingRadius: 34, style: .continuous))
                .padding(.horizontal, 24)
        }
        .frame(maxWidth: 460)
    }
}

/// One Mac's window: its screen, blinds where that is private, or plain panes where there is none to see. It is lit
/// once the Mac has answered, and dark until then or where no Mac is known yet.
struct Window: View {
    let mac: Mac?
    var corner = 12.0
    /// How far the blinds are up.
    var raised = 0.0
    var screen: Screen?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let lit = mac?.lit ?? false, frozen = mac?.frozen ?? false
        let blinds = mac.map { $0.kvm != nil && $0.isPrivate } ?? false
        let size = screen?.seen == nil ? CGSize(width: 16, height: 9) : screen!.live.size
        Color.clear.aspectRatio(size, contentMode: .fit)
            .overlay {
                ZStack {
                    LinearGradient(colors: lit ? [.hex(0xFFE3A6), .hex(0xFFBF62)] : [.hex(0x3A5A4D), .hex(0x203D32)], startPoint: .top, endPoint: .bottom)
                    if let screen, screen.seen != nil {
                        Picture(screen: screen).background(.black).saturation(frozen ? 0.25 : 1).transition(.opacity)
                    } else if !blinds {
                        Panes().stroke(House(scheme).frame, lineWidth: 4)
                    }
                    if blinds { Blinds(raised: raised, lit: lit) }
                    if frozen { Frost() }
                }
            }
            .clipShape(.rect(cornerRadius: corner, style: .continuous))
            .padding(5)
            .background(House(scheme).frame, in: RoundedRectangle(cornerRadius: corner + 5, style: .continuous))
            .shadow(color: House.lamp.opacity(scheme == .dark && lit && !frozen ? 0.38 : 0), radius: 22)
            .ouroAnimation(.slow, value: lit)
            .ouroAnimation(.slow, value: screen?.seen == nil)
            .accessibilityHidden(true)
    }
}

private struct Panes: Shape {
    func path(in r: CGRect) -> Path {
        Path { p in
            p.move(to: CGPoint(x: r.midX, y: r.minY)); p.addLine(to: CGPoint(x: r.midX, y: r.maxY))
            p.move(to: CGPoint(x: r.minX, y: r.midY)); p.addLine(to: CGPoint(x: r.maxX, y: r.midY))
        }
    }
}

/// Blinds that gather at the top as they go up.
private struct Blinds: View, @MainActor Animatable {
    var raised: Double
    let lit: Bool
    var animatableData: Double { get { raised } set { raised = newValue } }

    var body: some View {
        Canvas { c, s in
            let slats = 12, drop = s.height * (1 - raised), h = drop / Double(slats)
            let day: [Color] = lit ? [.hex(0xFAF4E6), .hex(0xDDD0B5)] : [.hex(0x7E9187), .hex(0x5F7369)]
            for i in 0..<slats {
                let r = CGRect(x: 0, y: Double(i) * h, width: s.width, height: h * 0.85)
                c.fill(Path(r), with: .linearGradient(Gradient(colors: day), startPoint: r.origin, endPoint: CGPoint(x: 0, y: r.maxY)))
            }
            for x in [0.2, 0.8] { c.fill(Path(CGRect(x: s.width * x, y: 0, width: 1.5, height: drop)), with: .color(.hex(0x8D7F63).opacity(0.6))) }
        }
        .opacity(raised >= 1 ? 0 : 1)
    }
}

/// Ice at the edges of the glass. The picture under it stays readable.
private struct Frost: View {
    var body: some View {
        GeometryReader { space in
            Rectangle().strokeBorder(.white, lineWidth: space.size.width * 0.02).blur(radius: space.size.width * 0.012)
        }
    }
}

extension Mac {
    /// Whether it answered, and is awake. A window lights up when it does.
    var lit: Bool { reached && !lost && (tone == .good || tone == .warn) }
    var frozen: Bool { word == "Frozen" }
    /// A work Mac's screen is fetched only once you go to its window.
    var isPrivate: Bool { kind != "personal" }
    var showsPicture: Bool { mayControl && !isPrivate }

    /// Whose it is, so two of a kind can be told apart.
    var whose: String? {
        switch (agent, kind) {
        case (let agent?, "work"): "\(agent)’s work Mac"
        case (let agent?, _): "\(agent)’s Mac"
        case (nil, let kind?): "\(kind.capitalized) Mac"
        case (nil, nil): nil
        }
    }

    /// How it is, in one line.
    var line: String {
        if lost { return "Can’t reach it right now" }
        if needsYou { return since.map { "\(word) since \(Date(milliseconds: $0).short)" } ?? word }
        if let now = work?.now { return now.text }
        // It tells of itself, so say when it last did.
        if kvm == nil, let at, tone == .good { return "\(word), heard \(Date(milliseconds: at).formatted(.relative(presentation: .named)))" }
        return word
    }
}

extension Date {
    init(milliseconds: Double) { self.init(timeIntervalSince1970: milliseconds / 1000) }

    /// A time today, else the day.
    var short: String {
        let calendar = Calendar.current
        if calendar.isDateInToday(self) { return formatted(date: .omitted, time: .shortened) }
        if calendar.isDateInYesterday(self) { return "yesterday" }
        return timeIntervalSinceNow > -6 * 86400 ? formatted(.dateTime.weekday(.wide)) : formatted(.dateTime.month(.abbreviated).day())
    }
}
