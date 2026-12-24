import CoreGraphics
import Foundation
import Observation

/// A Mac's mouse and keyboard. The pointer is a point on its screen, each way from 0 to 1.
@MainActor @Observable public final class Hands {
    public enum Button: String, Sendable { case left, right }
    /// Why taps and keys don't get there, for as long as they don't.
    public private(set) var trouble: String?
    public private(set) var at = CGPoint(x: 0.5, y: 0.5)
    @ObservationIgnored private var send: (String, [String: Any]) -> Void
    @ObservationIgnored private var end: () -> Void
    @ObservationIgnored private var turn: Task<Void, Never>?
    @ObservationIgnored private var slow: Task<Void, Never>?

    public convenience init(_ kvm: KVM) {
        self.init { _, _ in }
        // The KVM says how it is as soon as it takes us, so hearing nothing means it hasn't.
        slow = Task { [weak self] in
            try? await Task.sleep(for: .seconds(6))
            if !Task.isCancelled { self?.trouble = Self.away }
        }
        let line = Line(kvm, "/api/hands") { [weak self] in self?.hear($0) }
        (send, end) = (line.send, line.close)
    }

    init(send: @escaping (String, [String: Any]) -> Void, end: @escaping () -> Void = {}) {
        self.send = send
        self.end = end
    }

    private static let away = "Your taps and keys aren’t reaching it. Trying again…"

    func hear(_ heard: Line.Heard) {
        slow?.cancel()
        switch heard {
        case .lost: trouble = Self.away
        case .refused: trouble = "It takes control only from its owner’s phone, and doesn’t take this one for that."
        case .opened, .text, .bytes: if trouble != nil { trouble = nil }
        }
    }

    static func place(_ v: Double) -> Int { Int((min(1, max(0, v)) * 65534 - 32767).rounded()) }

    public func move(to point: CGPoint) {
        at = CGPoint(x: min(1, max(0, point.x)), y: min(1, max(0, point.y)))
        send("mouse_move", ["to": ["x": Self.place(at.x), "y": Self.place(at.y)]])
    }

    public func button(_ button: Button, _ down: Bool) { send("mouse_button", ["button": button.rawValue, "state": down]) }

    public func scroll(_ lines: Int) { send("mouse_wheel", ["delta": ["x": 0, "y": lines]]) }

    private func key(_ code: String, _ down: Bool, finish: Bool = false) { send("key", ["key": code, "state": down, "finish": finish]) }

    private func then(_ work: @escaping @MainActor () async -> Void) {
        let before = turn
        turn = Task { await before?.value; await work() }
    }

    /// The KVM sends keys and the mouse apart, so a held key gets a moment to arrive first and to outlast the click.
    public func click(_ which: Button = .left, holding held: [String] = []) {
        guard !held.isEmpty else { button(which, true); button(which, false); return }
        then { [self] in
            for h in held { key(h, true) }
            try? await Task.sleep(for: .milliseconds(50))
            button(which, true)
            button(which, false)
            try? await Task.sleep(for: .milliseconds(50))
            for h in held { key(h, false) }
        }
    }

    public func press(_ code: String, holding held: [String] = []) {
        then { [self] in
            for h in held { key(h, true) }
            key(code, true, finish: true)
            for h in held.reversed() { key(h, false) }
            try? await Task.sleep(for: .milliseconds(15)) // pasted text comes in no faster than a Mac takes it
        }
    }

    /// Types it, and returns the characters a US keyboard hasn't got.
    @discardableResult public func type(_ text: String, holding held: [String] = []) -> String {
        let (strokes, missing) = Keys.strokes(text)
        for s in strokes { press(s.code, holding: s.shift ? held + ["ShiftLeft"] : held) }
        return missing
    }

    /// For a test: everything asked so far has been sent.
    func settled() async { await turn?.value }

    public func close() { slow?.cancel(); end() }
}
