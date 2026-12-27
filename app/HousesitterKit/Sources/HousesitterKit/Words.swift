import Foundation

/// An answer's words without its Markdown, for a notification, which shows plain text only. `Notice` is built with this file.
public func plainWords(_ markdown: String) -> String {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible,
                                                         appliesSourcePositionAttributes: markdown.contains("\\"))
    guard let text = try? AttributedString(markdown: markdown, options: options) else { return markdown }
    var out = "", last: [PresentationIntent.IntentType] = []
    for run in text.runs {
        let path = run.presentationIntent?.components ?? [] // innermost first
        if case .thematicBreak? = path.first?.kind { continue }
        if path.first?.identity != last.first?.identity {
            let item = path.first { if case .listItem = $0.kind { true } else { false } }
            let row = path.dropFirst().first?.identity
            if case .tableCell? = path.first?.kind, row == last.dropFirst().first?.identity { out += ", " } else if !out.isEmpty, !out.hasSuffix("\n") { out += "\n" }
            if let item, !last.contains(where: { $0.identity == item.identity }), case .listItem(let number) = item.kind {
                // The list an item is in stands right after it.
                let list = path[path.index(after: path.firstIndex { $0.identity == item.identity }!)...].first
                if case .orderedList? = list?.kind { out += "\(number). " } else { out += "• " }
            }
        }
        last = path
        let words = String(text[run.range].characters)
        if case .codeBlock? = path.first?.kind { out += words; continue }
        if run.inlinePresentationIntent?.contains(.code) == true || run.link != nil { out += words; continue }
        // Foundation has already removed backslashes from deliberately escaped punctuation.
        if let position = run.markdownSourcePosition, let range = Range(position, in: markdown), markdown[range].contains("\\") {
            out += words
        } else {
            out += unfinishedProse(words)
        }
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
}

// Foundation keeps unmatched openers as text. A partial destination is still part of the answer.
private func unfinishedProse(_ words: String) -> String {
    guard words.contains("](") || words.contains("**") || words.contains("__") else { return words }
    let prose = words.replacing(/(^|\s)\[([^\[\]\n]+)\]\((?![^)\n]*\))/) { match in
        // Foundation can put the destination in the next run as an automatic link.
        let space = words[match.range.upperBound...].first?.isWhitespace == true ? "" : " "
        return "\(match.1)\(match.2)\(space)"
    }
    // A lone * or _ can be part of a name. Only treat it as emphasis alongside another unfinished construct.
    guard prose != words || prose.contains("**") || prose.contains("__") else { return prose }
    let opener = #"(^|\s)(\*{1,2}|_{1,2})(?=\p{L}[\p{L}\p{M}\p{N}]*\s)(?![^\n]*\2(?![\p{L}\p{N}]))"#
    return prose.replacingOccurrences(of: opener, with: "$1", options: .regularExpression)
}
