import UIKit
@MainActor final class Probe: NSObject, UIGestureRecognizerDelegate {
    static let it = Probe()
    var seen = Set<ObjectIdentifier>(), last = ""
    static func log(_ s: String) {
        guard let p = ProcessInfo.processInfo.environment["PROBE_FILE"], let h = FileHandle(forWritingAtPath: p) else { return }
        h.seekToEndOfFile(); h.write(Data("\(Date().timeIntervalSince1970) app \(s)\n".utf8)); try? h.close()
    }
    func start() {
        Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in MainActor.assumeIsolated { self.look() } }
    }
    func look() {
        var out = ""
        for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
            for w in scene.windows {
                if seen.insert(ObjectIdentifier(w)).inserted { let g = ProbeTouches(target: nil, action: nil); g.cancelsTouchesInView = false; g.delegate = self; w.addGestureRecognizer(g) }
                let hit = w.hitTest(CGPoint(x: 226, y: 605), with: nil)
                var chain: [String] = [], v = hit
                while let x = v, chain.count < 5 { chain.append(String(describing: type(of: x)).prefix(50) + "\(x.frame.integral)"); v = x.superview }
                out += "\n   \(type(of: w)) \(w.bounds.size) lvl \(w.windowLevel.rawValue) key \(w.isKeyWindow) hidden \(w.isHidden) inter \(w.isUserInteractionEnabled) subs \(w.subviews.map { "\(type(of: $0))\($0.isUserInteractionEnabled)" }) hit \(chain)"
            }
            out += "\n   scene \(scene.activationState.rawValue) ignoring \(UIApplication.shared.isIdleTimerDisabled)"
        }
        if out != last { last = out; Self.log(out) }
    }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith o: UIGestureRecognizer) -> Bool { true }
}
final class ProbeTouches: UIGestureRecognizer {
    private func say(_ s: String, _ t: Set<UITouch>) { for x in t { Probe.log("touch \(s) \(x.location(in: nil)) in \(type(of: view!)) on \(x.view.map { "\(type(of: $0))".prefix(60) } ?? "nil")") } }
    override func touchesBegan(_ t: Set<UITouch>, with e: UIEvent) { say("began", t) }
    override func touchesEnded(_ t: Set<UITouch>, with e: UIEvent) { say("ended", t); state = .failed }
    override func touchesCancelled(_ t: Set<UITouch>, with e: UIEvent) { say("cancelled", t); state = .failed }
}
