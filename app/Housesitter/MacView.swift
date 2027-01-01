import HousesitterKit
import OuroHX
import SwiftUI

/// At one Mac's window: its screen, live, and what Housesitter is doing there and why. Looking never reaches the Mac.
struct MacView: View {
    let id: Mac.ID
    @Binding var asking: Asking?
    @Binding var controlling: Mac.ID?
    @Binding var full: Mac.ID?
    @Environment(Fleet.self) private var fleet
    @Environment(Screens.self) private var screens
    @Environment(\.scenePhase) private var phase
    /// An alert or Control Center over the app is not leaving it.
    private var here: Bool { phase != .background }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.ouroFoldPosture) private var posture
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var work: Work?
    @State private var restarting = false

    private var mac: Mac? { fleet.macs.first { $0.id == id } }
    private var house: Paint { Paint(scheme) }

    var body: some View {
        Group {
            if let mac {
                if posture.tabletop != nil, mac.hasHousesitter, !mac.empty {
                    // Half folded, the window stands above the fold and the rest lies below it.
                    OuroFoldReader { half, _ in
                        let split = half.tabletop
                        VStack(spacing: split?.fold.height ?? 0) {
                            window(mac).padding(8).frame(maxWidth: .infinity).frame(height: split?.first.height)
                            ScrollView { story(mac) }.scrollBounceBehavior(.basedOnSize).safeAreaInset(edge: .bottom) { actions(mac) }
                        }
                    }
                } else if height == .compact, mac.hasHousesitter, !mac.empty {
                    // Turned sideways, there is room for its screen and nothing else.
                    if seen { FullScreen(mac: mac, screen: screens[id]).toolbarBackgroundVisibility(.hidden, for: .navigationBar) } else { window(mac).padding(8).frame(maxWidth: .infinity) }
                } else {
                    ScrollView { page(mac) }.scrollIndicatorsFlash(onAppear: true).scrollBounceBehavior(.basedOnSize).safeAreaInset(edge: .bottom) { actions(mac) }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea(.keyboard) // nothing is typed here
        .background { Wall() }
        .navigationBarTitleDisplayMode(.inline)
        .task(id: watching) {
            guard watching, let kvm = mac?.address else { return }
            screens[id].watch(kvm)
            while !Task.isCancelled { try? await Task.sleep(for: .seconds(60)) }
            screens[id].stop()
        }
        // Beside the house this is up before the Mac's own KVM has answered, so it asks once that has.
        .task(id: here && mac?.mayControl == true ? mac?.address : nil) {
            guard here, let mac, mac.mayControl, let kvm = mac.address else { return }
            while !Task.isCancelled {
                if let now = try? await Work.of(kvm) { withOuroAnimation(.base, reduceMotion: still) { work = now } }
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .ouroConfirmDialog("Restart \(mac?.title ?? "this Mac")?", isPresented: $restarting, description: "This cuts its power. Anything unsaved on it is lost.", confirmLabel: "Restart", tone: .destructive) {
            if let mac { await fleet.start(mac) }
        }
    }

    private var watching: Bool { here && controlling == nil && mac.map { $0.mayControl && !$0.empty } ?? false }

    private var seen: Bool { mac?.mayControl == true && screens[id].seen != nil }

    private func window(_ mac: Mac) -> some View {
        Window(mac: mac, corner: 7, trim: 11, screen: mac.mayControl ? screens[id] : nil)
            .overlay {
                if seen {
                    Button { withOuroAnimation(.base, reduceMotion: still) { full = id } } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right").font(.footnote.weight(.semibold)).foregroundStyle(.white)
                            .frame(width: 32, height: 32).background(.black.opacity(0.55), in: .circle).padding(18)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing).contentShape(.rect)
                    }
                    .buttonStyle(.plain).accessibilityLabel("Full screen").accessibilityHint("Shows only this Mac’s screen. You still don’t touch it.")
                }
            }
            .gesture(StaysHere())
    }

    private func page(_ mac: Mac) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if mac.hasHousesitter, !mac.empty { window(mac).padding(.horizontal, 22).padding(.top, 6) }
            story(mac)
        }
        .frame(maxWidth: 560).frame(maxWidth: .infinity)
    }

    private func story(_ mac: Mac) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text(mac.title).font(.largeTitle.bold()).foregroundStyle(house.ink).accessibilityAddTraits(.isHeader)
                if let whose = mac.whose { Text(whose).foregroundStyle(house.soft) }
                if mac.unheard, fleet.reachedAny != false { Text(connecting(mac)).foregroundStyle(house.soft) }
                if !fleet.identityTrouble(mac), let looking = looking(mac) { Label(looking, systemImage: "eye").foregroundStyle(house.soft) }
                if mac.plug?.on == true, !mac.lost { Label("Runs from a smart plug, which is on", systemImage: "powerplug").foregroundStyle(house.soft) }
            }
            .font(.subheadline)
            .padding(.horizontal, 24).padding(.top, 26)
            VStack(alignment: .leading, spacing: 22) {
                if mac.empty {
                    Entry(text: mac.lost || fleet.reachedAny == false ? "Last known: No Mac connected" : mac.state, why: "This is a small box for a Mac’s screen and keyboard, not another Mac. Set up Housesitter on the box and connect a Mac.")
                }
                // What was wrong when it last answered may not be now.
                if fleet.identityTrouble(mac) { Entry(text: "Its box answers, but can’t check who you are", why: ["Tailscale on the box isn’t saying who’s asking. This keeps trying.", mac.needsYou ? "Last known: \(mac.how)." : nil].compactMap(\.self).joined(separator: " "), alarm: true) } else if mac.lost { Entry(text: "Can’t reach it right now", why: mac.needsYou ? "Last known: \(mac.how)." : nil, alarm: true) } else if mac.needsYou, !mac.unheard { Entry(text: mac.news ?? mac.word, why: mac.plugOff ? [mac.note, "Its smart plug is off."].compactMap(\.self).joined(separator: " ") : mac.note, alarm: true) } else if fleet.reachedAny == false { Entry(text: "Can’t reach it right now", alarm: true) }
                if mac.plugOff, !mac.needsYou, !mac.unheard { Entry(text: "Its smart plug is off", alarm: true) }
                if !fleet.identityTrouble(mac), let news = news(mac) { Entry(text: news) }
                if let now = work?.now { Entry(text: now.text, why: now.why, when: mac.lost ? now.start?.short.capitalizedFirst : "Now", by: now.by, recordedReason: true, current: !mac.lost) }
                ForEach(Array((work?.past ?? []).enumerated()), id: \.offset) { Entry(text: $1.text, why: $1.why, when: $1.date.short.capitalizedFirst, by: $1.by, recordedReason: true) }
                if work?.now == nil, let looked = work?.lookedAt {
                    TimelineView(.periodic(from: .now, by: 10)) { _ in
                        Text("Housesitter last looked \(looked.ago).").font(.subheadline).foregroundStyle(house.soft)
                    }
                }
                if !mac.empty, mac.kvm == nil {
                    if !mac.needsYou, !mac.lost, fleet.reachedAny != false { Entry(text: mac.word, why: mac.at.map { "Last heard from it \(Date(milliseconds: $0).ago)." }) }
                    if !mac.hasHousesitter { Text("Housesitter can’t see this Mac’s screen. It hears how it is from the Mac itself.").font(.subheadline).foregroundStyle(house.soft) }
                } else if !mac.empty, !mac.mayControl, mac.answered, !mac.lost {
                    let may = "You can check on this Mac here, but you can’t see its screen or control it. Only its owner can, from a phone signed in to their own Tailscale account."
                    if mac.inTrouble { Text(may).font(.subheadline).foregroundStyle(house.soft) } else { Entry(text: mac.word, why: may) }
                }
            }
            .padding(.horizontal, 24).padding(.vertical, 24)
        }
        .frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
    }

    private func connecting(_ mac: Mac) -> String {
        guard !mac.empty else { return "Connecting…" }
        return "Connecting… Last known: \(mac.how)\(mac.at.map { ", \(Date(milliseconds: $0).ago)" } ?? "")."
    }

    private func looking(_ mac: Mac) -> String? {
        guard watching, !mac.off || screens[id].live.state == .live else { return nil } // off says it all
        if let trouble = screens[id].live.trouble { return trouble }
        switch screens[id].live.state {
        case .waiting: return "Getting its screen…"
        case .live: return mac.frozen ? "Stuck on this picture. You’re only watching." : mac.off ? "You’re only watching." : "Live. You’re only watching."
        case .dark: return "No picture. It may be off, or its display asleep."
        case .lost: return "Lost its picture. Trying again…"
        }
    }

    private func news(_ mac: Mac) -> String? {
        if let failed = fleet.failed[mac.id] { return failed }
        switch mac.doing {
        case "unlock": return "Unlocking it…"
        case "power_cycle": return "Making sure it’s really frozen. That takes about two minutes, then it restarts."
        case "power_on": return "Turning it on…"
        case let other?: return other
        case nil: break
        }
        guard let did = mac.did, Date.now.timeIntervalSince(Date(milliseconds: did.at)) < 600 else { return nil }
        // Once it is well it has started. Why something was not done still stands.
        if mac.tone == .good, did.text.hasSuffix("starting.") { return nil }
        return did.text
    }

    private func actions(_ mac: Mac) -> some View {
        VStack(spacing: 10) {
            if mac.mayControl, !mac.empty, !mac.lost, mac.doing == nil, let action = mac.action {
                OuroButton("\(action.word) \(mac.title)", size: .lg, shape: .pill, fullWidth: true) {
                    if action.op == "power_cycle" { restarting = true } else { Task { await fleet.start(mac) } }
                }
            }
            let row = type.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 10)) : AnyLayout(HStackLayout(spacing: 10))
            row {
                if let sitter = fleet.sitter { AskField("Ask about it") { asking = Asking(sitter: sitter, about: mac.name) } }
                if mac.mayControl, !mac.empty, !mac.lost {
                    OuroButton(name: "Control \(mac.title)", variant: mac.action == nil ? .solid : .glass, size: .lg, shape: .pill, fullWidth: type.isAccessibilitySize) {
                        withOuroAnimation(.base, reduceMotion: still) { controlling = mac.id }
                    } label: { Text("Control").padding(.horizontal, 8) }
                        .fixedSize(horizontal: !type.isAccessibilitySize, vertical: true)
                }
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .frame(maxWidth: 512).padding(.horizontal, 24).padding(.bottom, 4)
        .frame(maxWidth: .infinity)
    }
}

