import CoreMotion
import HousesitterKit
import OuroHX
import SwiftUI

/// The house: every Mac a window, and Housesitter to ask.
struct HomeView: View {
    @Environment(Fleet.self) private var fleet
    @Environment(Alerts.self) private var alerts
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    /// An alert or Control Center over the app is not leaving it.
    private var here: Bool { phase != .background }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(Screens.self) private var screens
    @State private var path: [Mac.ID] = []
    @State private var asking: Asking?
    @State private var atDesk = false
    @State private var atAsked = false
    /// Where you are in what you asked for. Here, because folding an iPhone Duo builds its sheet again.
    @State private var askedPath: [String] = []
    @State private var askedAbout: Asking?
    @State private var controlling: Mac.ID?
    /// The Mac whose screen has the whole phone, to watch.
    @State private var full: Mac.ID?
    /// Whether you have been to a window before, on this phone.
    @AppStorage("looked") private var looked = false
    @State private var sun = Sun(.scene)
    @State private var newYear = NewYear(.scene)
    /// Whether the phone itself is set to dark. Only its screen says: the window's colours are the ones set below.
    @State private var dark = Self.phoneIsDark
    @Namespace private var windows

    var body: some View {
        OuroFoldReader { posture, _ in
            rooms(posture)
                .ouroFoldSheet(item: $asking, closeLabel: nil) { TalkView(sitter: $0.sitter, about: $0.about, starting: $0.starting) }
                .ouroFoldSheet(isPresented: $atAsked, closeLabel: nil) { AskedView(path: $askedPath, asking: $askedAbout) }
                .onChange(of: atAsked) { if !atAsked { (askedPath, askedAbout) = ([], nil) } }
                .ouroFoldSheet(isPresented: $atDesk, closeLabel: nil) { DeskView() }
        }
        .environment(\.sun, sun.dimmed(dark))
        // Trouble is never dressed up.
        .environment(\.newYear, fleet.macs.contains(where: \.inTrouble) ? .ordinary : newYear)
        // It is dark once the sun is down, and in the room you control a Mac from. By day it says light: left to itself,
        // iOS opens with a white clock, too faint on this sky.
        .preferredColorScheme(controlling == nil && sun.isUp && !dark ? .light : .dark)
        // Nothing announces a change of the screen's setting, and a foldable's screen changes a moment after you come back.
        .task(id: phase) {
            while phase != .background, !Task.isCancelled {
                dark = Self.phoneIsDark
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .task(id: here) {
            while here, !Task.isCancelled {
                let now = Date.scene
                withAnimation(.easeInOut(duration: 2)) { (sun, newYear) = (Sun(now), NewYear(now)) }
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .onOpenURL { url in
            guard let kvm = KVM(link: url) else { return }
            Task { try? await fleet.add(kvm) }
        }
        .task(id: here) { if here { await fleet.follow() } }
        .task(id: here) {
            guard here else { return }
            await alerts.start() // it may have been turned on or off in Settings meanwhile
            await alerts.follow(fleet)
        }
        .onChange(of: alerts.tapped, initial: true) { follow() }
        .onChange(of: fleet.sitter == nil) { follow() }
        .onChange(of: asking == nil) { if $1 { Task { await fleet.refreshAsks() } } } // you may just have given it leave
        .onChange(of: fleet.sitter?.kvm, initial: true) { if let kvm = $1 { Told.keep(kvm) } }
    }

    private static var phoneIsDark: Bool {
        if UserDefaults.standard.bool(forKey: "dark") { return true } // a UI test's dark phone, as it can name the hour
        let scene = UIApplication.shared.connectedScenes.first { $0 is UIWindowScene } as? UIWindowScene
        return (scene?.screen.traitCollection ?? .current).userInterfaceStyle == .dark
    }

    /// Whether a Mac you control, or one shown full screen, lies over everything else.
    private var covered: Bool { controlling != nil || full != nil }

    /// Open like a book, a foldable has the house on one page and the Mac you are at on the other.
    private func rooms(_ posture: OuroFoldPosture) -> some View {
        ZStack {
            Group {
                if let book = posture.book, !fleet.macs.isEmpty {
                    // One page of its own, with nowhere to go, because only a stack's page can be hidden.
                    NavigationStack {
                        HStack(spacing: book.fold.width) {
                            front(beside: true) { path = [$0] }.frame(width: book.first.width)
                            ZStack {
                                Wall()
                                if let id = path.last ?? facing { MacView(id: id, asking: $asking, controlling: $controlling, full: $full).id(id).transition(.opacity) }
                            }
                            .ouroAnimation(.slow, value: path.last ?? facing) // the house stays, so the Mac beside it fades into the next
                        }
                        .modifier(Sky())
                        .background { Unspoken(hidden: covered).allowsHitTesting(false) }
                        .toolbarVisibility(.hidden, for: .navigationBar)
                    }
                } else {
                    NavigationStack(path: $path) {
                        Group { if fleet.macs.isEmpty, !fleet.hasOffNetworkReports, fleet.wantedTrouble == nil { Arrival() } else { front { path.append($0) } } }
                            .toolbarVisibility(.hidden, for: .navigationBar)
                            .navigationDestination(for: Mac.ID.self) { id in
                                PushedPage {
                                    MacView(id: id, asking: $asking, controlling: $controlling, full: $full)
                                        .background {
                                            if #unavailable(iOS 27.2) { HomeBackLabel().allowsHitTesting(false) }
                                            Unspoken(hidden: covered).allowsHitTesting(false)
                                        }
                                        .navigationTransition(.zoom(sourceID: id, in: windows))
                                }
                            }
                    }
                }
            }
            if let full, let mac = fleet.macs.first(where: { $0.id == full }) {
                FullScreen(mac: mac, screen: screens[full]) { withOuroAnimation(.base, reduceMotion: still) { self.full = nil } }.transition(.opacity)
            }
            if let controlling, let mac = fleet.macs.first(where: { $0.id == controlling }), let kvm = mac.address {
                ControlView(mac: mac, kvm: kvm) { withOuroAnimation(.base, reduceMotion: still) { self.controlling = nil } }
                    .transition(.opacity)
            }
        }
    }

    /// The Mac beside the house before you pick one: one that needs you, else the first with a screen to see.
    private var facing: Mac.ID? {
        (fleet.macs.first { $0.needsYou } ?? fleet.macs.first(where: \.mayControl))?.id
    }

    /// Goes where a tapped notification points, once it is known who to talk to. You let go of a Mac first.
    private func follow() {
        guard let tapped = alerts.tapped else { return }
        (atDesk, atAsked) = (false, false)
        if tapped == .mac { (asking, path) = (nil, []) } else {
            guard let sitter = fleet.sitter else { return }
            if asking == nil { asking = Asking(sitter: sitter) }
        }
        (controlling, full, alerts.tapped) = (nil, nil, nil)
    }

    private func front(beside: Bool = false, open: @escaping (Mac.ID) -> Void) -> some View {
        ScrollView {
            VStack(spacing: 18) {
                Housefront(words: fleet.gable.words, lines: fleet.gable.lines, short: fleet.gable.short, busy: fleet.macs.contains { $0.work?.now != nil }) {
                    if !looked, fleet.macs.contains(where: \.mayControl) {
                        Text("Tap a Mac to see its details. Looking won’t disturb it.")
                            .font(.subheadline).foregroundStyle(Paint(scheme).soft).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if fleet.reachedAny == false, fleet.identityTrouble.isEmpty {
                        Text(fleet.tailscaleOff ? "Turn on Tailscale on this phone, signed in to the same network as the boxes beside your Macs." : "This phone hasn’t reached a box beside your Macs. Check Tailscale on this phone and the boxes’ power and connection. This keeps trying.")
                            .font(.subheadline).foregroundStyle(Paint(scheme).soft)
                    }
                    if needs > 0 { asked }
                    Floors(macs: fleet.macs, windows: windows, looks: here && (beside || path.isEmpty), away: fleet.identityTrouble.isEmpty ? fleet.reachedAny == false : fleet.identityTroubleEverywhere) { looked = true; open($0) }
                    // Not before the first look: one thing to read at a time. Once you have said no to notifications, its work comes first.
                    if needs == 0, looked || fleet.hasOffNetworkReports || fleet.wantedTrouble != nil { asked }
                    if alerts.allowed == false { desk }
                    if !fleet.macs.isEmpty, looked || alerts.answerShown || !fleet.macs.contains(where: { $0.mayControl || $0.unheard }) {
                        offer.font(.subheadline).foregroundStyle(Paint(scheme).soft).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if alerts.allowed != false { desk }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.bottom, 26)
            .modifier(OnTheGround())
        }
        .refreshable { await fleet.refresh() }
        .modifier(Grounds())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let sitter = fleet.sitter {
                AskField("Ask Housesitter") { asking = Asking(sitter: sitter) }.frame(maxWidth: 412).padding(.horizontal, 24).padding(.bottom, 4)
            }
        }
        .ignoresSafeArea(.keyboard) // nothing is typed here
    }

    private var needs: Int { fleet.reachedAny == false && !fleet.hasOffNetworkReports ? 0 : fleet.wanted?.needsYou ?? 0 }

    /// What you asked your agents for: what needs you, else how many things are at each point.
    @ViewBuilder private var asked: some View {
        if let trouble = fleet.wantedTrouble, !fleet.hasOffNetworkReports {
            HouseNote(lead: "Can’t read off-network reports", text: trouble, alarm: true) { atAsked = true }
        } else if fleet.reachedAny != false || fleet.hasOffNetworkReports, let wanted = fleet.wanted, wanted.told {
            if needs > 0 {
                HouseNote(lead: "What you asked for", text: needs == 1 ? "One thing needs you" : "\(needs) things need you", more: wanted.first, alarm: true) { atAsked = true }
            } else {
                HouseNote(lead: "What you asked for", text: wanted.counts, more: wanted.nothingWaits(fleet.macs)) { atAsked = true }
            }
        }
    }

    /// What Housesitter itself is working on, else what is on hold, else what it did last and when.
    @ViewBuilder private var desk: some View {
        if looked, fleet.reachedAny != false, fleet.sitterDown == nil, let desk = fleet.desk {
            if let now = desk.now {
                HouseNote(lead: "Housesitter is working on", text: now.text, more: onHold(desk.held.count)) { atDesk = true }
            } else if let held = desk.held.first {
                HouseNote(lead: "Housesitter has this on hold", text: held.text, more: onHold(desk.held.count - 1)) { atDesk = true }
            } else if let last = desk.past.first {
                HouseNote(lead: "Housesitter’s latest work, \(last.date.short)", text: last.text) { atDesk = true }
            }
        }
    }

    /// How many things it can't go on with yet, besides the one it names.
    private func onHold(_ more: Int) -> String? { more == 0 ? nil : more == 1 ? "One more thing is on hold" : "\(more) more things are on hold" }

    /// Notifications, until they are on. After a no, iOS leaves only its Settings to turn them on.
    @ViewBuilder private var offer: some View {
        if let trouble = alerts.trouble { Text(trouble) } else if alerts.allowed == nil, alerts.answerShown {
            VStack(alignment: .leading, spacing: 4) {
                Button { Task { await alerts.ask() } } label: { Label("Get told when a Mac needs you", systemImage: "bell").multilineTextAlignment(.leading) }
                    .fontWeight(.semibold).foregroundStyle(.tint).frame(minHeight: 44)
                Text("Mac alerts, answers, and requests for your OK, even when you leave the app.")
                    .font(.footnote).foregroundStyle(Paint(scheme).soft)
            }
        } else if alerts.allowed == false {
            ViewThatFits(in: .horizontal) { HStack { off }; VStack(alignment: .leading, spacing: 0) { off } }
        }
    }

    @ViewBuilder private var off: some View {
        Text("Notifications are off.")
        Button { openURL(URL(string: UIApplication.openNotificationSettingsURLString)!) } label: { Text("Open Settings").multilineTextAlignment(.leading) }.fontWeight(.semibold).foregroundStyle(.tint).frame(minHeight: 44)
    }
}

/// Makes a page that's pushed, and reads nothing itself: on iOS 27.2 a pushed page that reads an `@Environment(\.…)` value
/// itself can freeze the app as it opens (ouro-ui-apple#598). Ouro UI's `OuroPushedPage` replaces it once it's released.
struct PushedPage<Page: View>: View {
    @ViewBuilder var page: () -> Page

    var body: some View { page() }
}

/// iOS 27.1 leaves Back unnamed on the cover. The phone can fold while the Mac is already on top.
private struct HomeBackLabel: UIViewControllerRepresentable {
    @Environment(\.ouroFoldPosture) private var posture

    final class Controller: UIViewController {
        private weak var home: UINavigationItem?
        private var original: UIBarButtonItem?
        private let back = UIBarButtonItem(title: "", style: .plain, target: nil, action: nil)
        var closed = false { didSet { reconcile() } }

        override func viewIsAppearing(_ animated: Bool) {
            super.viewIsAppearing(animated)
            reconcile()
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            reconcile()
        }

        private func reconcile() {
            // UIKit takes the Back button from the item just below the visible page.
            let item = closed ? navigationController?.navigationBar.backItem : nil
            guard item !== home else { return }
            if home?.backBarButtonItem === back { home?.backBarButtonItem = original }
            home = item
            original = item?.backBarButtonItem
            back.accessibilityLabel = String(localized: "Back to Home")
            item?.backBarButtonItem = back
        }
    }

    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.closed = posture == .closed }
    static func dismantleUIViewController(_ controller: Controller, coordinator: Void) { controller.closed = false }
}

/// Hides the page it is behind, and the bar with its Back button, from VoiceOver while something covers them.
///
/// `accessibilityHidden` can't: around the stack it leaves the page and Back to be found and undoes this, and on the page
/// it leaves the buttons at the bottom (seen on iOS 26.4, and on an open Duo's 27.1).
private struct Unspoken: UIViewControllerRepresentable {
    var hidden: Bool

    final class Controller: UIViewController {
        // Kept, because leaving the page takes the stack away from it before it can be told.
        private weak var stack: UINavigationController?
        var hidden = false { didSet { tell() } }

        // Folding a Duo while you control a Mac makes the page again, already covered and not yet in its stack.
        override func viewIsAppearing(_ animated: Bool) {
            super.viewIsAppearing(animated)
            tell()
        }

        private func tell() {
            stack = navigationController ?? stack
            guard let stack else { return }
            stack.navigationBar.accessibilityElementsHidden = hidden
            var page: UIViewController = self
            while let outer = page.parent, outer !== stack { page = outer }
            page.view.accessibilityElementsHidden = hidden
        }
    }

    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.hidden = hidden }
    static func dismantleUIViewController(_ controller: Controller, coordinator: Void) { controller.hidden = false }
}

/// What the conversation was opened from.
struct Asking: Identifiable {
    var sitter: Fleet.Sitter
    var about: String?
    /// What the message box says before you write.
    var starting = ""
    var id: String { "\(about ?? "")\n\(starting)" }
}

struct Sky: ViewModifier {
    @Environment(\.sun) private var sun
    @Environment(\.newYear) private var newYear
    func body(content: Content) -> some View { content.background { Leaning(sun: sun, newYear: newYear) } }
}

/// The view outside, which shifts a little behind the house as you turn the phone.
private struct Leaning: View {
    let sun: Sun
    let newYear: NewYear
    @State private var lean = CGPoint.zero
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Outdoors(sun: sun, newYear: newYear, lean: lean)
            .task(id: still || phase != .active) {
                guard !still, phase == .active else { return withAnimation(.easeOut) { lean = .zero } }
                let motion = CMMotionManager()
                guard motion.isDeviceMotionAvailable else { return }
                motion.startDeviceMotionUpdates()
                defer { motion.stopDeviceMotionUpdates() }
                var usual: CGPoint?
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(33))
                    guard let g = motion.deviceMotion?.gravity else { continue }
                    // However it is held becomes the middle again within a few seconds.
                    var held = usual ?? CGPoint(x: g.x, y: g.y)
                    held.x += (g.x - held.x) * 0.012; held.y += (g.y - held.y) * 0.012
                    usual = held
                    let to = { (v: Double) in max(-1, min(1, v * 2.4)) }
                    let next = CGPoint(x: lean.x + (to(g.x - held.x) - lean.x) * 0.18, y: lean.y + (to(held.y - g.y) - lean.y) * 0.18)
                    if abs(next.x - lean.x) + abs(next.y - lean.y) > 0.002 { lean = next }
                }
            }
    }
}

/// A house stands on the ground, and one too tall for the screen opens at its roof.
private struct OnTheGround: ViewModifier {
    @Environment(\.viewport) private var viewport
    func body(content: Content) -> some View { content.frame(minHeight: viewport, alignment: .bottom) }
}

extension EnvironmentValues {
    /// How tall the screen a house stands in is.
    @Entry var viewport = 0.0
    /// That is little, as on a shut Duo: the sky, the roof and the gaps give way, so that two windows and their names still fit.
    var low: Bool { viewport > 0 && viewport < 690 }
}

/// Outside, behind a house that scrolls. Once it does, the sky comes down over it, so the clock can still be read.
private struct Grounds: ViewModifier {
    @Environment(\.sun) private var sun
    @State private var viewport = 0.0
    @State private var under = false
    func body(content: Content) -> some View {
        content
            .scrollBounceBehavior(.basedOnSize)
            .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 24 } action: { _, now in withAnimation(.easeOut(duration: 0.2)) { under = now } }
            .onGeometryChange(for: Double.self) { $0.size.height } action: { viewport = $0 }
            .environment(\.viewport, viewport)
            .overlay(alignment: .top) {
                Color.clear.frame(height: 0).background(alignment: .bottom) {
                    LinearGradient(stops: [.init(color: sun.zenith, location: 0.72), .init(color: sun.zenith.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom)
                        .frame(height: 100).offset(y: 22)
                }
                .opacity(under ? 1 : 0).allowsHitTesting(false).accessibilityHidden(true)
            }
            .modifier(Sky())
    }
}

/// The house's wall up close, under its eave.
struct Wall: View {
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let paint = Paint(scheme)
        Siding(paint: paint, board: 27)
            .overlay(alignment: .top) { LinearGradient(colors: [.black.opacity(paint.night ? 0.62 : 0.24), .black.opacity(paint.night ? 0.25 : 0.07), .clear], startPoint: .top, endPoint: .bottom).frame(height: 150) }
            .ignoresSafeArea()
    }
}

private extension Date {
    /// A UI test can name the hour of today (`-hour 21`), or the day and time (`-date 2026-12-31T21:00`), so its pictures don't
    /// depend on when it runs.
    static var scene: Date {
        let defaults = UserDefaults.standard, hour = defaults.double(forKey: "hour"), pinned = DateFormatter()
        pinned.locale = Locale(identifier: "en_US_POSIX")
        pinned.dateFormat = "yyyy-MM-dd'T'HH:mm"
        if let day = defaults.string(forKey: "date").flatMap(pinned.date(from:)) { return day }
        return hour > 0 ? Calendar.current.startOfDay(for: .now) + hour * 3600 : .now
    }
}

/// Looks like the box you write in, and opens it.
struct AskField: View {
    let words: String
    let open: () -> Void
    init(_ words: String, open: @escaping () -> Void) { (self.words, self.open) = (words, open) }

