import OuroHX
import OuroIdeas
import OuroIdeasService
import SwiftUI

enum HouseIdeas {
    @MainActor static func make(testing: Bool) -> Ideas {
        var store = IdeasStore.service(board: "housesitter")
        #if DEBUG
        if testing, UserDefaults.standard.bool(forKey: "ideasSample") {
            store = .service(board: "rehearsal", at: URL(string: "http://127.0.0.1:4194")!)
        }
        #endif
        // Searching would send words before the person presses Send.
        store.find = nil
        return Ideas(words: IdeasWords(
            app: "Housesitter",
            questions: ["what would make looking after your Macs easier?",
                        "what do you keep looking for and not finding?",
                        "what bugs you every time you open Housesitter?"],
            readBy: ["Cloudflare"],
            whoSees: "If it's a yes, anyone can see your idea, without your name. Leave out personal details, passwords and anything private about your Macs."),
            store: store)
    }
}

struct IdeaBoard: View {
    let ideas: Ideas
    @Environment(\.ouroFoldSheetClose) private var close

    var body: some View {
        NavigationStack {
            IdeasBoard(ideas)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } }
                    ToolbarItem(placement: .primaryAction) {
                        Link("Privacy", destination: URL(string: "https://github.com/ourostack/housesitter/blob/main/docs/privacy.md")!)
                    }
                }
        }
    }
}
