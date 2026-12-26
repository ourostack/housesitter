import HousesitterKit
import OuroHX
import SwiftUI

extension EnvironmentValues {
    /// Where the sun is now, for everything it shines on.
    @Entry var sun = Sun(.now)
    /// What New Year's Eve brings outside, if anything.
    @Entry var newYear = NewYear.ordinary
}

extension Paint {
    init(_ scheme: ColorScheme) { night = scheme == .dark }
    static let theme = OuroTokens.pearl.withPrimary(light: .hex(0x2A7554), dark: .hex(0x7FD1AC))
        .withBackground(light: Paint(night: false).wall, dark: Paint(night: true).wall)
}

/// The house, with some words in its gable and what stands inside.
struct Housefront<Inside: View>: View {
    let words: String
    /// What to say instead when a long name makes that too long for the gable: in two lines, else without the name.
    var lines: String?
    var short: String?
    var busy = false
    @ViewBuilder let inside: Inside
    @Environment(\.colorScheme) private var scheme
    @Environment(\.sun) private var sun
    @Environment(\.low) private var low

    var body: some View {
        let paint = Paint(scheme)
        Shell(paint: paint, sun: sun, busy: busy, roof: low ? 102 : 124) {
            VStack(spacing: 16) {
                ViewThatFits(in: .horizontal) {
                    Text(words).lineLimit(1).padding(.horizontal, 38)
                    // The gable is wider where the second line is.
                    if let lines { Text(lines).font(.title3.bold()).lineLimit(2).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 16) }
                    if let short { Text(short).lineLimit(1).padding(.horizontal, 38) }
                    Text(words).lineLimit(1).minimumScaleFactor(0.5).padding(.horizontal, 38)
                }
                    .font(.title2.bold()).foregroundStyle(paint.ink)
                    .contentTransition(.opacity).frame(height: 40).dynamicTypeSize(...DynamicTypeSize.accessibility1)
                    .accessibilityAddTraits(.isHeader)
                inside
            }
            .padding(.top, low ? 57 : 78).padding(.horizontal, 26).padding(.bottom, 30)
        }
        .padding(.top, low ? 16 : 74).padding(.horizontal, 30)
        .frame(maxWidth: 460)
    }
}

/// One Mac's window: its screen, blinds where that is private, or the room where there is none to see. It is lit once the
/// Mac has answered, and dark until then or where no Mac is known yet.
struct Window: View {
    let mac: Mac?
    var corner = 5.0
    var trim = 7.0
    /// How far the blinds are up.
    var raised = 0.0
    var door: (id: String, space: Namespace.ID)?
    var screen: Screen?
    /// As large as every other window, rather than the shape of its Mac's screen.
    var even = false
    @State private var grown = 0.0
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        let lit = mac?.lit ?? false, frozen = mac?.frozen ?? false
        let blinds = mac.map { $0.kvm != nil && $0.isPrivate } ?? false
        let live = screen?.seen == nil ? nil : screen
        Casing(paint: Paint(scheme), lit: lit && !frozen, corner: corner, trim: trim, door: door) {
            Color.clear.aspectRatio((even ? nil : live?.live.size) ?? CGSize(width: 16, height: 9), contentMode: .fit)
                .overlay {
                    ZStack {
                        if let live {
                            Picture(screen: live).background(.black).saturation(frozen ? 0.4 : mac?.lost == true ? 0 : 1).opacity(mac?.lost == true ? 0.45 : 1).transition(.opacity)
                        } else if !blinds {
                            Room(name: mac?.name ?? "", lit: lit).transition(.opacity)
                        }
                        if blinds { Blinds(raised: raised, lit: lit) }
                        if frozen { Ice(grown: grown).onAppear { withAnimation(still ? nil : .easeOut(duration: 2.6)) { grown = 1 } } }
                    }
                }
        }
        .ouroAnimation(.slow, value: lit)
        .ouroAnimation(.slow, value: live == nil)
        .accessibilityHidden(true)
    }
}

extension Mac {
    /// Whether it answered, and is awake. A window lights up when it does.
    var lit: Bool { reached && !lost && !empty && (tone == .good || tone == .warn) }
    var frozen: Bool { word == "Frozen" && !lost }
    var off: Bool { word == "Off" && !lost }
    /// A work Mac's screen is fetched only once you go to its window.
    var isPrivate: Bool { kind != "personal" }
    var showsPicture: Bool { mayControl && !isPrivate }

    /// How it is, when there is something to say: a Mac that is fine just has its light on.
    var news: String? {
        if lost { return "Can’t reach it right now" }
        if needsYou { return since.map { "\(state) since \(Date(milliseconds: $0).short)" } ?? state }
        if plugOff { return "Its smart plug is off" }
        return work?.now?.text ?? (tone == .good || !reached ? nil : word)
    }
}

extension Date {
    init(milliseconds: Double) { self.init(timeIntervalSince1970: milliseconds / 1000) }

    /// "2 minutes ago". What has just come is not "in 0 seconds".
    var ago: String { timeIntervalSinceNow > -60 ? "less than a minute ago" : formatted(.relative(presentation: .named)) }

    /// A time today or last night, else the day.
    var short: String {
        let calendar = Calendar.current
        if calendar.isDateInToday(self) || timeIntervalSinceNow > -12 * 3600 { return formatted(date: .omitted, time: .shortened) }
        if calendar.isDateInYesterday(self) { return "yesterday" }
        return timeIntervalSinceNow > -6 * 86400 ? formatted(.dateTime.weekday(.wide)) : formatted(.dateTime.month(.abbreviated).day())
    }
}
