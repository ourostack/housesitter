import AVFoundation
import HousesitterKit
import SwiftUI

/// Shows a Mac's screen as its frames come in.
struct Picture: UIViewRepresentable {
    let screen: LiveScreen

    final class Layer: UIView {
        override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
        var display: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }
    }

    func makeUIView(context: Context) -> Layer {
        let view = Layer()
        view.display.videoGravity = .resizeAspect
        view.isUserInteractionEnabled = false
        let renderer = view.display.sampleBufferRenderer
        screen.show = { [weak view] sample in
            guard view != nil else { return false }
            if renderer.status == .failed || renderer.requiresFlushToResumeDecoding { renderer.flush(); return false }
            renderer.enqueue(sample)
            return true
        }
        return view
    }

    func updateUIView(_ view: Layer, context: Context) {}
}

/// A Mac's screen as it was when you came to it, or a drawing of one. A work Mac's shows only when you take over.
struct Peek: View {
    let mac: Mac
    var large = false
    @State private var screen = LiveScreen()
    @State private var seen: Date?
    @Environment(\.scenePhase) private var phase

    private var shows: Bool { mac.mayControl && mac.kind == "personal" }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                Color(.secondarySystemFill)
                if seen == nil { Image(systemName: "desktopcomputer").font(large ? .largeTitle : .title3).foregroundStyle(.secondary) }
                if shows { Picture(screen: screen).opacity(seen == nil ? 0 : 1) }
            }
            .aspectRatio(16 / 10, contentMode: .fit)
            .clipShape(.rect(cornerRadius: large ? 12 : 6))
            .accessibilityHidden(true)
            if large { Text(words).font(.footnote).foregroundStyle(.secondary) }
        }
        .task(id: phase == .active && shows) {
            guard phase == .active, shows, let kvm = mac.address else { return }
            screen.open(kvm)
            // The last frame stays on after the KVM is let go.
            while screen.state == .waiting, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(200)) }
            if screen.state == .live { seen = .now }
            screen.close()
        }
    }

    private var words: String {
        if let seen { return "Its screen at \(seen.short)" }
        guard mac.kind == "personal" else { return "Its screen shows when you take over." }
        return screen.state == .waiting ? "Getting its screen…" : "No picture just now."
    }
}
