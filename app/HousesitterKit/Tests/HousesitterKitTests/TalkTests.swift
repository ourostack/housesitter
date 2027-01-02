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
}

/// A made-up KVM whose reply is released after the test advances the phone's clock.
private final class ChatKVM: @unchecked Sendable {
    private let queue = DispatchQueue(label: "chat-kvm")
    private let listener: NWListener
    private var line: NWConnection?
    private var waiting: CheckedContinuation<Void, Never>?
    private var received = false

    init() throws { listener = try NWListener(using: .tcp, on: .any) }

    func start() async -> String {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] connection in
                connection.start(queue: queue)
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] _, _, _, _ in
                    line = connection
                    if let waiting { self.waiting = nil; waiting.resume() } else { received = true }
                }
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

    func reply(status: Int = 200, body: String = #"{"said":[],"moves":true}"#) {
        queue.async { [self] in
            guard let line else { return }
            self.line = nil
            line.send(content: Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8),
                      isComplete: true, completion: .contentProcessed { _ in line.cancel() })
        }
    }

    func stop() {
        queue.sync { line?.cancel(); line = nil; listener.cancel() }
    }
}
