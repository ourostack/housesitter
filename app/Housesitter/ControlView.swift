import HousesitterKit
import OuroHX
import SwiftUI

/// Your hands on a Mac: the room goes dark and its frame lights up, for as long as you have it. Upright, the pad is under
/// the picture; sideways or open like a book, the picture has the room and is the pad. Only here does anything reach the Mac.
struct ControlView: View {
    let mac: Mac
    let kvm: KVM
    let stop: () -> Void
    @Environment(Screens.self) private var screens
    @Environment(\.scenePhase) private var phase
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.ouroFoldPosture) private var posture
    @State private var hands: Hands?
    @State private var pad: Trackpad?
    @State private var held: Set<String> = []
    @State private var watching = false
    @State private var placed = false
    @State private var zoomed = false
    @State private var typing = false
    @State private var at = CGPoint(x: 0.5, y: 0.5)
    @State private var missing: String?
    @State private var touched = false
    @State private var turned = false
    /// How tall what stands above the picture and under the pad is. Those always fit; the picture and the pad share the rest.
    @State private var header = 0.0
    @State private var row = 0.0
    @Environment(\.dynamicTypeSize) private var size

    private var screen: LiveScreen { screens[mac.id].live }
    private var sideways: Bool { height == .compact }
    private var pictureIsPad: Bool { sideways || posture.book != nil }

    var body: some View {
        Group {
            if sideways {
                GeometryReader { space in
                    // The keys keep a narrow column; the picture has the rest.
                    let fit = fitted(in: CGSize(width: space.size.width - 116, height: space.size.height))
                    HStack(spacing: 14) {
                        pictureAsPad(fit)
                        VStack(alignment: .leading, spacing: 8) {
                            letGo
                            keyboard // where it can always be reached: it also puts the keyboard away
                            ScrollView(showsIndicators: false) { VStack(alignment: .leading, spacing: 8) { whoHasIt; keys; more } }
                        }
                        .frame(width: 102).dynamicTypeSize(...DynamicTypeSize.xLarge)
                    }
                }
                .padding(.vertical, 6)
            } else {
                GeometryReader { space in
                    // Half folded, the picture has the upper half and your hands the lower, with nothing on the fold.
                    // The phone's keyboard lies on the lower half, so all of this goes above it.
                    let tabletop = typing ? nil : posture.tabletop
                    let room = space.size.height - header - row - 14
                    VStack(spacing: tabletop?.fold.height ?? 14) {
                        VStack(spacing: 0) {
                            HStack { whoHasIt; Spacer(); letGo }.padding(.horizontal, 20).padding(.vertical, 8)
                                .onGeometryChange(for: Double.self) { $0.size.height } action: { header = $0 }
                            if pictureIsPad { pictureAsPad(fitted(in: CGSize(width: space.size.width, height: max(72, room)))) } else if tabletop == nil {
                                picture(fitted(in: CGSize(width: space.size.width, height: max(72, min(space.size.height * 0.5, room - 84)))))
                            } else {
                                GeometryReader { half in picture(fitted(in: half.size)).frame(maxHeight: .infinity) }
                            }
                        }
                        .frame(height: tabletop?.first.height)
                        VStack(spacing: 0) {
                            if !pictureIsPad { ZStack {
                                RoundedRectangle(cornerRadius: 22, style: .continuous).fill(.white.opacity(0.06))
                                if words.isEmpty { ViewThatFits(in: .vertical) { howTo(); howTo(short: true); Color.clear }.opacity(touched ? 0 : 1).animation(.easeOut(duration: 0.5), value: touched) } else {
                                    Text(words).font(.body).multilineTextAlignment(.center).foregroundStyle(.white.opacity(0.92)).minimumScaleFactor(0.6).padding(24)
                                }
                                touches()
                                if touched, words.isEmpty {
                                    Button("How the trackpad works", systemImage: "questionmark.circle") { touched = false }
                                        .labelStyle(.iconOnly).font(.title3).foregroundStyle(.white.opacity(0.55)).frame(width: 48, height: 48)
                                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                                }
                            }
                            .padding(.horizontal, 12) }
                            // All in sight wherever there is room, in one row or two.
                            ViewThatFits(in: .horizontal) {
                                oneRow
                                oneRow.environment(\.keyPadding, 6)
                                oneRow.environment(\.keyPadding, 3) // an unfolded iPhone's width holds this
                                VStack(spacing: 8) { HStack(spacing: 8) { keyboard; keys }; HStack(spacing: 8) { more } }.fixedSize().padding(.horizontal, 12)
                                ScrollView(.horizontal, showsIndicators: false) { HStack(spacing: 8) { keyboard; keys; more }.padding(.horizontal, 12) }
                            }
                            .fixedSize(horizontal: false, vertical: true).padding(.vertical, 8)
                                .onGeometryChange(for: Double.self) { $0.size.height } action: { row = $0 }
                        }
                    }
                }
            }
        }
        .background {
            // Only the screen lights the room.
            ZStack { Color.hex(0x040B08); EllipticalGradient(colors: [Paint.lamp.opacity(0.26), Paint.lamp.opacity(0.07), .clear], center: UnitPoint(x: 0.5, y: sideways ? 0.5 : 0.3), endRadiusFraction: 0.75) }.ignoresSafeArea()
        }
        .background { TypedText(active: $typing, type: type, press: press).frame(width: 1, height: 1).opacity(0.01) }
        // iOS can bring a closed keyboard's space back with the app, so there is room for one only while you type.
        .ignoresSafeArea(.keyboard, edges: typing ? [] : .bottom)
        .environment(\.colorScheme, .dark)
        .statusBarHidden(sideways)
        .persistentSystemOverlays(sideways ? .hidden : .automatic)
        .onChange(of: pictureIsPad) { turned = false }
        // A banner or Control Center over the app takes your hands off the Mac, and leaves you its picture.
        .onChange(of: phase, initial: true) { _, now in
            watch(now != .background)
            now == .active ? open() : close()
        }
        .staysAwake()
        .onAppear { OuroHaptics.play(.started) }
        .onDisappear { close(); watch(false) }
    }

    private func open() {
        guard hands == nil else { return }
        let hands = Hands(kvm), pad = Trackpad(hands) { defer { held = [] }; return Array(held) }
        if placed { pad.move(to: at) } // the pointer is where you left it
        (self.hands, self.pad) = (hands, pad)
    }

    private func watch(_ on: Bool) {
        guard on != watching else { return }
        watching = on
        on ? screens[mac.id].watch(kvm) : screens[mac.id].stop()
    }

    private func close() {
        placed = pad?.placed ?? placed
        hands?.close()
        (hands, pad, held) = (nil, nil, [])
    }

    private func fitted(in size: CGSize) -> CGSize {
        let scale = min((size.width - 12) / screen.size.width, (size.height - 12) / screen.size.height)
        return CGSize(width: screen.size.width * scale, height: screen.size.height * scale)
    }

    /// Zoomed in, the picture follows the pointer.
    private func picture(_ size: CGSize) -> some View {
        let scale = zoomed ? 2.5 : 1
        let shift = { (v: Double) in 0.5 - min(1 - 0.5 / scale, max(0.5 / scale, v)) }
        return Picture(screen: screens[mac.id])
            .frame(width: size.width, height: size.height)
            .scaleEffect(scale)
            .offset(x: shift(at.x) * size.width * scale, y: shift(at.y) * size.height * scale)
            .frame(width: size.width, height: size.height)
            .clipShape(.rect(cornerRadius: 10, style: .continuous))
            .saturation(mac.frozen ? 0.4 : 1)
            // Less ice than at its window, so you can still see what you are doing.
            .overlay { if mac.frozen { Ice(grown: 0.6).clipShape(.rect(cornerRadius: 10, style: .continuous)) } }
            .overlay { RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(Paint.lamp, lineWidth: 3).padding(-3).shadow(color: Paint.lamp.opacity(0.5), radius: 18) }
            .contentShape(.rect)
            .onTapGesture { point in
                guard !pictureIsPad, !zoomed, let hands else { return }
                pad?.move(to: CGPoint(x: point.x / size.width, y: point.y / size.height))
                at = hands.at
                hands.click(holding: Array(held))
                held = []
            }
            .frame(maxWidth: .infinity, maxHeight: pictureIsPad ? .infinity : nil)
            .onChange(of: size, initial: true) { _, now in pad?.picture = now }
            .onChange(of: pad == nil) { pad?.picture = size }
            .accessibilityElement()
            .accessibilityLabel("The screen of \(mac.title), \(mac.frozen ? "frozen" : "live")")
    }

    /// Every finger on the picture works the Mac, so nothing else needs the room.
    private func pictureAsPad(_ size: CGSize) -> some View {
        ZStack {
            picture(size)
            if !words.isEmpty || !(turned || typing && self.size.isAccessibilitySize) {
                Text(words.isEmpty ? "The picture is your trackpad. Slide to move, tap to click." : words)
                    .font(.footnote).foregroundStyle(.white).padding(.horizontal, 14).padding(.vertical, 8).background(.black.opacity(0.7), in: .rect(cornerRadius: 18, style: .continuous)).padding(.horizontal, 12)
                    .frame(maxHeight: .infinity, alignment: .bottom).padding(.bottom, 14)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1) // it lies on the Mac's screen
            }
            touches()
        }
    }

    private func touches() -> some View {
        Touches { touch in
            guard let pad, let hands else { return }
            switch touch {
            case .down(let id, let point, let time): pad.down(id, point, at: time); if pictureIsPad { turned = true } else { touched = true }
            case .slide(let id, let point): pad.slide(id, point)
            case .up(let id, let time, let cancelled): pad.up(id, at: time, cancelled: cancelled)
            }
            at = hands.at
        }
        .accessibilityLabel("Trackpad")
        .accessibilityHint("Slide to move, tap to click")
    }

    /// What the pad is, until you use it.
    private func howTo(short: Bool = false) -> some View {
        VStack(spacing: 14) {
            if !short { Image(systemName: "hand.draw").font(.system(size: 38, weight: .light)).foregroundStyle(Paint.lamp.opacity(0.9)).accessibilityHidden(true) }
            Text("Use this as a trackpad").font(.headline).foregroundStyle(.white.opacity(0.92))
            if !short { Text("Slide to move, tap to click.\nHold to right-click.\nTwo fingers scroll.\nTap, then slide, to drag.").font(.subheadline).foregroundStyle(.white.opacity(0.7)) }
        }
        .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true).padding(short ? 8 : 20)
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }

    private var words: String {
        if let missing { return "It can’t type \(missing)" }
        if let trouble = hands?.trouble ?? screen.trouble { return trouble }
        switch screen.state {
        case .waiting: return "Getting its screen…"
        case .dark: return "No picture. The Mac may be off, or its display asleep. Return wakes it."
        case .lost: return "Lost touch with it. Trying again…"
        case .live: break
        }
        let names = Self.holds.filter { held.contains($0.0) }.map(\.1)
        return names.isEmpty ? "" : "Holding \(names.formatted(.list(type: .and))) for your next tap or key"
    }

    private static let keys: [(String, String, String)] = [("Escape", "esc", "Escape"), ("Tab", "tab", "Tab")]
    private static let holds: [(String, String, String)] = [("MetaLeft", "command", "Command"), ("AltLeft", "option", "Option"), ("ControlLeft", "control", "Control"), ("ShiftLeft", "shift", "Shift")]
    private static let more: [(String, String, String)] = [("ArrowLeft", "←", "Left arrow"), ("ArrowDown", "↓", "Down arrow"), ("ArrowUp", "↑", "Up arrow"), ("ArrowRight", "→", "Right arrow"), ("Enter", "return", "Return")]

    private var oneRow: some View { HStack(spacing: 6) { keyboard; keys; more }.fixedSize().padding(.horizontal, 8) }

    private var keyboard: some View { key("Keyboard", "Keyboard", on: typing) { typing.toggle() } }

    @ViewBuilder private var keys: some View {
        key("Zoom", "Zoom", on: zoomed) { zoomed.toggle() }
        ForEach(Self.keys, id: \.0) { code, word, name in key(word, name) { press(code) } }
        ForEach(Self.holds, id: \.0) { code, word, name in
            key(word, name, on: held.contains(code)) { if held.remove(code) == nil { held.insert(code) } }
        }
    }

    private var more: some View { ForEach(Self.more, id: \.0) { code, word, name in key(word, name) { press(code) } } }

    /// That you have it, and what Housesitter does on it meanwhile.
    private var whoHasIt: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(hands?.trouble == nil ? "You’re controlling \(mac.title)" : "Can’t control \(mac.title) right now").font((sideways ? Font.footnote : .subheadline).weight(.semibold)).foregroundStyle(Paint.lamp).fixedSize(horizontal: false, vertical: true)
            // You have read these by the time you type, and large as they are then, there is no room for both.
            if !(typing && size.isAccessibilitySize) { Group {
                if mac.frozen { Text("It’s frozen, so it may not answer you.") }
                // Nothing stops it while you have the Mac.
                if let worker { Text("\(worker) is still working on it too. You may get in each other’s way.") }
            }
            .font(.footnote).foregroundStyle(.white.opacity(0.8)).fixedSize(horizontal: false, vertical: true) }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }

    private var worker: String? {
        switch mac.work?.now.map({ $0.by }) {
        case nil, .you: nil
        case .other(let name): name.capitalizedFirst
        default: "Housesitter"
        }
    }

    private var letGo: some View {
        Button(action: stop) {
            Text("Stop").font(.headline).foregroundStyle(.black).padding(.horizontal, 22).frame(maxWidth: sideways ? .infinity : nil, minHeight: 44).background(Paint.lamp, in: .capsule)
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .buttonStyle(.ouroPress).accessibilityLabel("Stop controlling")
    }

    private func key(_ word: String, _ name: String, on: Bool = false, press: @escaping () -> Void) -> some View {
        OuroButton(name: name, variant: on ? .solid : .outline, action: press) { KeyWord(word: word) }
            .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func press(_ code: String) {
        hands?.press(code, holding: Array(held))
        held = []
    }

    private func type(_ text: String) {
        let left = hands?.type(text, holding: Array(held)) ?? ""
        missing = left.isEmpty ? nil : left
        held = []
    }
}

/// Every finger on the pad. SwiftUI's gestures don't tell two fingers apart.
private struct Touches: UIViewRepresentable {
    enum Touch { case down(Int, CGPoint, TimeInterval), slide(Int, CGPoint), up(Int, TimeInterval, cancelled: Bool) }
    let on: (Touch) -> Void

    final class Pad: UIView {
        var on: (Touch) -> Void = { _ in }
        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) { for t in touches { on(.down(t.hash, t.location(in: self), t.timestamp)) } }
        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) { for t in touches { on(.slide(t.hash, t.location(in: self))) } }
        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { for t in touches { on(.up(t.hash, t.timestamp, cancelled: false)) } }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { for t in touches { on(.up(t.hash, t.timestamp, cancelled: true)) } }
    }

    func makeUIView(context: Context) -> Pad {
        let pad = Pad()
        pad.isMultipleTouchEnabled = true
        pad.isAccessibilityElement = true
        pad.accessibilityTraits = .allowsDirectInteraction
        return pad
    }

    func updateUIView(_ pad: Pad, context: Context) { pad.on = on }
}

