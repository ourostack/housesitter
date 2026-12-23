import HousesitterKit
import OuroHX
import SwiftUI

/// A Mac's screen, live, and your thumbs on it. Upright, the pad is under the picture; sideways, the picture is the pad.
struct TakeOverView: View {
    let name: String
    let kvm: KVM
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.verticalSizeClass) private var height
    @State private var screen = LiveScreen()
    @State private var hands: Hands?
    @State private var pad: Trackpad?
    @State private var held: Set<String> = []
    @State private var zoomed = false
    @State private var typing = false
    @State private var at = CGPoint(x: 0.5, y: 0.5)
    @State private var missing: String?
    @State private var touched = false

    private var sideways: Bool { height == .compact }

    var body: some View {
        VStack(spacing: 0) {
            GeometryReader { space in
                let fit = fitted(in: space.size)
                if sideways {
                    ZStack { picture(fit); touches() }
                } else {
                    VStack(spacing: 0) {
                        picture(fit)
                        ZStack {
                            Color(white: 0.09)
                            Text(words).font(.footnote).multilineTextAlignment(.center).foregroundStyle(.white.opacity(0.75)).padding(24)
                            touches()
                        }
                    }
                }
            }
            bar
        }
        .background(.black)
        .background { TypedText(active: $typing, type: type, press: press).frame(width: 1, height: 1).opacity(0.01) }
        .environment(\.colorScheme, .dark)
        .statusBarHidden(sideways)
        .persistentSystemOverlays(sideways ? .hidden : .automatic)
        .onChange(of: phase, initial: true) { _, now in now == .active ? open() : close() }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false; close() }
    }

    private func open() {
        guard hands == nil else { return }
        screen.open(kvm)
        let hands = Hands(kvm)
        self.hands = hands
        pad = Trackpad(hands) { defer { held = [] }; return Array(held) }
    }

    private func close() {
        screen.close()
        hands?.close()
        (hands, pad) = (nil, nil)
    }

    private func fitted(in size: CGSize) -> CGSize {
        let scale = min(size.width / screen.size.width, size.height * (sideways ? 1 : 0.6) / screen.size.height)
        return CGSize(width: screen.size.width * scale, height: screen.size.height * scale)
    }

    /// Zoomed in, the picture follows the pointer.
    private func picture(_ size: CGSize) -> some View {
        let scale = zoomed ? 2.5 : 1
        let shift = { (v: Double) in 0.5 - min(1 - 0.5 / scale, max(0.5 / scale, v)) }
        return Picture(screen: screen)
            .frame(width: size.width, height: size.height)
            .scaleEffect(scale)
            .offset(x: shift(at.x) * size.width * scale, y: shift(at.y) * size.height * scale)
            .frame(width: size.width, height: size.height)
            .clipped()
            .contentShape(.rect)
            .overlay { if sideways, screen.state != .live { Text(words).font(.footnote).foregroundStyle(.white).padding(8).background(.black.opacity(0.7), in: .capsule) } }
            .onTapGesture { point in
                guard !sideways, !zoomed, let hands else { return }
                pad?.move(to: CGPoint(x: point.x / size.width, y: point.y / size.height))
                at = hands.at
                hands.click(holding: Array(held))
                held = []
            }
            .frame(maxWidth: .infinity, maxHeight: sideways ? .infinity : nil)
            .onChange(of: size, initial: true) { _, now in pad?.picture = now }
            .onChange(of: pad == nil) { pad?.picture = size }
            .accessibilityElement()
            .accessibilityLabel("The screen of \(name), live")
    }

    private func touches() -> some View {
        Touches { touch in
            guard let pad, let hands else { return }
            switch touch {
            case .down(let id, let point, let time): pad.down(id, point, at: time); touched = true
            case .slide(let id, let point): pad.slide(id, point)
            case .up(let id, let time, let cancelled): pad.up(id, at: time, cancelled: cancelled)
            }
            at = hands.at
        }
        .accessibilityLabel("Trackpad")
        .accessibilityHint("Slide to move, tap to click")
    }

    private var words: String {
        if let missing { return "The KVM can't type \(missing)" }
        switch screen.state {
        case .waiting: return "Getting its screen…"
        case .dark: return "No picture. The Mac may be off, or its display asleep. Return wakes it."
        case .lost: return "Lost touch with its KVM. Trying again…"
        case .live: return touched ? "" : "Slide to move, tap to click, hold to right-click. Two fingers scroll. Tap, then slide, to drag."
        }
    }

    private static let keys: [(String, String, String)] = [("Escape", "Esc", "Escape"), ("Tab", "Tab", "Tab")]
    private static let holds: [(String, String, String)] = [("MetaLeft", "⌘", "Command"), ("AltLeft", "⌥", "Option"), ("ControlLeft", "⌃", "Control"), ("ShiftLeft", "⇧", "Shift")]
    private static let more: [(String, String, String)] = [("ArrowLeft", "←", "Left arrow"), ("ArrowDown", "↓", "Down arrow"), ("ArrowUp", "↑", "Up arrow"), ("ArrowRight", "→", "Right arrow"), ("Enter", "Return", "Return")]

    private var bar: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    key("Keyboard", "Keyboard", on: typing) { typing.toggle() }
                    key("Zoom", "Zoom", on: zoomed) { zoomed.toggle() }
                    ForEach(Self.keys, id: \.0) { code, word, name in key(word, name) { press(code) } }
                    ForEach(Self.holds, id: \.0) { code, word, name in
                        key(word, name, on: held.contains(code)) { if held.remove(code) == nil { held.insert(code) } }
                    }
                    ForEach(Self.more, id: \.0) { code, word, name in key(word, name) { press(code) } }
                }
                .padding(.leading, 12)
            }
            OuroButton("Done") { dismiss() }.padding(.trailing, 12)
        }
        .padding(.vertical, 8)
        .background(.black)
    }

    private func key(_ word: String, _ name: String, on: Bool = false, press: @escaping () -> Void) -> some View {
        OuroButton(name: name, variant: on ? .solid : .outline, action: press) { Text(word).padding(.horizontal, word.count > 1 ? 10 : 0) }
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