    var body: some View {
        Button(action: open) {
            Label(words, systemImage: "bubble.left.fill").labelStyle(.titleAndIcon).lineLimit(1).foregroundStyle(.primary)
                .padding(.horizontal, 20).frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                .contentShape(.capsule)
        }
        .buttonStyle(.ouroPress)
        .glassEffect(.regular.interactive(), in: .capsule)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2) // it floats over the rest, so it leaves room for it
    }
}

/// The windows, one for each Mac with a Housesitter and all the same size, whoever's it is. The first KVM to answer
/// knows that of every Mac, so no window moves under your finger when the others do.
private struct Floors: View {
    let macs: [Mac]
    let windows: Namespace.ID
    let looks: Bool
    /// None of them can be reached: the gable says so once, for all.
    let away: Bool
    let open: (Mac.ID) -> Void
    @Environment(\.low) private var low
    @Environment(Fleet.self) private var fleet

    var body: some View {
        let housed = macs.filter(\.hasHousesitter)
        VStack(alignment: .leading, spacing: low ? 14 : 22) {
            // Without a Housesitter it has no window, and you still hear when it needs you.
            ForEach(macs.filter { !$0.hasHousesitter && $0.needsYou && !away }) { mac in
                HouseNote(lead: mac.title, text: mac.news ?? mac.word, more: mac.note, alarm: true) { open(mac.id) }
            }
            if housed.isEmpty { Window(mac: nil) }
            ForEach(housed) { window($0) }
        }
    }

