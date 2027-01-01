import HousesitterKit
import OuroHX
import SwiftUI

/// What you asked your agents for: what needs you, then who has each other thing. A tap on one shows its parts, and a tap on
/// a part that isn't done asks Housesitter about it.
struct AskedView: View {
    @Environment(Fleet.self) private var fleet
    @Environment(\.ouroFoldSheetClose) private var close
    @Environment(\.colorScheme) private var scheme
    @Binding var path: [String]
    @Binding var asking: Asking?

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) { list }
                    .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .refreshable { await fleet.refreshWanted() }
            .background { Paint(scheme).wall.ignoresSafeArea() }
            .navigationTitle("What you asked for")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } } }
            .navigationDestination(for: Wanted.Thing.ID.self) { id in PushedPage { ThingView(id: id, asking: $asking) } }
        }
        .ouroFoldSheet(item: $asking, closeLabel: nil) { TalkView(sitter: $0.sitter, about: $0.about, starting: $0.starting) }
    }

    @ViewBuilder private var list: some View {
        if let trouble = fleet.wantedTrouble {
            Entry(text: "Can’t read off-network reports", why: trouble, alarm: true)
        }
        if fleet.reachedAny == false, !fleet.hasOffNetworkReports {
            Unreachable()
        } else if let wanted = fleet.wanted, !wanted.told {
            Text("None of your Macs say what they were asked yet. They do once Housesitter on them is up to date.").font(.subheadline).foregroundStyle(Paint(scheme).soft)
        } else if let wanted = fleet.wanted {
            if !wanted.leave.isEmpty {
                heading("Requests for your OK")
                ForEach(wanted.leave) { leave in
                    VStack(alignment: .leading, spacing: 8) {
                        Entry(text: leave.until <= Date() ? "\(leave.agent.name.typeset)’s request expired" : "\(leave.agent.name.typeset) needs your OK", why: "Request “\(leave.id)” on \(fleet.macs.title(of: leave.agent.mac)).")
                        NavigationLink {
                            PushedPage { RequestView(leave: leave, asking: $asking) }
                        } label: {
                            Label("Request details", systemImage: "chevron.forward").frame(minHeight: 44)
                        }
                        .buttonStyle(.ouroPress)
                        .accessibilityLabel("Request details for \(leave.id)")
                    }
                }
            }
            if wanted.needsYou > 0 {
                heading("Needs you")
                things(wanted, .needsYou)
            } else if wanted.quiet.isEmpty {
                Text("Nothing you asked for is waiting for you.").font(.subheadline).foregroundStyle(Paint(scheme).soft)
            }
            group(wanted, .now, "Being worked on now")
            group(wanted, .later, "Carries on later")
            group(wanted, .nobody, "No one listed")
            let silent = wanted.quiet.filter { $0.heard == nil }
            if silent.count < wanted.quiet.count {
                heading("Not heard from lately")
                ForEach(wanted.quiet, id: \.self) { agent in
                    if let report = agent.report(in: wanted.quiet, macs: fleet.macs) { Entry(text: fleet.macs.title(of: agent.mac), why: "Last heard from: \(report.time). What \(agent.name.typeset) has there may have changed, and something may be waiting for you.") }
                }
                things(wanted, .old)
            }
            if !silent.isEmpty {
                heading("Not telling yet")
                ForEach(silent, id: \.self) { agent in
                    Entry(text: fleet.macs.title(of: agent.mac), why: "It doesn’t say what you asked \(agent.name.typeset) for, so something may be waiting for you.")
                }
            }
        } else {
            Text("Asking your Macs…").font(.subheadline).foregroundStyle(Paint(scheme).soft)
        }
    }

    @ViewBuilder private func group(_ wanted: Wanted, _ group: Wanted.Group, _ title: String) -> some View {
        if !wanted.things(group).isEmpty {
            heading(title)
            things(wanted, group)
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title).font(.title3.weight(.semibold)).foregroundStyle(Paint(scheme).ink).padding(.top, 8).accessibilityAddTraits(.isHeader)
    }

    private func things(_ wanted: Wanted, _ group: Wanted.Group) -> some View {
        ForEach(wanted.things(group)) { thing in
            NavigationLink(value: thing.id) { Row(thing: thing, quiet: wanted.quiet) }.buttonStyle(.ouroPress)
        }
    }

    fileprivate struct Unreachable: View {
        var body: some View { Entry(text: "Can’t reach your Macs right now", why: "Who has what may have changed since, so it isn’t shown.", alarm: true) }
    }

    private struct Row: View {
        let thing: Wanted.Thing
        let quiet: [Wanted.Agent]
        @Environment(Fleet.self) private var fleet
        @Environment(\.colorScheme) private var scheme
        @Environment(\.dynamicTypeSize) private var type

        var body: some View {
            let house = Paint(scheme)
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(thing.words).font(.headline).foregroundStyle(house.ink).lineLimit(3)
                    if let who = thing.whoHasIt(fleet.macs, quiet: quiet) { Text(who) }
                    Text(thing.progress)
                }
                .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                if !type.isAccessibilitySize { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).accessibilityHidden(true) }
            }
            .font(.subheadline).foregroundStyle(house.soft)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: 44).contentShape(.rect)
            .accessibilityElement(children: .combine)
        }
    }
}

