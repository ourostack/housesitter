import HousesitterKit
import OuroHX
import SwiftUI

/// A Mac's screen on all of the phone, to watch: no frame, and as large as you pinch it. It has only the picture, so no touch reaches the Mac.
struct FullScreen: View {
    let mac: Mac
    let screen: Screen
    /// Nil where turning the phone brought you here, and turning it back or the back button takes you out.
    var close: (() -> Void)?
    @Environment(\.accessibilityVoiceOverEnabled) private var spoken
    @Environment(\.accessibilitySwitchControlEnabled) private var switched
    @Environment(\.scenePhase) private var phase
    /// The button leaves the Mac's screen clear until the next tap.
    @State private var offered = true

    var body: some View {
        OuroFoldReader { posture, _ in
            ZStack(alignment: .topLeading) {
                Color.black
                LargePicture(screen: screen, size: screen.live.size) { offered.toggle() }
                    .saturation(mac.frozen ? 0.4 : 1)
                    .accessibilityElement()
                    .accessibilityLabel("The screen of \(mac.title), \(mac.frozen ? "frozen" : "live")")
                    .accessibilityAddTraits(.isImage)
                    .overlay(alignment: .bottom) {
                        if let words {
                            Text(words).font(.footnote).foregroundStyle(.white).padding(.horizontal, 14).padding(.vertical, 8)
                                .background(.black.opacity(0.7), in: .rect(cornerRadius: 18, style: .continuous)).padding(24)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility1) // it lies on the Mac's screen
                        }
                    }
                    // Half folded, it stands above the fold.
                    .frame(height: posture.tabletop?.first.height)
            }
        }
        .ignoresSafeArea()
        .overlay(alignment: .topLeading) {
            ZStack {
                if let close, offered || spoken || switched {
                    OuroButton(name: "Close full screen", variant: .glass, size: .lg, shape: .pill, action: close) { Image(systemName: "xmark").fontWeight(.semibold) }
                        .padding(12)
                        .transition(.opacity)
                }
            }
            .ouroAnimation(.base, value: offered)
        }
        .task(id: offered) {
            guard offered else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { offered = false }
        }
        .task(id: phase != .background) {
            guard phase != .background, let kvm = mac.address else { return }
            screen.watch(kvm)
            while !Task.isCancelled { try? await Task.sleep(for: .seconds(60)) }
            screen.stop()
        }
        .covers(close)
        .environment(\.colorScheme, .dark)
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .staysAwake()
    }

    private var words: String? {
        if let trouble = screen.live.trouble { return trouble }
        switch screen.live.state {
        case .waiting: return "Getting its screen…"
        case .live: return mac.frozen ? "Stuck on this picture" : nil
        case .dark: return "No picture. It may be off, or its display asleep."
        case .lost: return "Lost its picture. Trying again…"
        }
    }
}

private extension View {
    /// VoiceOver stays in it until it is closed. Turned sideways there is nothing to close: the back button is the way out.
    @ViewBuilder func covers(_ close: (() -> Void)?) -> some View {
        if let close { accessibilityElement(children: .contain).accessibilityAddTraits(.isModal).accessibilityAction(.escape, close) } else { self }
    }
}

extension View {
    /// The phone doesn't lock itself while this is on it.
    func staysAwake() -> some View { modifier(Awake()) }
}

private struct Awake: ViewModifier {
    @MainActor private static var holders = 0 { didSet { UIApplication.shared.isIdleTimerDisabled = holders > 0 } }
    func body(content: Content) -> some View { content.onAppear { Self.holders += 1 }.onDisappear { Self.holders -= 1 } }
}
