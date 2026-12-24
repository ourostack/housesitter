import HousesitterKit
import OuroHX
import SwiftUI

/// The conversation with Housesitter.
struct TalkView: View {
    @State private var talk: Talk
    @State private var answering = false
    /// What you answered while this was open, each with how many messages stood above it. The record doesn't keep the questions.
    @State private var answers: [Answer] = []
    private struct Answer { var ask: Talk.Ask, allow: Bool, after: Int }
    @Environment(Alerts.self) private var alerts
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    /// An alert or Control Center over the app is not leaving it.
    private var here: Bool { phase != .background }
    @Environment(\.ouroFoldSheetClose) private var close
    @Environment(\.colorScheme) private var scheme
    /// Written for you when you ask from a Mac's page, since Housesitter can't tell which one you were looking at.
    private let opening: String

    init(sitter: Fleet.Sitter, about: String? = nil) {
        opening = about.map { "About \($0): " } ?? ""
        // The address came from a KVM that answered.
        _talk = State(initialValue: Talk(kvm: KVM(sitter.kvm.absoluteString)!))
    }

    var body: some View {
        NavigationStack {
            OuroMessageList("Conversation with Housesitter", sent: talk.outgoing?.id) {
                if !talk.read, talk.trouble == nil {
                    note("Getting your conversation…")
                } else if talk.said.isEmpty, talk.outgoing == nil, talk.read {
                    note("Housesitter looks after your Macs. Ask how they are, or for help with one.")
                }
                answered(after: 0)
                ForEach(rows, id: \.offset) { row in
                    if let day = row.day { note(day) }
                    message(row.said, continued: row.continued)
                    answered(after: row.offset + 1)
                }
                if let sent = talk.outgoing { outgoing(sent) }
                ForEach(talk.asks.filter { ask in !answers.contains { $0.ask.id == ask.id } }) { ask in
                    question(ask, after: talk.said.count, open: true)
                }
                if talk.working, talk.asks.isEmpty {
                    // About ten seconds, most times, so it moves.
                    OuroMessage(role: .assistant, name: "Housesitter", imageURL: Self.face, streaming: true) {
                        Text(talk.said.last?.from == .me ? "Has your message and is working on it" : "Working on it").font(.subheadline).foregroundStyle(Paint(scheme).soft)
                    }
                }
                if alerts.allowed == nil, talk.asks.isEmpty, talk.outgoing != nil || !talk.said.isEmpty {
                    VStack(spacing: 6) {
                        note("Be told when Housesitter answers, or a Mac needs you.")
                        OuroButton("Notify me", variant: .outline, size: .sm) { Task { await alerts.ask() } }
                    }
                    .frame(maxWidth: .infinity).padding(.top, 28)
                }
                if alerts.allowed == false, talk.asks.isEmpty {
                    VStack(spacing: 0) {
                        note("Notifications are off, so you’ll see answers only here.")
                        OuroButton("Open Settings", variant: .plain, size: .sm) { openURL(URL(string: UIApplication.openNotificationSettingsURLString)!) }
                    }
                    .frame(maxWidth: .infinity).padding(.top, 28)
                }
            }
            .padding(.horizontal)
            .background { Paint(scheme).wall.ignoresSafeArea() }
            .safeAreaInset(edge: .bottom) {
                VStack(alignment: .leading, spacing: 8) {
                    if let trouble = talk.trouble { Label(trouble, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(Paint(scheme).alarm) }
                    OuroComposer("Message Housesitter", text: $talk.draft, placeholder: "Message", sendDisabledReason: wait) { text in
                        Task { await talk.send(text) }
                    }
                }
                .padding(.horizontal, 24).padding(.vertical, 8)
                .frame(maxWidth: .infinity)
                .background { Paint(scheme).wall.ignoresSafeArea() }
            }
            .navigationTitle("Housesitter")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { close() } } }
        }
        .onAppear {
            alerts.talking = true
            if talk.draft.isEmpty { talk.draft = opening }
        }
        .onDisappear {
            alerts.talking = false
            if talk.draft == opening { talk.draft = "" }
        }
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
        case .unsure: "Checking whether your last message arrived"
        default: talk.canSend ? nil : talk.asks.isEmpty ? "Housesitter is still on your last message" : "Housesitter is waiting for your answer"
        }
    }

    private static let face = Bundle.main.url(forResource: "Housesitter", withExtension: "png")

    private struct Row { var offset: Int; var said: Talk.Said; var day: String?; var continued: Bool }

    /// The day or time stands above what came more than an hour after the last.
    private var rows: [Row] {
        var last: Date?
        return talk.said.enumerated().map { i, said in
            defer { last = said.date ?? last }
            let day = said.date.flatMap { date in last.map { date.timeIntervalSince($0) > 3600 } ?? true ? date.short : nil }
            return Row(offset: i, said: said, day: day, continued: day == nil && i > 0 && talk.said[i - 1].from == said.from && !answers.contains { $0.after == i })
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

    private func answered(after above: Int) -> some View {
        ForEach(answers.filter { $0.after == above }, id: \.ask.id) { answer in
            question(answer.ask, after: answer.after, open: false)
            OuroMessage(role: .user) { Text(answer.allow ? "Allow once" : "Don’t") }
        }
    }

    private func note(_ text: String) -> some View { OuroMessage(role: .system) { Text(text) } }

    @ViewBuilder private func message(_ said: Talk.Said, continued: Bool) -> some View {
        switch said.from {
        case .me: OuroMessage(role: .user, continued: continued) { Text(said.text) }
        case .agent: OuroMessage(role: .assistant, name: "Housesitter", imageURL: Self.face, continued: continued) { Text(said.text) }
        case .app: note(said.text)
        }
    }

    private func outgoing(_ sent: Talk.Outgoing) -> some View {
        OuroMessage(role: .user) { Text(sent.text) }
            .pending(sent.state == .sending, since: sent.triedAt)
            .unconfirmed(sent.state == .unsure)
            .failed(sent.state == .failed, onRetry: { Task { await talk.retry() } }, onEdit: { talk.edit() }, onDelete: { talk.drop() })
    }
}
