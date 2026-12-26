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
                .ouroFoldSheet(item: $asking, closeLabel: nil) { TalkView(sitter: $0.sitter, about: $0.about) }
                .ouroFoldSheet(isPresented: $atDesk, closeLabel: nil) { DeskView() }
        }
        .environment(\.sun, sun.dimmed(dark))
        // Trouble is never dressed up.
        .environment(\.newYear, fleet.macs.contains { $0.needsYou || $0.lost } ? .ordinary : newYear)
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
        .onChange(of: fleet.sitter?.kvm, initial: true) { if let kvm = $1 { Told.keep(kvm) } }
    }

    private static var phoneIsDark: Bool {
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
                                if let id = path.last ?? facing { MacView(id: id, asking: $asking, controlling: $controlling, full: $full).id(id) }
                            }
                        }
                        .modifier(Sky())
                        .background { Unspoken(hidden: covered).allowsHitTesting(false) }
                        .toolbarVisibility(.hidden, for: .navigationBar)
                    }
                } else {
                    NavigationStack(path: $path) {
                        Group { if fleet.macs.isEmpty { Arrival() } else { front { path.append($0) } } }
                            .toolbarVisibility(.hidden, for: .navigationBar)
                            .navigationDestination(for: Mac.ID.self) { id in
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
            if let full, let mac = fleet.macs.first(where: { $0.id == full }) {
                FullScreen(mac: mac, screen: screens[full]) { withOuroAnimation(.base, reduceMotion: still) { self.full = nil } }.transition(.opacity)
            }
            if let controlling, let mac = fleet.macs.first(where: { $0.id == controlling }), let kvm = mac.address {
                ControlView(mac: mac, kvm: kvm) { withOuroAnimation(.base, reduceMotion: still) { self.controlling = nil } }
                    .transition(.opacity)
            }
        }
    }

    /// The Mac beside the house before you pick one: one that needs you, else one whose screen isn't private.
    private var facing: Mac.ID? {
        (fleet.macs.first { $0.needsYou && !($0.kvm != nil && $0.isPrivate) } ?? fleet.macs.first(where: \.showsPicture))?.id
    }

    /// Goes where a tapped notification points, once it is known who to talk to. You let go of a Mac first.
    private func follow() {
        guard let tapped = alerts.tapped else { return }
        atDesk = false
        if tapped == .mac { (asking, path) = (nil, []) } else {
            guard let sitter = fleet.sitter else { return }
            if asking == nil { asking = Asking(sitter: sitter) }
        }
        (controlling, full, alerts.tapped) = (nil, nil, nil)
    }

    private func front(beside: Bool = false, open: @escaping (Mac.ID) -> Void) -> some View {
        ScrollView {
            VStack(spacing: 18) {
                Housefront(words: words, short: short, busy: fleet.macs.contains { $0.work?.now != nil }) {
                    if !looked, fleet.macs.contains(where: \.mayControl) {
                        Text("Tap a window to look in. It won’t disturb the Mac.\(fleet.macs.contains { $0.kvm != nil && $0.isPrivate } ? " A work Mac’s blinds stay down until you do." : "")")
                            .font(.subheadline).foregroundStyle(Paint(scheme).soft).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Floors(macs: fleet.macs, windows: windows, looks: here && (beside || path.isEmpty), away: fleet.reachedAny == false) { looked = true; open($0) }
                    // Not before the first look: one thing to read at a time. Once you have said no to notifications, its work comes first.
                    if alerts.allowed == false { desk }
                    if !fleet.macs.isEmpty, looked || !fleet.macs.contains(where: \.mayControl) {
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
        .safeAreaBar(edge: .bottom) {
            if let sitter = fleet.sitter {
                AskField("Ask Housesitter") { asking = Asking(sitter: sitter) }.frame(maxWidth: 412).padding(.horizontal, 24).padding(.bottom, 4)
            }
        }
        .ignoresSafeArea(.keyboard) // nothing is typed here
    }

    /// What Housesitter itself is working on, else what is on hold, else what it did last and when.
    @ViewBuilder private var desk: some View {
        if looked, fleet.reachedAny != false, fleet.sitterDown == nil, let desk = fleet.desk {
            if let now = desk.now {
                DeskNote(lead: "Housesitter is working on", text: now.text, held: desk.held.count) { atDesk = true }
            } else if let held = desk.held.first {
                DeskNote(lead: "Housesitter has this on hold", text: held.text, held: desk.held.count - 1) { atDesk = true }
            } else if let last = desk.past.first {
                DeskNote(lead: "Housesitter’s latest work, \(last.date.short)", text: last.text) { atDesk = true }
            }
        }
    }

    /// Notifications, until they are on. After a no, iOS leaves only its Settings to turn them on.
    @ViewBuilder private var offer: some View {
        if let trouble = alerts.trouble { Text(trouble) } else if alerts.allowed == nil {
            Button { Task { await alerts.ask() } } label: { Label("Get told when a Mac needs you", systemImage: "bell").multilineTextAlignment(.leading) }
                .fontWeight(.semibold).foregroundStyle(.tint).frame(minHeight: 44)
        } else if alerts.allowed == false {
            ViewThatFits(in: .horizontal) { HStack { off }; VStack(alignment: .leading, spacing: 0) { off } }
        }
    }

    @ViewBuilder private var off: some View {
        Text("Notifications are off.")
        Button { openURL(URL(string: UIApplication.openNotificationSettingsURLString)!) } label: { Text("Open Settings").multilineTextAlignment(.leading) }.fontWeight(.semibold).foregroundStyle(.tint).frame(minHeight: 44)
    }

    private var short: String? {
        guard fleet.reachedAny != false else { return nil }
        let need = fleet.macs.filter { $0.needsYou || $0.lost }
        if let one = need.first { return need.count > 1 ? nil : one.lost ? "Can’t reach one Mac" : "One Mac: \(one.word.lowercased())" }
        return fleet.macs.contains { $0.work?.now != nil } ? "Housesitter is busy" : nil
    }

    /// How they all are, short enough for the gable.
    private var words: String {
        if fleet.reachedAny == false { return fleet.tailscaleOff ? "Tailscale is off" : "Can’t reach home" }
        let need = fleet.macs.filter { $0.needsYou || $0.lost }
        if need.count > 1 { return "\(need.count) Macs need a look" }
        if let one = need.first { return one.lost ? "Can’t reach \(one.name)" : "\(one.name): \(one.word.lowercased())" }
        if fleet.reachedAny == nil || fleet.macs.contains(where: { !$0.reached }) { return "Connecting…" }
        if let busy = fleet.macs.first(where: { $0.work?.now != nil }) { return "Busy with \(busy.name)" }
        return "All is well"
    }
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
    var id: String { about ?? "" }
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

/// The windows: a large one for each Mac whose screen may show or that needs you, the rest side by side. The first KVM to answer
/// knows that of every Mac, so no window moves under your finger when the others do.
private struct Floors: View {
    let macs: [Mac]
    let windows: Namespace.ID
    let looks: Bool
    /// None of them can be reached: the gable says so once, for all.
    let away: Bool
    let open: (Mac.ID) -> Void
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        // One left over takes a row of its own, not half of one.
        let big = { (mac: Mac) in mac.kvm != nil && (!mac.isPrivate || mac.needsYou) }
        let alone = macs.filter { !big($0) }.count == 1
        let large = macs.filter { alone || type.isAccessibilitySize || big($0) }
        let small = macs.filter { mac in !large.contains { $0.id == mac.id } }
        VStack(alignment: .leading, spacing: 22) {
            if macs.isEmpty { Window(mac: nil) }
            ForEach(large) { window($0, large: true) }
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 28, alignment: .top), GridItem(.flexible(), alignment: .top)], alignment: .leading, spacing: 22) {
                ForEach(small) { window($0, large: false) }
            }
        }
    }

    private func window(_ mac: Mac, large: Bool) -> some View {
        Button { open(mac.id) } label: { Sill(mac: mac, large: large, windows: windows, looks: looks, away: away) }
            .buttonStyle(.ouroPress)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([mac.name, away ? nil : mac.news, mac.whose].compactMap(\.self).joined(separator: ", ")) // a Mac that is fine says nothing more
            .accessibilityAddTraits(.isButton)
    }
}

/// A window with its Mac's name under it.
private struct Sill: View {
    let mac: Mac
    let large: Bool
    let windows: Namespace.ID
    let looks: Bool
    let away: Bool
    @Environment(Screens.self) private var screens
    @Environment(\.colorScheme) private var scheme
    /// Whether you have been to any window, and whether you have seen blinds go up at one. The first is told above the windows.
    @AppStorage("looked") private var looked = false
    @AppStorage("raised") private var raised = false

    var body: some View {
        let paint = Paint(scheme)
        VStack(alignment: .leading, spacing: 11) {
            Window(mac: mac, door: (mac.id, windows), screen: mac.showsPicture ? screens[mac.id] : nil)
            VStack(alignment: .leading, spacing: 1) {
                Text(mac.name).font(large ? .title3.weight(.semibold) : .headline).foregroundStyle(paint.ink)
                if let line = (away ? nil : mac.news) ?? mac.whose { Text(line).foregroundStyle(!away && (mac.needsYou || mac.lost) ? paint.alarm : paint.soft) }
                if looked, !raised, !away, mac.news == nil, mac.mayControl, mac.isPrivate { Text("Tap to look in").foregroundStyle(paint.soft) }
            }
            .font(.subheadline)
            .multilineTextAlignment(.leading)
        }
        .contentShape(.rect)
        .task(id: looks && mac.showsPicture) {
            if looks, mac.showsPicture, let kvm = mac.address { await screens[mac.id].glance(kvm) }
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
            try? await Task.sleep(for: .seconds(15))
            long = !Task.isCancelled
        }
    }

    private var what: String {
        if fleet.tailscaleOff { return "Tailscale is off on this phone." }
        guard long else { return "Looking for your Macs…" }
        return fleet.unnamed ? "Can’t tell where to look yet." : "No Mac has answered yet."
    }

    private var more: String {
        if fleet.tailscaleOff { return "Turn it on and your Macs show up here by themselves." }
        guard long else { return "They’re found through Tailscale." }
        return fleet.unnamed ? "Tailscale is on, but this phone hasn’t said which Tailscale network it’s on. This keeps trying."
            : "Tailscale is on, so this phone is ready. Housesitter may be off, or on another Tailscale account. This keeps looking."
    }

    /// The app itself, or its App Store page on a phone without it.
    private func tailscale() {
        openURL(URL(string: "tailscale://")!) { opened in
            if !opened { openURL(URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!) }
        }
    }
}