/// One thing that was done, or is, and why.
struct Entry: View {
    let text: String
    var why: String?
    /// What it can't go on without.
    var needs: String?
    var when: String?
    var by: Work.By?
    var recordedReason = false
    var current = false
    var alarm = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let house = Paint(scheme)
        VStack(alignment: .leading, spacing: 3) {
            let line = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
            line {
                Text(text).font(.headline).foregroundStyle(alarm ? house.alarm : house.ink)
                if !type.isAccessibilitySize { Spacer(minLength: 12) }
                if let when { Text(when).font(.subheadline.weight(current ? .semibold : .regular)).foregroundStyle(current ? house.ink : house.soft) }
            }
            if let why { Text(recordedReason ? "Recorded reason: “\(why.trimmingCharacters(in: .whitespacesAndNewlines))”" : why) } else if recordedReason { Text("No reason was recorded.") }
            if let needs { Text(needs).fontWeight(.medium).foregroundStyle(house.ink) }
            if let asker, asker != why { Text(asker) }
            if recordedReason, by == nil { Text("Who requested it wasn’t recorded.") }
        }
        .font(.subheadline).foregroundStyle(house.soft)
        .fixedSize(horizontal: false, vertical: true)
        .padding(current ? 14 : 0)
        .background { if current { RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Paint.lamp.opacity(house.night ? 0.16 : 0.24)) } }
        .padding(.horizontal, current ? -14 : 0)
        .accessibilityElement(children: .combine)
    }

    private var asker: String? {
        switch by {
        case .you: "You asked for it."
        case .other(let name): "Recorded requester: “\(name)”. This record doesn’t establish whether that is the agent shown elsewhere."
        default: nil
        }
    }
}

/// A finger slid along the window is not a swipe back: you would lose the Mac you are looking at. The edge and the button still are.
private struct StaysHere: UIGestureRecognizerRepresentable {
    final class Along: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            guard let slide = (gesture as? UIPanGestureRecognizer)?.velocity(in: nil) else { return false }
            return abs(slide.x) > abs(slide.y)
        }
        func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UIPanGestureRecognizer && !(other is UIScreenEdgePanGestureRecognizer) && !(other.view is UIScrollView)
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Along { Along() }
    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let slide = UIPanGestureRecognizer()
        slide.delegate = context.coordinator
        return slide
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