private struct RequestView: View {
    let leave: Wanted.Leave
    @Binding var asking: Asking?
    @Environment(Fleet.self) private var fleet
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Entry(text: "Request “\(leave.id)”", why: leave.explanation(on: fleet.macs.title(of: leave.agent.mac)))
                Text("Reported requester: “\(leave.agent.name)”. Tool: \(leave.tool ?? "not recorded").")
                if leave.until <= Date() {
                    Text("This request has expired. It is not a current decision.")
                } else if let sitter = fleet.reachableSitter {
                    OuroButton("Ask Housesitter for missing details", variant: .outline) {
                        asking = Asking(sitter: sitter, about: leave.agent.mac, starting: leave.question(on: fleet.macs.title(of: leave.agent.mac)))
                    }
                    Text("This opens an unsent question, not the approval conversation. Opening it sends nothing and approves nothing.")
                } else {
                    Text("Housesitter isn’t reachable, so you can’t ask it for the missing details here.")
                }
            }
            .font(.subheadline).foregroundStyle(Paint(scheme).soft)
            .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
        }
        .background { Paint(scheme).wall.ignoresSafeArea() }
        .navigationTitle("Request details").navigationBarTitleDisplayMode(.inline)
        .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
    }
}

/// One thing you asked for: your words, and every part with who has it.
private struct ThingView: View {
    let id: Wanted.Thing.ID
    @Binding var asking: Asking?
    @Environment(Fleet.self) private var fleet
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let house = Paint(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let trouble = fleet.wantedTrouble {
                    Entry(text: "Can’t read off-network reports", why: trouble, alarm: true)
                }
                if fleet.reachedAny == false, !fleet.hasOffNetworkReports {
                    AskedView.Unreachable()
                } else if fleet.wanted == nil {
                    Text("Asking your Macs…")
                } else if let thing = fleet.wanted?.things.first(where: { $0.id == id }) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(thing.words).font(.title3.weight(.semibold)).foregroundStyle(house.ink).textSelection(.enabled).accessibilityAddTraits(.isHeader)
                        if let asked = thing.asked { Text("You asked \(asked.said).") }
                        if thing.group == .needsYou { Text("Its agent is waiting for you.").fontWeight(.medium).foregroundStyle(house.alarm) }
                        if thing.session == .this { Text("An agent is working on this. It doesn’t say which part.") }
                        if thing.session == .several { Text("An agent is working on this, or on something else kept with it. It doesn’t say which.") }
                        if thing.group == .old, let agent = thing.keepers.first(where: \.quiet) { Text("\(fleet.macs.title(of: agent.mac)) was \(agent.since), so this may have changed.").foregroundStyle(house.alarm) }
                    }
                    VStack(alignment: .leading, spacing: 16) { ForEach(Array(thing.parts.enumerated()), id: \.offset) { part($1, of: thing) } }
                    if thing.session == nil, thing.parts.contains(where: { !$0.done && $0.who.isEmpty }) { Text("Someone may have started a part without saying so.") }
                    if let open = chat(thing) { OuroButton("Ask about this", variant: .outline, action: open) }
                } else {
                    Text("This is finished, or your Macs no longer say anything about it.")
                }
            }
            .font(.subheadline).foregroundStyle(house.soft)
            .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background { house.wall.ignoresSafeArea() }
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
    }

    @ViewBuilder private func part(_ part: Wanted.Part, of thing: Wanted.Thing) -> some View {
        if !part.done, let open = chat(thing, part) {
            Button(action: open) { line(part, old: thing.keepers.allSatisfy(\.quiet), working: thing.session == .this, opens: true) }.buttonStyle(.ouroPress).accessibilityHint("Asks Housesitter about it")
        } else {
            line(part, old: thing.keepers.allSatisfy(\.quiet), working: thing.session == .this)
        }
    }

    private func line(_ part: Wanted.Part, old: Bool, working: Bool, opens: Bool = false) -> some View {
        let house = Paint(scheme)
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: part.done ? "checkmark.circle.fill" : part.who.isEmpty ? "circle.dashed" : "circle").foregroundStyle(house.soft).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(part.text).foregroundStyle(part.done ? house.soft : house.ink)
                Text(part.how(fleet.macs, working: working))
                if let wait = part.wait { Text(thingWait(wait, old: old)) }
            }
            .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
            if opens { Image(systemName: "bubble.left").foregroundStyle(.tint).accessibilityHidden(true) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: opens ? 44 : 0).contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private func thingWait(_ wait: Wanted.Wait, old: Bool) -> String {
        wait.explanation(old: old) + (wait.state == "waiting" ? fleet.reachableSitter == nil ? " Housesitter isn’t reachable to ask for details." : " Tap this part to ask Housesitter for details." : "")
    }

    /// Opens the chat with Housesitter, or nil when none can be reached.
    private func chat(_ thing: Wanted.Thing, _ part: Wanted.Part? = nil) -> (() -> Void)? {
        guard let sitter = fleet.reachableSitter else { return nil }
        let whole = "“\(thing.words.typeset)”", mac = (part?.first?.agent ?? thing.waiting.first ?? thing.first?.agent ?? thing.keepers.first)?.mac
        return { asking = Asking(sitter: sitter, about: mac, starting: "About \(part.map { "“\($0.text.typeset)”, part of \(whole)" } ?? whole): ") }
    }
}

