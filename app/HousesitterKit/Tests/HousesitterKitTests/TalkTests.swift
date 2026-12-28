@testable import HousesitterKit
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
}
