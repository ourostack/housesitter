import HousesitterKit
import OuroHX
import SwiftUI

/// A note on the house, which opens to the rest: what Housesitter is busy with, or a Mac without a window that needs you.
struct HouseNote: View {
    let lead: String
    let text: String
    var more: String?
    var alarm = false
    let open: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let house = Paint(scheme)
        Button(action: open) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lead).fontWeight(alarm ? .semibold : .regular).foregroundStyle(alarm ? house.ink : house.soft)
                    Text(text).fontWeight(alarm ? .regular : .semibold).foregroundStyle(alarm ? house.alarm : house.ink).lineLimit(type.isAccessibilitySize ? 4 : 2)
                    if let more { Text(more).foregroundStyle(house.soft).lineLimit(type.isAccessibilitySize ? 4 : 2) }
                }
                .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                if !type.isAccessibilitySize { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(house.soft).accessibilityHidden(true) }
            }
            .font(.subheadline).padding(14)
            .background { RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Paint.lamp.opacity(house.night ? 0.16 : 0.24)) }
            .contentShape(.rect)
        }
        .buttonStyle(.ouroPress)
        .accessibilityElement(children: .combine)
        .dynamicTypeSize(...DynamicTypeSize.accessibility3) // larger, "Housesitter" is too long for the wall
    }
}

/// Housesitter's own work, now, on hold and lately, in the words it wrote itself.
struct DeskView: View {
    @Environment(Fleet.self) private var fleet
    @Environment(\.ouroFoldSheetClose) private var close
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        // What it was doing when last heard from is not what it is doing now.
        let trouble = fleet.sitterTrouble, gone = trouble != nil
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if let trouble { Entry(text: trouble, why: "This is the last it said.", alarm: true) }
                    speaker
                    Text("Notes are kept as written. The reporting box is not necessarily the machine a note concerns.")
                        .font(.subheadline).foregroundStyle(Paint(scheme).soft)
                    if let now = fleet.desk?.now { Entry(text: now.text, why: note(now.why), when: gone ? now.start?.short.capitalizedFirst : "Now", current: !gone) }
                    ForEach(Array((fleet.desk?.held ?? []).enumerated()), id: \.offset) { Entry(text: $1.text, why: note($1.why), needs: $1.needs, when: "On hold") }
                    ForEach(Array((fleet.desk?.past ?? []).enumerated()), id: \.offset) { Entry(text: $1.text, why: note($1.why), when: $1.date.short.capitalizedFirst) }
                }
                .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background { Paint(scheme).wall.ignoresSafeArea() }
            .navigationTitle("Housesitter’s work")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } } }
        }
    }

    private func note(_ words: String?) -> String? {
        guard let words else { return nil }
        if words == "My disk was nearly full, and a full one stops me from keeping records." {
            return words + "\n\nThis note doesn’t identify the disk or any files removed. “My” is Housesitter’s wording, not a machine name."
        }
        if words == "It said 1970, and the unlock depends on the right time." {
            return words + "\n\nThis note doesn’t identify which machine’s clock or which unlock it means."
        }
        return words
    }

    /// Who "I" and "my" are in the entries, once for the whole list.
    private var speaker: some View {
        let house = Paint(scheme)
        let line = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12)) : AnyLayout(HStackLayout(spacing: 12))
        return line {
            OuroAvatar(name: "Housesitter", url: TalkView.face, alt: "", size: .lg).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Housesitter").font(.headline).foregroundStyle(house.ink)
                Text("The AI assistant that looks after your Macs. These are its own notes.").font(.subheadline).foregroundStyle(house.soft)
                if let sitter = fleet.sitter {
                    Text("Reported by the box beside \(fleet.macs.title(of: sitter.mac)). Each note says which machine it concerns when that was recorded.")
                        .font(.subheadline).foregroundStyle(house.soft)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
    }
}
