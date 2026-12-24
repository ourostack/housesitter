import AVFoundation
import HousesitterKit
import SwiftUI

/// What was last seen of each Mac, so going from its window to its page and back never starts from an empty glass.
@MainActor @Observable final class Screens {
    @ObservationIgnored private var all: [Mac.ID: Screen] = [:]
    subscript(_ id: Mac.ID) -> Screen {
        if let it = all[id] { return it }
        let new = Screen()
        all[id] = new
        return new
    }
}

/// One Mac's screen, shown in as many places as it is on. It only ever receives: nothing here can reach the Mac.
@MainActor @Observable final class Screen {
    let live = LiveScreen()
    /// When its last frame came, at the start of each look.
    private(set) var seen: Date?
    @ObservationIgnored private var watchers = 0
    @ObservationIgnored private var glasses: [ObjectIdentifier: Glass] = [:]
    @ObservationIgnored private var key: CMSampleBuffer?

    init() { live.show = { [weak self] in self?.show($0) ?? false } }

    /// Watches until as many have stopped as started, so handing it from one view to the next never drops the picture.
    func watch(_ kvm: KVM) {
        watchers += 1
        if watchers == 1 { live.open(kvm) }
    }

    func stop() {
        watchers -= 1
        if watchers == 0 { live.close() }
    }

    /// Takes one look, and lets go.
    func glance(_ kvm: KVM) async {
        watch(kvm)
        while live.state == .waiting, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(200)) }
        stop()
    }

    private func show(_ sample: CMSampleBuffer) -> Bool {
        let isKey = sample.isKey
        if isKey { (key, seen) = (sample, .now) }
        var shown = glasses.isEmpty
        for glass in glasses.values where glass.take(sample, isKey: isKey) { shown = true }
        return shown
    }

    fileprivate func join(_ glass: Glass) {
        glasses[ObjectIdentifier(glass)] = glass
        if let key { glass.start(with: key) }
    }

    fileprivate func leave(_ glass: Glass) { glasses[ObjectIdentifier(glass)] = nil }
}

private extension CMSampleBuffer {
    /// Whether it can be shown with none before it: one of its units is an IDR picture.
    var isKey: Bool {
        guard let data = try? dataBuffer?.dataBytes() else { return false }
        var at = data.startIndex
        while at + 4 < data.endIndex {
            if data[at + 4] & 31 == 5 { return true }
            at += 4 + data[at..<at + 4].reduce(0) { $0 << 8 | Int($1) }
        }
        return false
    }
}

private final class Glass: UIView {
    override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
    private var renderer: AVSampleBufferVideoRenderer { (layer as! AVSampleBufferDisplayLayer).sampleBufferRenderer }
    /// Whether it has every frame since a key frame.
    private var following = false
    private var began: Date?

    func start(with key: CMSampleBuffer) { renderer.enqueue(key) }

    func take(_ sample: CMSampleBuffer, isKey: Bool) -> Bool {
        if renderer.status == .failed || renderer.requiresFlushToResumeDecoding { renderer.flush(); following = false }
        if isKey { following = true }
        if following { renderer.enqueue(sample) }
        // A decoder that can't read the video may never say so. Then the glass stays black however much it is given.
        began = began ?? .now
        return following && ((layer as! AVSampleBufferDisplayLayer).isReadyForDisplay || began!.timeIntervalSinceNow > -3)
    }
}

struct Picture: UIViewRepresentable {
    let screen: Screen

    func makeUIView(context: Context) -> UIView {
        let glass = Glass()
        (glass.layer as! AVSampleBufferDisplayLayer).videoGravity = .resizeAspect
        glass.isUserInteractionEnabled = false
        screen.join(glass)
        return glass
    }

    func updateUIView(_ view: UIView, context: Context) {}
    func makeCoordinator() -> Screen { screen }
    static func dismantleUIView(_ view: UIView, coordinator: Screen) { if let glass = view as? Glass { coordinator.leave(glass) } }
}

/// The picture as large as there is room for: pinch it, or tap twice, for a closer look, and slide to look around.
struct LargePicture: UIViewRepresentable {
    let screen: Screen
    let size: CGSize
    let tapped: () -> Void

    func makeUIView(context: Context) -> Loupe {
        let loupe = Loupe()
        screen.join(loupe.glass)
        return loupe
    }

    func updateUIView(_ loupe: Loupe, context: Context) { (loupe.picture, loupe.tapped) = (size, tapped) }
    func makeCoordinator() -> Screen { screen }
    static func dismantleUIView(_ loupe: Loupe, coordinator: Screen) { coordinator.leave(loupe.glass) }

    final class Loupe: UIScrollView, UIScrollViewDelegate {
        fileprivate let glass = Glass()
        var tapped: () -> Void = {}
        var picture = CGSize(width: 16, height: 9) { didSet { if picture != oldValue { fit() } } }
        private var room = CGSize.zero

        init() {
            super.init(frame: .zero)
            delegate = self
            maximumZoomScale = 6
            (showsVerticalScrollIndicator, showsHorizontalScrollIndicator) = (false, false)
            contentInsetAdjustmentBehavior = .never
            (glass.layer as! AVSampleBufferDisplayLayer).videoGravity = .resizeAspect
            addSubview(glass)
            let once = UITapGestureRecognizer(target: self, action: #selector(tap)), twice = UITapGestureRecognizer(target: self, action: #selector(closer))
            twice.numberOfTapsRequired = 2
            once.require(toFail: twice)
            [once, twice].forEach(addGestureRecognizer)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.size != room { room = bounds.size; fit() }
        }

        /// All of it in sight, in the middle.
        private func fit() {
            guard room.width > 0, room.height > 0, picture.width > 0, picture.height > 0 else { return }
            zoomScale = 1
            let scale = min(room.width / picture.width, room.height / picture.height)
            glass.frame = CGRect(x: 0, y: 0, width: picture.width * scale, height: picture.height * scale)
            contentSize = glass.frame.size
            center()
            contentOffset = CGPoint(x: -contentInset.left, y: -contentInset.top)
        }

        private func center() {
            let side = max(0, (room.width - glass.frame.width) / 2), top = max(0, (room.height - glass.frame.height) / 2)
            contentInset = UIEdgeInsets(top: top, left: side, bottom: top, right: side)
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { glass }
        func scrollViewDidZoom(_ scrollView: UIScrollView) { center() }

        @objc private func tap() { tapped() }

        /// Close enough to fill the phone, where you tapped.
        @objc private func closer(_ taps: UITapGestureRecognizer) {
            let moves = !UIAccessibility.isReduceMotionEnabled
            guard zoomScale == 1 else { return setZoomScale(1, animated: moves) }
            let scale = min(maximumZoomScale, max(2, room.width / glass.bounds.width, room.height / glass.bounds.height)), at = taps.location(in: glass)
            let part = CGSize(width: room.width / scale, height: room.height / scale)
            zoom(to: CGRect(x: at.x - part.width / 2, y: at.y - part.height / 2, width: part.width, height: part.height), animated: moves)
        }
    }
}