    private func window(_ mac: Mac) -> some View {
        Button { open(mac.id) } label: { Sill(mac: mac, windows: windows, looks: looks, away: away) }
            .buttonStyle(.ouroPress)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([mac.title, away ? nil : fleet.news(mac), mac.whose].compactMap(\.self).joined(separator: ", ")) // a Mac that is fine says nothing more
            .accessibilityAddTraits(.isButton)
    }
}

/// A window with its Mac's name under it.
private struct Sill: View {
    let mac: Mac
    let windows: Namespace.ID
    let looks: Bool
    let away: Bool
    @Environment(Screens.self) private var screens
    @Environment(Fleet.self) private var fleet
    @Environment(\.colorScheme) private var scheme
    @Environment(\.low) private var low

    var body: some View {
        let paint = Paint(scheme)
        VStack(alignment: .leading, spacing: low ? 7 : 11) {
            Window(mac: mac, door: (mac.id, windows), screen: mac.mayControl ? screens[mac.id] : nil, even: true)
            VStack(alignment: .leading, spacing: 1) {
                Text(mac.title).font(.title3.weight(.semibold)).foregroundStyle(paint.ink)
                if let line = (away ? nil : fleet.news(mac)) ?? mac.whose { Text(line).foregroundStyle(!away && mac.inTrouble ? paint.alarm : paint.soft) }
            }
            .font(.subheadline)
            .multilineTextAlignment(.leading)
        }
        .contentShape(.rect)
        .task(id: looks && mac.mayControl) {
            if looks, mac.mayControl, let kvm = mac.address { await screens[mac.id].glance(kvm) }
        }
    }
}

