import HousesitterKit
import OuroHX
import SwiftUI

/// One Mac: its screen, what it needs, and the facts.
struct MacView: View {
    @Environment(Fleet.self) private var fleet
    let id: Mac.ID
    @State private var takingOver = false
    @State private var asking = false

    private var mac: Mac? { fleet.macs.first { $0.id == id } }

    var body: some View {
        ScrollView {
            if let mac { content(mac).padding() }
        }
        .navigationTitle(mac?.name ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await fleet.refresh() }
        .fullScreenCover(isPresented: $takingOver) {
            if let mac, let kvm = mac.address { TakeOverView(name: mac.name, kvm: kvm) }
        }
        .ouroConfirmDialog("Restart \(mac?.name ?? "this Mac")?", isPresented: $asking, description: "Anything unsaved on it is lost.", confirmLabel: "Restart", tone: .destructive) {
            if let mac { await fleet.start(mac) }
        }
    }

    @ViewBuilder private func content(_ mac: Mac) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            if mac.mayControl {
                Button { takingOver = true } label: { Peek(mac: mac, large: true) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Take over \(mac.name)")
            }
            VStack(alignment: .leading, spacing: 6) {
                OuroBadge(mac.word, tone: mac.badge, variant: .soft)
                if let since = mac.since { Text("Since \(Date(milliseconds: since).short)").foregroundStyle(.secondary) }
                if let note = mac.note { Text(note) }
                if let news = news(mac) { Text(news) }
                if mac.kvm != nil, !mac.reached {
                    Text("Your phone can't reach its KVM, so this is the last that was heard. Check Tailscale, then the KVM's power and network.")
                }
            }
            if mac.mayControl {
                let action = mac.doing == nil ? mac.action : nil
                if let action {
                    OuroButton(action.word, fullWidth: true) {
                        if action.op == "power_cycle" { asking = true } else { Task { await fleet.start(mac) } }
                    }
                }
                OuroButton("Take over", variant: action == nil ? .solid : .outline, fullWidth: true) { takingOver = true }
            }
            OuroItemGroup("About it", variant: .outline) {
                ForEach(facts(mac), id: \.0) { fact in
                    OuroItem(fact.0, size: .sm) { Text(fact.1).foregroundStyle(.secondary) }
                }
            }
            if mac.kvm == nil, mac.note?.contains("KVM") != true {
                Text("It has no KVM, so you can't take it over from here.").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func news(_ mac: Mac) -> String? {
        switch mac.doing {
        case "unlock": return "Unlocking it…"
        case "power_cycle": return "Making sure it's really frozen. This takes about two minutes, then it restarts."
        case "power_on": return "Turning it on…"
        case let other?: return other
        case nil: break
        }
        if let failed = fleet.failed[mac.id] { return failed }
        guard let did = mac.did, Date.now.timeIntervalSince(Date(milliseconds: did.at)) < 600 else { return nil }
        return did.text
    }

    private func facts(_ mac: Mac) -> [(String, String)] {
        let seen = mac.at.map { at in
            let date = Date(milliseconds: at)
            return Date.now.timeIntervalSince(date) < 90 ? "Just now" : date.formatted(.relative(presentation: .named)).capitalized(with: nil)
        }
        let all: [(String, String?)] = [("Used for", mac.kind?.capitalized), ("Agent", mac.agent), ("Power", mac.watts.map { "\(Int($0.rounded())) W" }), ("Last seen", seen ?? "Never")]
        return all.compactMap { name, value in value.map { (name, $0) } }
    }
}

extension Mac {
    var badge: OuroTone {
        switch tone {
        case .good: .success
        case .warn: .warning
        case .bad: .destructive
        case .quiet: .secondary
        }
    }
}
