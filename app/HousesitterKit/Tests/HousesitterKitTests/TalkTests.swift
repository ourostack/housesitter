@testable import HousesitterKit
import Foundation
import Network
import Testing

/// How much of a long conversation is open.
@MainActor struct TalkTests {
    /// Questions and answers in turn, numbered from the oldest.
    private func said(_ messages: Range<Int>) -> [Talk.Said] {
        messages.map { .init(from: $0.isMultiple(of: 2) ? .me : .agent, text: "Message \($0)", id: "turn-\($0 / 2)") }
    }
    private func first(_ said: [Talk.Said], _ opened: Talk.Opened?, reading: Bool = false) -> String { said[Talk.Opened.start(said, opened, reading: reading)].text }

    @Test func aLongConversationOpensAtItsLastTwelve() {
        #expect(Talk.Opened.start(said(0..<264), nil) == 252)
        #expect(Talk.Opened.start(said(0..<12), nil) == 0)
        #expect(Talk.Opened.start([], nil) == 0)
    }

    @Test func whatIsOpenStaysOpenAsAnswersCome() {
        let opened = Talk.Opened(said(0..<264), from: 252)
        #expect(first(said(0..<266), opened) == "Message 252")
        #expect(first(said(2..<266), opened) == "Message 252") // the record dropped its oldest
    }

    @Test func earlierMessagesOpenedInThePhonesCopyStayOpenAndNoMore() {
        let copy = said(204..<264), record = said(0..<264)
        #expect(first(record, Talk.Opened(copy, from: 36)) == "Message 240")
        #expect(first(record, Talk.Opened(copy, from: 0)) == "Message 204")
    }

    @Test func aShortFirstReadDoesNotOpenEverythingAfterIt() {
        let opened = Talk.Opened(said(0..<4), from: 0)
        #expect(Talk.Opened.start(said(0..<264), opened) == 252)
    }

    @Test func aMessageThatIsGoneLeavesAsManyOpen() {
        #expect(Talk.Opened.start(said(100..<300), Talk.Opened(said(0..<40), from: 10)) == 170)
    }

    @Test(arguments: [1, 20, 200]) func whatYouAreReadingStaysOpenHoweverManyCome(_ count: Int) {
        let opened = Talk.Opened(said(0..<264), from: 240)
        #expect(first(said(0..<264 + count), opened, reading: true) == "Message 240")
        #expect(first(said(count..<264 + count), opened, reading: true) == "Message 240") // the record dropped its oldest
    }

    @Test func aMessageThatGoesOpensNothingAboveWhatYouAreReading() {
        #expect(first(said(0..<263), Talk.Opened(said(0..<264), from: 240), reading: true) == "Message 240")
    }

    @Test func theSameWordsLongAgoDoNotOpenEverythingSince() {
        var many = said(0..<264)
        for i in [10, 240] { many[i] = .init(from: .app, text: "Restarted", id: nil) }
        let opened = Talk.Opened(many, from: 240)
        #expect(Talk.Opened.start(many + said(264..<284), opened, reading: true) == 240)
    }

    @Test func aTurnKeepsItsQuestionAndWhatWaitsIsShown() {
        var many = said(0..<20)
        for i in 6..<20 { many[i].id = "turn-3"; many[i].from = i == 6 ? .me : .agent }
        #expect(Talk.Opened.start(many, nil) == 6)
        many = said(0..<40)
        many[20].state = "waiting"
        #expect(Talk.Opened.start(many, nil) == 20)
    }