/// Until the first Mac is found, which takes nothing from you but Tailscale being on.
private struct Arrival: View {
    @Environment(Fleet.self) private var fleet
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openURL) private var openURL
    @State private var long = false

    var body: some View {
        ScrollView {
            Housefront(words: "Welcome home") {
                VStack(alignment: .leading, spacing: 18) {
                    Casing(paint: Paint(scheme), lit: !fleet.tailscaleOff) { Room(name: "", lit: !fleet.tailscaleOff).aspectRatio(16 / 9, contentMode: .fit) }.ouroAnimation(.slow, value: fleet.tailscaleOff).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(what).font(.headline).foregroundStyle(Paint(scheme).ink)
                        Text(more).foregroundStyle(Paint(scheme).soft)
                    }
                    if fleet.tailscaleOff { OuroButton("Open Tailscale", fullWidth: true, action: tailscale) }
                }
            }
            .frame(maxWidth: .infinity).padding(.bottom, 40)
            .modifier(OnTheGround())
        }
        .modifier(Grounds())
        .task(id: fleet.tailscaleOff) {
            long = false
            try? await Task.sleep(for: .seconds(Fleet.patience))
            long = !Task.isCancelled
        }
    }

    private var what: String {
        if fleet.tailscaleOff { return "Tailscale isn’t on this phone." }
        if !fleet.identityTrouble.isEmpty { return "The box beside your Mac answers, but can’t check who you are." }
        guard long else { return "Looking for your Macs…" }
        return fleet.unnamed ? "Can’t tell where to look yet." : "No Mac has answered yet."
    }

    private var more: String {
        if fleet.tailscaleOff { return "Housesitter runs on a small box connected to your Mac’s screen and keyboard, called a KVM. Install Tailscale on this phone, sign in to the same network as that box, and turn it on." }
        if !fleet.identityTrouble.isEmpty { return "Tailscale on that box isn’t saying who’s asking. This keeps trying." }
        guard long else { return "They’re found through Tailscale." }
        return fleet.unnamed ? "Tailscale is on, but this phone hasn’t said which Tailscale network it’s on. This keeps trying."
            : "Tailscale is on, but no box beside a Mac has answered. Check that the box has power, Housesitter is running on it, and its Tailscale is signed in to the same network as this phone. This keeps looking."
    }

    /// The app itself, or its App Store page on a phone without it.
    private func tailscale() {
        openURL(URL(string: "tailscale://")!) { opened in
            if !opened { openURL(URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!) }
        }
    }
}
