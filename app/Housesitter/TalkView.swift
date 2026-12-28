import HousesitterKit
import OuroHX
import SwiftUI

/// The conversation with Housesitter.
struct TalkView: View {
    @State private var talk: Talk
    @State private var answering = false
    @State private var opened: Talk.Opened?
    /// Whether the end of the conversation is in view. If not, someone is reading back in it.
    @State private var atEnd = true
    /// Where VoiceOver goes when earlier messages open: the button it was on has moved or gone.
    @AccessibilityFocusState private var reading: Row.ID?
    /// What you answered while this was open, each with how many messages stood above it. The record doesn't keep the questions.
    @State private var answers: [Answer] = []
    private struct Answer { var ask: Talk.Ask, allow: Bool, after: Int }
    @Environment(Alerts.self) private var alerts
    @Environment(Fleet.self) private var fleet
    @Environment(\.scenePhase) private var phase
    /// An alert or Control Center over the app is not leaving it.
    private var here: Bool { phase != .background }
    @Environment(\.ouroFoldSheetClose) private var close
    @Environment(\.colorScheme) private var scheme

    private let sitter: Fleet.Sitter
    /// Goes to a Mac's window, away from the conversation.
    private let show: (Mac.ID) -> Void

    init(sitter: Fleet.Sitter, about: String? = nil, show: @escaping (Mac.ID) -> Void = { _ in }) {
        (self.sitter, self.show) = (sitter, show)
        // The address came from a KVM that answered.
        _talk = State(initialValue: Talk(kvm: KVM(sitter.kvm.absoluteString)!, about: about))
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { page in
                OuroMessageList("Conversation with Housesitter", sent: talk.outgoing?.id) {
                    if !talk.read, talk.said.isEmpty, talk.trouble == nil, talk.outgoing == nil {
                        note(talk.late ? "Housesitter is slow to answer right now. Still trying…" : "Getting your conversation…")
                    } else if talk.said.isEmpty, talk.outgoing == nil, talk.read {
                        note("Housesitter looks after your Macs. Ask how they are, or for help with one.")
                    }
                    if start > 0 {
                        OuroButton("Show earlier messages", variant: .outline) {
                            // As many again, so the start of a long conversation is a few taps away.
                            let start = start
                            guard start > 0 else { return }
                            opened = .init(talk.said, from: max(0, 2 * start - talk.said.count))
                            guard let row = rows.first(where: { $0.offset == start - 1 }) else { return }
                            Task { // after the list has laid them out
                                page.scrollTo(row.said.key, anchor: .bottom)
                                try? await Task.sleep(for: .seconds(0.1))
                                reading = row.id
                            }
                        }
                    } else {
                        answered(after: 0)
                    }
                    ForEach(rows) { row in
                        if let day = row.day { note(day) }
                        message(row.said, continued: row.continued)
                            .accessibilityFocused($reading, equals: row.id)
                            .id(row.said.key) // the message without the day above it
                        answered(after: row.offset + 1)
                    }
                    if let sent = talk.outgoing { outgoing(sent) }
                    if let sent = talk.outgoing, sent.state == .which { which(sent) }
                    if talk.late, !talk.said.isEmpty || talk.outgoing != nil, talk.trouble == nil { note("Housesitter is slow to answer right now. Still trying…") }
                    ForEach(talk.asks.filter { ask in !answers.contains { $0.ask.id == ask.id } }) { ask in
                        question(ask, after: talk.said.count, open: true)
                    }
                    if talk.working, talk.asks.isEmpty {
                        OuroMessage(role: .assistant, name: "Housesitter", imageURL: Self.face, streaming: true) {
                            Text(talk.slow ? "Still working on it. After a quiet spell that can take a few minutes. You can leave: \(alerts.allowed == true && alerts.trouble == nil ? "you’ll get a notification" : "the answer will be here")." : talk.last?.from == .me ? "Has your message and is working on it" : "Working on it").font(.subheadline).foregroundStyle(Paint(scheme).soft)
                        }
                    }
                    Color.clear.frame(height: 1).onScrollVisibilityChange(threshold: 0.5) { atEnd = $0 }
                }
                .onChange(of: talk.said, initial: true) { keep(); find(page) }
                .onChange(of: alerts.turn) { find(page) }
            }
            .background { Paint(scheme).wall.ignoresSafeArea() }
            .safeAreaInset(edge: .bottom) {
                VStack(alignment: .leading, spacing: 8) {
                    if let trouble = talk.trouble { Label(trouble, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(Paint(scheme).alarm) }
                    OuroComposer("Message \(reader ?? "Housesitter")", text: $talk.draft, placeholder: reader.map { "Message \($0)" } ?? "Message", sendDisabledReason: wait) { text in
                        Task {
                            await talk.send(text)
                            // Now you are waiting for something, so iOS can ask whether it may tell you.
                            if alerts.allowed == nil, talk.outgoing?.state != .failed { await alerts.ask() }
                        }
                    } actions: { EmptyView() } attachments: {
                        if let about = talk.about.map({ fleet.macs.title(of: $0) }) {
                            HStack(spacing: 0) {
                                OuroBadge(about, systemImage: "desktopcomputer").accessibilityLabel("About \(about)")
                                Button { talk.about = nil } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Paint(scheme).soft).frame(width: 44, height: 44).contentShape(Rectangle()) }
                                    .accessibilityLabel("Don’t ask about \(about)")
                            }
                            .padding(.bottom, -8)
                        }
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .frame(maxWidth: .infinity)
                .background { Paint(scheme).wall.ignoresSafeArea() }
            }
            .navigationTitle("Housesitter")
            .navigationBarTitleDisplayMode(.inline)
            // The words end at the bar: iOS's own blur leaves a bubble smeared behind the title.
            .toolbarBackground(Paint(scheme).wall, for: .navigationBar)
            .toolbarBackgroundVisibility(.visible, for: .navigationBar)
            // Or iOS 26 picks the title's colour by the message behind the bar: white, over a green one.
            .toolbarColorScheme(scheme, for: .navigationBar)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } } }
        }
        .onAppear {
            alerts.talking = true
        }
        .onDisappear {
            alerts.talking = false
        }
        .onChange(of: fleet.sitterDown, initial: true) { talk.down = $1 }
        .task(id: here) { if here { await talk.follow() } }
    }

    private func answer(_ ask: Talk.Ask, allow: Bool) {
        answering = true
        let above = talk.said.count
        Task {
            await talk.answer(ask, allow: allow)
            if talk.trouble == nil { answers.append(Answer(ask: ask, allow: allow, after: above)) }
            answering = false
        }
    }

    /// Why a new message can't go yet.
    private var wait: String? {
        switch talk.outgoing?.state {
        case .failed: "Retry, edit or delete the one that didn’t go"
        case .which: "Choose which Mac your last message is for"
        case .unsure: "Checking whether your last message arrived"
        case .sending: "Sending your last message"
        case nil: talk.canSend ? nil : "Housesitter is waiting for your answer"
        }
    }

    static let face = Bundle.main.url(forResource: "Housesitter", withExtension: "png")

    private struct Row: Identifiable {
        /// The nth with the same words in one turn, for an agent that says a thing twice.
        struct ID: Hashable { var key: Talk.Said.Key, nth: Int }
        var id: ID, offset: Int, said: Talk.Said, day: String?, continued: Bool
    }

    private var start: Int { Talk.Opened.start(talk.said, opened, reading: !atEnd) }

    /// What is open stays open: an answer must not take away the words someone is reading.
    private func keep() { opened = .init(talk.said, from: start) }

    /// The day or time stands above what came more than an hour after the last.
    private var rows: [Row] {
        let start = start
        var last: Date?, times: [Talk.Said.Key: Int] = [:]
        return talk.said.indices.dropFirst(start).map { i in
            let said = talk.said[i]
            defer { last = said.date ?? last }
            let day = said.date.flatMap { date in last.map { date.timeIntervalSince($0) > 3600 } ?? true ? date.short : nil }
            times[said.key, default: 0] += 1
            return Row(id: .init(key: said.key, nth: times[said.key]!), offset: i, said: said, day: day, continued: day == nil && i > start && talk.said[i - 1].from == said.from && talk.said[i - 1].who == said.who && !answers.contains { $0.after == i })
        }
    }

    private func question(_ ask: Talk.Ask, after: Int, open: Bool) -> some View {
        OuroMessage(role: .assistant, name: "Housesitter", imageURL: Self.face, continued: after > 0 && after <= talk.said.count && talk.said[after - 1].from == .agent) {
            VStack(alignment: .leading, spacing: 14) {
                Text(ask.text.contains("?") ? ask.text : ask.text + "?")
                if open {
                    HStack(spacing: 10) {
                        OuroButton("Allow once") { answer(ask, allow: true) }
                        OuroButton("Don’t", variant: .outline) { answer(ask, allow: false) }
                    }
                    .disabled(answering)
                }
            }
        }
    }

    /// Who gets a message about another Mac: its own agent, and not Housesitter.
    private var reader: String? {
        guard let about = talk.about else { return nil }
        let macs = fleet.macs.filter { $0.name == about }
        return macs.count == 1 && macs[0].kvm != sitter.kvm ? macs[0].agent : nil
    }

    private func which(_ sent: Talk.Outgoing) -> some View {
        OuroMessage(role: .assistant, name: "Housesitter", imageURL: Self.face) {
            VStack(alignment: .leading, spacing: 14) {
                Text("More than one of your Macs is called “\(sent.about ?? "")”. Which one do you mean?")
                ForEach(sent.which ?? [], id: \.to) { mac in OuroButton(mac.name) { Task { await talk.choose(mac) } } }
                OuroButton("Don’t send it", variant: .outline) { talk.edit() }
            }
        }
    }

    private func answered(after above: Int) -> some View {
        ForEach(answers.filter { $0.after == above }, id: \.ask.id) { answer in
            question(answer.ask, after: answer.after, open: false)
            OuroMessage(role: .user) { Text(answer.allow ? "Allow once" : "Don’t") }
        }
    }

    /// Which Mac a message was about, under it and apart from its words.
    @ViewBuilder private func about(_ mac: String?, _ passed: String? = nil) -> some View {
        if let mac = mac.map({ fleet.macs.title(of: $0) }) {
            VStack(alignment: .trailing, spacing: 6) {
                OuroBadge(mac, systemImage: "desktopcomputer").accessibilityLabel("About \(mac)")
                if let passed { Text(passed).multilineTextAlignment(.trailing).font(.footnote).foregroundStyle(Paint(scheme).soft) }
            }
        }
    }

    /// Shows the answer a tapped notification was about from its first line, once it is here.
    private func find(_ page: ScrollViewProxy) {
        guard let turn = alerts.turn, let row = talk.said.lastIndex(where: { $0.id == turn && $0.from == .agent }) else { return }
        if row < start { opened = .init(talk.said, from: row) }
        alerts.turn = nil
        guard let id = rows.first(where: { $0.offset == row })?.id else { return }
        Task { page.scrollTo(id, anchor: .top) } // after the list has laid it out
    }

    private func note(_ text: String) -> some View { OuroMessage(role: .system) { Text(text) } }

    @ViewBuilder private func message(_ said: Talk.Said, continued: Bool) -> some View {
        switch said.from {
        case .me: OuroMessage(role: .user, continued: continued) { Text(said.text) } footer: {
            about(said.about, said.passed)
            if said.back == true, let id = said.id {
                HStack(spacing: 10) {
                    if said.quiet == true, let mac = fleet.macs.first(where: { $0.name == said.about && $0.hasHousesitter }) { OuroButton("Go to \(mac.title)", size: .sm) { show(mac.id) } }
                    OuroButton("Take back", variant: .outline, size: .sm) { Task { await talk.takeBack(id) } }
                }
            }
            if let state = said.state { Text(state == "waiting" ? "Not read yet" : "Read").font(.footnote).foregroundStyle(Paint(scheme).soft) }
        }
        case .agent: OuroMessage(role: .assistant, name: said.who ?? "Housesitter", imageURL: said.who == nil ? Self.face : nil, continued: continued) { OuroMarkdown(said.text) }
        case .app: note(said.text)
        }
    }

    private func outgoing(_ sent: Talk.Outgoing) -> some View {
        OuroMessage(role: .user) { Text(sent.text) } footer: { about(sent.about) }
            .pending(sent.state == .sending, since: sent.triedAt)
            .unconfirmed(sent.state == .unsure)
            .failed(sent.state == .failed, onRetry: { Task { await talk.retry() } }, onEdit: { talk.edit() }, onDelete: { talk.drop() })
    }
}