    @Test(arguments: [16.0, 25, 45]) func aSingleLateFirstReadIsStillConnecting(_ seconds: Double) async throws {
        let server = try ChatKVM(), kvm = try #require(KVM(await server.start()))
        defer { server.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let talk = Talk(kvm: kvm, store: store)
        talk.now = { time }

        async let first: Void = talk.refresh()
        await server.next()
        time += seconds
        server.reply(status: 502)
        await first
        #expect(!talk.read && talk.trouble == nil, "one late first read still shows the existing connecting note")

        async let second: Void = talk.refresh()
        await server.next()
        server.reply(status: 502)
        await second
        #expect(talk.trouble != nil, "another failed read confirms the silence without another patience interval")
    }

    @Test func sleepingThroughAReadStartsTheAllowanceAgain() async throws {
        let server = try ChatKVM(), kvm = try #require(KVM(await server.start()))
        defer { server.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let talk = Talk(kvm: kvm, store: store)
        talk.now = { time }
        for seconds in [16.0, 46, 15, 0] {
            async let reading: Void = talk.refresh()
            await server.next()
            time += seconds
            server.reply(status: 502)
            await reading
            #expect((talk.trouble != nil) == (seconds == 0), "a read over 45 seconds forgets both the silence and the earlier failed try")
        }
    }

    @Test func aSuccessfulReadKeepsTheExistingSilenceDeadline() async throws {
        let server = try ChatKVM(), kvm = try #require(KVM(await server.start()))
        defer { server.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let talk = Talk(kvm: kvm, store: store)
        talk.now = { time }
        async let first: Void = talk.refresh()
        await server.next()
        time += 16
        server.reply()
        await first
        #expect(talk.read && talk.trouble == nil)

        async let lost: Void = talk.refresh()
        await server.next()
        time += 15
        server.reply(status: 502)
        await lost
        #expect(talk.trouble != nil, "a chat that already answered still reports a new 15-second silence")

        async let back: Void = talk.refresh()
        await server.next()
        server.reply()
        await back
        #expect(talk.trouble == nil)
    }

    @Test func aKVMAlreadyLostByTheMacListStillSaysSo() async throws {
        let server = try ChatKVM(), kvm = try #require(KVM(await server.start()))
        defer { server.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let talk = Talk(kvm: kvm, store: store)
        talk.lost = [kvm.url]
        async let reading: Void = talk.refresh()
        await server.next()
        server.reply(status: 502)
        await reading
        #expect(talk.trouble != nil, "the Mac list has independent evidence; opening the chat does not erase it")
    }

    @Test func anAnsweredChatKeepsTheDeadlineWithAnUnansweredKVM() async throws {
        let first = try ChatKVM(), other = try ChatKVM()
        let home = try #require(KVM(await first.start())), away = try #require(KVM(await other.start()))
        defer { first.stop(); other.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let talk = Talk(kvm: home, store: store)
        talk.now = { time }
        talk.others = [away]
        let following = Task { await talk.follow() }
        defer { following.cancel() }
        await first.next()
        await other.next()
        first.reply()
        time += 1.5
        await first.next()
        #expect(talk.read)
        time += 15
        first.reply(status: 502)
        other.reply(status: 502)
        await first.next()
        #expect(talk.trouble != nil, "a loaded chat keeps the all-KVM silence deadline even while another KVM has never answered")
        following.cancel()
        await following.value
    }

    @Test(arguments: [403, 503]) func aLateExplicitRefusalIsStillShown(_ status: Int) async throws {
        let server = try ChatKVM(), kvm = try #require(KVM(await server.start()))
        defer { server.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let talk = Talk(kvm: kvm, store: store)
        talk.now = { time }
        async let reading: Void = talk.refresh()
        await server.next()
        time += 16
        server.reply(status: status, body: #"{"error":"The KVM refused this read."}"#)
        await reading
        #expect(talk.trouble == "The KVM refused this read.", "a definite explanation remains visible after the first late read")
    }

    @Test(arguments: [14.99, 15.0]) func aMessageStillMovesAtTheOriginalDeadline(_ seconds: Double) async throws {
        let first = try ChatKVM(), other = try ChatKVM()
        let home = try #require(KVM(await first.start())), away = try #require(KVM(await other.start()))
        defer { first.stop(); other.stop() }
        let suite = UUID().uuidString, store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        var time = Date.now
        let message = Talk.Outgoing(text: "How is Studio?", id: "synthetic-message", triedAt: time,
                                    state: .unsure, kvm: home.url, posted: true)
        store.set(try JSONEncoder().encode(message), forKey: "outgoing \(home.url)")
        store.set([home.url.absoluteString], forKey: "movable")
        let talk = Talk(kvm: home, store: store)
        talk.now = { time }
        talk.others = [away]

        async let reading: Void = talk.refresh()
        await first.next()
        await other.next()
        time += seconds
        first.respond { _ in (200, #"{"sent":false}"#) }
        other.respond { request in
            (200, request.hasPrefix("POST") ? "{}" : #"{"said":[{"from":"me","text":"How is Studio?","id":"synthetic-message"}],"working":false,"asks":[],"moves":true}"#)
        }
        first.reply(status: 502)
        other.reply()
        await reading
        #expect(talk.trouble == nil, "the other KVM answers")
        let sent = other.requests.filter { $0.hasPrefix("POST") && $0.contains("How is Studio?") }
        #expect(sent.count == (seconds < 15 ? 0 : 1), "one failed read must not add a second try to the transfer deadline")
        #expect((talk.outgoing == nil) == (seconds >= 15))
    }
}

/// A made-up KVM whose reply is released after the test advances the phone's clock.
private final class ChatKVM: @unchecked Sendable {
    private let queue = DispatchQueue(label: "chat-kvm")
    private let listener: NWListener
    private var line: NWConnection?
    private var waiting: CheckedContinuation<Void, Never>?
    private var received = false
    private var automatic: (@Sendable (String) -> (Int, String))?
    private var seen: [String] = []
    var requests: [String] { queue.sync { seen } }

    init() throws { listener = try NWListener(using: .tcp, on: .any) }

    func start() async -> String {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] connection in
                connection.start(queue: queue)
                receive(connection, Data())
            }
            listener.start(queue: queue)
        }
        return "http://127.0.0.1:\(listener.port!.rawValue)"
    }

    func next() async {
        await withCheckedContinuation { ready in
            queue.async { [self] in
                if received { received = false; ready.resume() } else { waiting = ready }
            }
        }
    }

    private func receive(_ connection: NWConnection, _ had: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, over, _ in
            let all = had + (data ?? Data()), request = String(decoding: all, as: UTF8.self)
            let parts = request.components(separatedBy: "\r\n\r\n")
            let length = parts[0].components(separatedBy: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
                .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
            guard parts.count > 1, parts.dropFirst().joined(separator: "\r\n\r\n").utf8.count >= length else {
                if !over { receive(connection, all) }
                return
            }
            seen.append(request)
            if let automatic {
                let (status, body) = automatic(request)
                send(connection, status, body)
            } else {
                line = connection
                if let waiting { self.waiting = nil; waiting.resume() } else { received = true }
            }
        }
    }

    func respond(_ answer: @escaping @Sendable (String) -> (Int, String)) { queue.sync { automatic = answer } }

    func reply(status: Int = 200, body: String = #"{"said":[],"working":false,"asks":[],"moves":true}"#) {
        queue.async { [self] in
            guard let line else { return }
            self.line = nil
            send(line, status, body)
        }
    }

    private func send(_ line: NWConnection, _ status: Int, _ body: String) {
        line.send(content: Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8),
                  isComplete: true, completion: .contentProcessed { _ in line.cancel() })
    }

    func stop() {
        queue.sync { line?.cancel(); line = nil; listener.cancel() }
    }
}
