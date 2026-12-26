import Foundation

/// An answer's words without its Markdown, for a notification, which shows plain text only. `Notice` is built with this file.
public func plainWords(_ markdown: String) -> String {
    guard let text = try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)) else { return markdown }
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
        out += text[run.range].characters
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
}
