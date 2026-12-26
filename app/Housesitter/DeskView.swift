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
                    if let more { Text(more).foregroundStyle(house.soft) }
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

    var body: some View {
        // What it was doing when last heard from is not what it is doing now.
        let gone = fleet.reachedAny == false || fleet.sitterDown != nil
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if gone { Entry(text: "Can’t reach Housesitter right now", why: "This is the last it said.", alarm: true) }
                    if let now = fleet.desk?.now { Entry(text: now.text, why: now.why, when: gone ? now.start?.short.capitalizedFirst : "Now", current: !gone) }
                    ForEach(Array((fleet.desk?.held ?? []).enumerated()), id: \.offset) { Entry(text: $1.text, why: $1.why, needs: $1.needs, when: "On hold") }
                    ForEach(Array((fleet.desk?.past ?? []).enumerated()), id: \.offset) { Entry(text: $1.text, why: $1.why, when: $1.date.short.capitalizedFirst) }
                }
                .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background { Paint(scheme).wall.ignoresSafeArea() }
            .navigationTitle("Housesitter’s work")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Paint(scheme).wall, for: .navigationBar).toolbarBackgroundVisibility(.visible, for: .navigationBar) // or the list shows through behind the title
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } } }
        }
    }
}
