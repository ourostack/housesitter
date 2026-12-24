import Foundation

/// The keys of a US keyboard, by the names the KVM takes.
public enum Keys {
    public struct Stroke: Equatable, Sendable {
        public var code: String
        public var shift: Bool
    }

    private static let plain: [Character: String] = [" ": "Space", "\n": "Enter", "\t": "Tab", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon", "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote"]
    private static let shifted: [Character: String] = ["!": "Digit1", "@": "Digit2", "#": "Digit3", "$": "Digit4", "%": "Digit5", "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0", "_": "Minus", "+": "Equal", "{": "BracketLeft", "}": "BracketRight", "|": "Backslash", ":": "Semicolon", "\"": "Quote", "<": "Comma", ">": "Period", "?": "Slash", "~": "Backquote"]
    /// What a phone's keyboard puts in place of the plain character.
    private static let smart: [Character: String] = ["‘": "'", "’": "'", "“": "\"", "”": "\"", "–": "-", "—": "--", "…": "...", "\u{a0}": " "]

    /// The key for one character, or nil when a US keyboard has none.
    public static func stroke(_ c: Character) -> Stroke? {
        if c.isASCII, c.isLetter { return Stroke(code: "Key\(c.uppercased())", shift: c.isUppercase) }
        if c.isASCII, c.isNumber { return Stroke(code: "Digit\(c)", shift: false) }
        if let code = plain[c] { return Stroke(code: code, shift: false) }
        return shifted[c].map { Stroke(code: $0, shift: true) }
    }

    /// The keys that type `text`, and the characters there are none for.
    public static func strokes(_ text: String) -> (strokes: [Stroke], missing: String) {
        var out: [Stroke] = [], missing = ""
        for c in text.flatMap({ smart[$0].map(Array.init) ?? [$0] }) {
            if let stroke = stroke(c) { out.append(stroke) } else { missing.append(c) }
        }
        return (out, missing)
    }
}
