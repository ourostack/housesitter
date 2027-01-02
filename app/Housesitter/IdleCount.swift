#if DEBUG
import ObjectiveC
import UIKit

/// UI tests only, and only in a debug build: XCTest's count of the UIKit animations each tap waits for. A UI test loads the count into the
/// app (`XCTAnimationsIdleNotifier`): each start of a UIKit animation adds one, each stop takes one away, and a tap waits until none is
/// open, for 60 s at most ("App animations complete notification not received"). On the open Duo, UIKit sometimes leaves one counted that
/// nothing will ever stop: after turning the phone in full screen, or closing the chat with the keyboard up. Every tap then waits 60 s, and
/// "Close full screen", which stays 4 s after the tap that shows it, is gone before the next tap comes (#2123; ourostack/anyhoo hit the
/// same). XCTest's count only, never the app's: with one counted open for 5 s and no UIKit animation running on any layer, this tells
/// XCTest it stopped, and the log says so ("xctest hold").
@MainActor enum IdleCount {
    static func watch() {
        Task {
            var notifier: AnyClass?, waited = 0
            while notifier == nil, waited < 60 { // a UI test loads it just after launch
                try? await Task.sleep(for: .seconds(1))
                (notifier, waited) = (NSClassFromString("XCTAnimationsIdleNotifier"), waited + 1)
            }
            guard let notifier, let state = NSClassFromString("UIViewAnimationState") else { return }
            var (open, empty, said) = (0, 0, "")
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                let on = call(notifier, "isAnimationInProgress") == true ? moving(state) : nil
                open = on == nil ? 0 : open + 1
                empty = on?.isEmpty == true ? empty + 1 : 0
                if let on, !on.isEmpty {
                    let now = on.joined(separator: "; ")
                    if open >= 10, now != said { NSLog("xctest hold: XCTest has counted one open for %d s, and these move: %@", open, now) }
                    said = now
                }
                guard empty >= 5 else { continue }
                var told = 0
                while call(notifier, "isAnimationInProgress") == true, told < 100 { call(notifier, "animationDidStop"); told += 1 }
                NSLog("xctest hold: XCTest counted a UIKit animation open for %d s, the last %d with none on any layer; told it %d stopped", open, empty, told)
                (open, empty, said) = (0, 0, "")
            }
        }
    }

    /// UI tests only (`-strandAnimation YES`): three seconds after XCTest loads its count, leaves it one above what is open, as UIKit did
    /// on the Duo. One UIKit animation is told it started a second time, through its own delegate, and stops once. Then an element named
    /// "Stranded one animation" appears, so a test knows it happened.
    static func strandOne() {
        Task {
            for _ in 0..<60 where NSClassFromString("XCTAnimationsIdleNotifier") == nil { try? await Task.sleep(for: .seconds(1)) }
            try? await Task.sleep(for: .seconds(3))
            var window: UIWindow?
            for _ in 0..<60 {
                window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
                if window != nil { break }
                try? await Task.sleep(for: .seconds(1))
            }
            guard let window else { return NSLog("xctest hold: no window to strand a count in") }
            let held = UIView(frame: CGRect(x: 0, y: 0, width: 2, height: 2))
            window.addSubview(held)
            UIView.animate(withDuration: 0.3, animations: { held.center.y += 100 }, completion: { _ in held.removeFromSuperview() })
            guard let animation = held.layer.animation(forKey: "position"), let started = animation.delegate as? NSObject else {
                return NSLog("xctest hold: no UIKit animation to strand a count with")
            }
            started.perform(NSSelectorFromString("animationDidStart:"), with: animation)
            let mark = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
            (mark.isAccessibilityElement, mark.accessibilityLabel, mark.isUserInteractionEnabled) = (true, "Stranded one animation", false)
            window.addSubview(mark)
            NSLog("xctest hold: stranded one in XCTest's count")
        }
    }

    /// A class method of XCTest's notifier that takes nothing: its answer, if it gives one.
    @discardableResult private static func call(_ notifier: AnyClass, _ name: String) -> Bool? {
        let selector = NSSelectorFromString(name)
        guard let method = class_getClassMethod(notifier, selector) else { return nil }
        if name.hasPrefix("is") {
            typealias Ask = @convention(c) (AnyClass, Selector) -> Bool
            return unsafeBitCast(method_getImplementation(method), to: Ask.self)(notifier, selector)
        }
        typealias Tell = @convention(c) (AnyClass, Selector) -> Void
        unsafeBitCast(method_getImplementation(method), to: Tell.self)(notifier, selector)
        return nil
    }

    /// The UIKit animations still running, ones XCTest counts, on the layers of the app's windows: each by its key and the view it moves.
    /// One that repeats for ever, is paused or has ended and stays on its layer holds no tap: XCTest doesn't wait on it.
    private static func moving(_ state: AnyClass) -> [String] {
        func found(_ layer: CALayer) -> [String] {
            let global = CACurrentMediaTime(), now = layer.convertTime(global, from: nil), paused = layer.convertTime(global + 1, from: nil) == now
            return (layer.animationKeys() ?? []).compactMap { key in
                guard !paused, let animation = layer.animation(forKey: key), animation.repeatCount <= 1, animation.repeatDuration == 0,
                      animation.beginTime == 0 || now < animation.beginTime + animation.duration + 1,
                      (animation.delegate as? NSObject)?.isKind(of: state) == true else { return nil }
                let view = layer.delegate.map { String(describing: type(of: $0)) } ?? String(describing: type(of: layer))
                return String(format: "%@ on %@ (%.1f s, %.1f s left)", key, view, animation.duration, animation.beginTime + animation.duration - now)
            }
            + (layer.sublayers ?? []).flatMap(found) + (layer.mask.map(found) ?? [])
        }
        return UIApplication.shared.connectedScenes.flatMap { ($0 as? UIWindowScene)?.windows.flatMap { found($0.layer) } ?? [] }
    }
}
#endif
