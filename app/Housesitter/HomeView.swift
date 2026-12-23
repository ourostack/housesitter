import HousesitterKit
import OuroHX
import SwiftUI

enum Place: Hashable { case mac(Mac.ID), talk(Fleet.Sitter) }

/// Every Mac, and the one Housesitter to ask about them.
struct HomeView: View {
    @Environment(Fleet.self) private var fleet
    @Environment(\.scenePhase) private var phase
    @State private var path: [Place] = []
    @State private var adding = ""

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if fleet.added.isEmpty { AddView(address: $adding) } else { list }
            }
            .navigationTitle("Macs")
            .navigationDestination(for: Place.self) { place in
                switch place {
                case .mac(let id): MacView(id: id)
                case .talk(let sitter): TalkView(sitter: sitter)
                }
            }
        }
        .onOpenURL { url in
            guard let kvm = KVM(link: url) else { return }
            adding = kvm.url.absoluteString
            Task { try? await fleet.add(kvm) }
        }
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await fleet.refresh()
                try? await Task.sleep(for: .seconds(fleet.macs.contains { $0.doing != nil } ? 4 : 30))
            }
        }
    }

    private var list: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if fleet.reachedAny == false {
                    OuroBanner("Can't reach any KVM", description: "Check that Tailscale is on. This is what they last said.", tone: .warning)
                } else {
                    Text(Fleet.summary(fleet.macs)).font(.body).foregroundStyle(.secondary)
                }
                if let sitter = fleet.sitter {
                    OuroItemGroup(variant: .outline) {
                        OuroItem("Housesitter", description: "Ask about your Macs", onPress: { path.append(.talk(sitter)) }) {
                            Image(systemName: "bubble.left.and.text.bubble.right").font(.title3).accessibilityHidden(true)
                        } actions: { Chevron() }
                    }
                }
                if !fleet.macs.isEmpty {
                    OuroItemGroup(variant: .outline) {
                        ForEach(fleet.macs) { mac in
                            OuroItem(mac.name, description: mac.line, mediaSize: .md, onPress: { path.append(.mac(mac.id)) }) {
                                Peek(mac: mac)
                            } actions: { Chevron() }
                        }
                    }
                }
            }
            .padding()
        }
        .refreshable { await fleet.refresh() }
    }
}

struct Chevron: View {
    var body: some View {
        Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
    }
}

/// The first KVM. The rest are found from it.
struct AddView: View {
    @Environment(Fleet.self) private var fleet
    @Binding var address: String
    @State private var error: String?
    @State private var trying = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Paste the address of one KVM's page. The others are found from it.")
                OuroTextField("KVM address", text: $address, placeholder: "kvm-name.tailnet.ts.net", error: error, type: .url, onSubmit: add)
                OuroButton("Add", fullWidth: true, loading: trying, loadingLabel: "Looking for it", action: add)
                    .disabled(address.isEmpty)
                Text("This phone needs Tailscale on, signed in to the same tailnet as your KVMs.").font(.footnote).foregroundStyle(.secondary)
            }
            .padding()
        }
    }

    private func add() {
        guard !trying else { return }
        guard let kvm = KVM(address) else { error = "That isn't an address. It looks like kvm-name.tailnet.ts.net"; return }
        trying = true
        error = nil
        Task {
            do { try await fleet.add(kvm) } catch { self.error = "No answer from it. Check the address, and that Tailscale is on." }
            trying = false
        }
    }
}

extension Mac {
    /// How it is, in the one line a row has.
    var line: String {
        if let since { return "\(word) since \(Date(milliseconds: since).short)" }
        return ([word, kind?.capitalized, agent] as [String?]).compactMap(\.self).joined(separator: " · ")
    }
}

extension Date {
    init(milliseconds: Double) { self.init(timeIntervalSince1970: milliseconds / 1000) }

    /// A time today, else the day too.
    var short: String {
        Calendar.current.isDateInToday(self) ? formatted(date: .omitted, time: .shortened)
            : formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
    }
}