/// The phone's keyboard, typing on the Mac: nothing is kept here.
private struct TypedText: UIViewRepresentable {
    @Binding var active: Bool
    let type: (String) -> Void
    let press: (String) -> Void

    final class Field: UIView, UIKeyInput {
        var type: (String) -> Void = { _ in }
        var press: (String) -> Void = { _ in }
        var ended: () -> Void = {}
        var hasText: Bool { true }
        var autocorrectionType: UITextAutocorrectionType = .no
        var autocapitalizationType: UITextAutocapitalizationType = .none
        var spellCheckingType: UITextSpellCheckingType = .no
        var smartQuotesType: UITextSmartQuotesType = .no
        var smartDashesType: UITextSmartDashesType = .no
        override var canBecomeFirstResponder: Bool { true }
        func insertText(_ text: String) { text == "\n" ? press("Enter") : type(text) }
        func deleteBackward() { press("Backspace") }
        override func resignFirstResponder() -> Bool { defer { ended() }; return super.resignFirstResponder() }
    }

    func makeUIView(context: Context) -> Field { Field() }

    func updateUIView(_ field: Field, context: Context) {
        (field.type, field.press) = (type, press)
        field.ended = { Task { active = false } }
        if active != field.isFirstResponder { Task { _ = active ? field.becomeFirstResponder() : field.resignFirstResponder() } }
    }
}

private struct KeyWord: View {
    let word: String
    @Environment(\.keyPadding) private var padding
    var body: some View { Text(word).lineLimit(1).fixedSize().padding(.horizontal, word.count > 1 ? padding : 0) }
}

private extension EnvironmentValues {
    /// The room beside a key's word. It gives way before the keys take a second row, which takes height from the picture.
    @Entry var keyPadding = 10.0
}
