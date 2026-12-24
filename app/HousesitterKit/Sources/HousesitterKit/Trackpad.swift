import CoreGraphics
import Foundation

/// Fingers on the pad, as what the mouse does: slide to move, tap to click, hold to right-click, two fingers to scroll, and
/// tap then slide to drag.
@MainActor public final class Trackpad {
    private let hands: Hands
    /// The keys held for the next press, such as Command; taking them lets them go.
    private let held: () -> [String]
    /// The picture's size on the phone, so a slide covers as much of the Mac's screen as of the picture.
    public var picture = CGSize(width: 1, height: 1)
    public private(set) var placed = false
    private var fingers: [Int: CGPoint] = [:]
    private var moved = 0.0, wheel = 0.0
    private var most = 0
    private var dragging = false
    private var tapped: TimeInterval = -1
    private var hold: Task<Void, Never>?

    public init(_ hands: Hands, held: @escaping () -> [String] = { [] }) {
        self.hands = hands
        self.held = held
    }

    public func down(_ finger: Int, _ point: CGPoint, at now: TimeInterval) {
        let first = !placed // the KVM can't say where the pointer is, so the first touch only puts it in the middle
        if first { move(to: CGPoint(x: 0.5, y: 0.5)) }
        if fingers.isEmpty {
            moved = 0
            most = first ? 0 : 1
            dragging = !first && now - tapped < 0.3
            if dragging { hands.button(.left, true) } else if !first {
                hold = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(600))
                    guard !Task.isCancelled, let self else { return }
                    most = 0
                    hands.click(.right, holding: held())
                }
            }
        } else {
            most = 2
            wheel = 0
            hold?.cancel()
        }
        fingers[finger] = point
    }

    public func slide(_ finger: Int, _ point: CGPoint) {
        guard let was = fingers[finger] else { return }
        fingers[finger] = point
        let dx = point.x - was.x, dy = point.y - was.y, far = hypot(dx, dy)
        moved += far
        guard moved >= 6 else { return }
        hold?.cancel()
        if fingers.count > 1 {
            wheel += dy / Double(fingers.count)
            let lines = Int(wheel / 12)
            if lines != 0 { hands.scroll(lines); wheel -= Double(lines * 12) }
        } else if most < 2 {
            let speed = 1.4 + min(2, far / 12)
            let to = CGPoint(x: hands.at.x + dx * speed / picture.width, y: hands.at.y + dy * speed / picture.height)
            move(to: Self.clearOfCorners(to))
        }
    }

    /// A corner of a Mac can lock it or start its screen saver, so a slide stops just along the edge from one.
    private static func clearOfCorners(_ p: CGPoint) -> CGPoint {
        let near = 0.01
        guard min(p.x, 1 - p.x) < near, min(p.y, 1 - p.y) < near else { return p }
        return CGPoint(x: p.x < 0.5 ? near : 1 - near, y: p.y)
    }

    public func up(_ finger: Int, at now: TimeInterval, cancelled: Bool = false) {
        guard fingers.removeValue(forKey: finger) != nil, fingers.isEmpty else { return }
        hold?.cancel()
        if dragging { hands.button(.left, false) } else if most == 1, moved < 6, !cancelled {
            hands.click(holding: held())
            tapped = now
        }
        dragging = false
    }

    public func move(to point: CGPoint) {
        placed = true
        hands.move(to: point)
    }
}