extension Wanted {
    /// How many things are at each point, for the note on the house.
    var counts: String {
        let all = [(things(.now).count, "being worked on"), (things(.later).count, "set for later"), (things(.nobody).count, "with no one listed")].filter { $0.0 > 0 }
        return all.isEmpty ? things.isEmpty && quiet.isEmpty ? "Nothing is open" : "No news lately" : all.map { "\($0.0) \($0.1)" }.joined(separator: ", ")
    }

    /// What needs you first: an agent that waits for your OK gives up in time.
    var first: String? { leave.first(where: { $0.until > .now }).map { "\($0.agent.name.typeset) needs your OK before \($0.until.deadline)" } ?? things(.needsYou).first?.words }

    func nothingWaits(_ macs: [Mac]) -> String {
        guard let one = quiet.first else { return "Nothing you asked for is waiting for you" }
        if quiet.count == 1 { return "\(macs.title(of: one.mac)) \(one.heard == nil ? "doesn’t say what you asked for" : "was \(one.since)")" }
        let silent = quiet.count { $0.heard == nil }
        return "\(quiet.count) Macs " + (silent == 0 ? "haven’t been heard from lately" : silent == quiet.count ? "don’t say what you asked for" : "haven’t said lately what you asked for")
    }
}

private extension Wanted.Agent {
    var since: String { heard.map { "last heard from \($0.ago)" } ?? "not heard from yet" }

    /// A lazy row can keep an earlier minute. Only repeat a fixed time when two reports would read the same.
    func report(in agents: [Self], macs: [Mac]) -> (time: String, repeatTime: Bool)? {
        guard quiet, let heard else { return nil }
        let sameName = agents.contains {
            $0.heard != nil && $0 != self && $0.name.typeset == name.typeset && macs.title(of: $0.mac) == macs.title(of: mac)
        }
        return (heard.formatted(date: .abbreviated, time: sameName ? .complete : .shortened), sameName)
    }
}

private extension Wanted.Holder {
    func said(_ macs: [Mac], includeAge: Bool = true) -> String {
        let who = agent.name.typeset, place = "on \(macs.title(of: agent.mac))"
        if agent.quiet { return "\(who) had it \(place)" + (includeAge ? ", \(agent.since)" : "") }
        if now { return "\(who) is on it, \(place)" }
        return next.map { "\(who) continues \($0.said), \(place)" } ?? "\(who) is listed, with no next time recorded, \(place)"
    }
}

private extension Wanted.Part {
    /// Who to show first: one at it now, else the next to be.
    var first: Wanted.Holder? { done ? nil : who.first(where: \.now) ?? who.min { $0.next ?? .distantFuture < $1.next ?? .distantFuture } }

    func how(_ macs: [Mac], working: Bool) -> String {
        if done { return finished.map { $0.seen ? "Finished \($0.at.said)" : "Finished \($0.at.said) or before" } ?? "Done" }
        return first?.said(macs) ?? (working ? "An agent may be on this part" : "No one is listed for this")
    }
}

private extension Wanted.Thing {
    /// Who to name for the whole of it, as for a part.
    var first: Wanted.Holder? {
        let some = parts.compactMap(\.first), live = some.filter { !$0.agent.quiet }, all = live.isEmpty ? some : live
        return all.first(where: \.now) ?? all.min { $0.next ?? .distantFuture < $1.next ?? .distantFuture }
    }

    /// Who has it, for its row: one name, and how many more.
    func whoHasIt(_ macs: [Mac], quiet: [Wanted.Agent]) -> String? {
        if group == .needsYou { return "\(waiting.first?.name.typeset ?? "Its agent") is waiting for you" }
        if session == .this, first?.now != true || first?.agent.quiet == true { return "An agent is working on it" }
        guard let first else { return session == nil ? nil : "An agent may be on this" }
        let agent = first.agent
        var line = first.said(macs, includeAge: agent.heard == nil)
        if let report = agent.report(in: quiet, macs: macs), report.repeatTime { line += " (last report: \(report.time))" }
        let others = Set(holders.map(\.agent.name)).count - 1
        return line + (others < 1 ? "" : others == 1 ? ", and one more agent listed" : ", and \(others) more agents listed")
    }

    var progress: String {
        parts.isEmpty ? "Not done yet" : done == parts.count ? "Every part is done, but it isn’t closed yet" : "\(done) of \(parts.count) parts done"
    }
}

private extension String {
    var typeset: String { replacing("'", with: "’") }
}

private extension Date {
    /// A time to come, with its day unless that is today.
    var deadline: String {
        let calendar = Calendar.current, time = formatted(date: .omitted, time: .shortened)
        return calendar.isDateInToday(self) ? time : calendar.isDateInTomorrow(self) ? "\(time) tomorrow" : "\(time) on \(formatted(.dateTime.weekday(.wide)))"
    }

    /// A time or a day as it goes in a sentence, before now or after: "at 3:00 PM", "tomorrow at 9:00 AM", "on Tuesday".
    var said: String {
        let calendar = Calendar.current, time = formatted(date: .omitted, time: .shortened)
        if calendar.isDateInToday(self) { return "at \(time)" }
        if calendar.isDateInYesterday(self) { return "yesterday" }
        if calendar.isDateInTomorrow(self) { return "tomorrow at \(time)" }
        return "on " + (abs(timeIntervalSinceNow) < 6 * 86400 ? formatted(.dateTime.weekday(.wide)) : formatted(.dateTime.month(.abbreviated).day()))
    }
}
