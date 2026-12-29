import Foundation
import Testing
@testable import HousesitterKit

/// What goes wrong between a phone and a Mac's screen or hands is said, never left as a black picture or a dead pad.
@MainActor @Suite struct TroubleTests {
    private let key = Data([1, 1]) + (try! Data(contentsOf: URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/screen.h264")))
    private let next = Data([1, 0, 0, 0, 0, 1, 0x41, 9, 9, 9])

    private func until(_ done: @MainActor () -> Bool) async { for _ in 0..<100 where !done() { try? await Task.sleep(for: .milliseconds(50)) } }

    @Test func refusedHandsAndScreenSaySo() async throws {
        let kvm = try #require(KVM(await OneAnswer("403 Forbidden", #"{"error":"no"}"#).start().absoluteString)), hands = Hands(kvm), screen = LiveScreen()
        screen.open(kvm)
        await until { hands.trouble != nil && screen.trouble != nil }
        #expect(hands.trouble?.contains("only from its owner’s phone") == true)
        #expect(screen.trouble?.contains("only to its owner’s phone") == true && screen.state == .lost)
        hands.close()
        screen.close()
    }

    @Test func handsThatLoseTheirLineSaySoUntilItIsBack() async throws {
        let hands = Hands(try #require(KVM(await OneAnswer("503 Unavailable", "{}").start().absoluteString)))
        await until { hands.trouble != nil }
        #expect(hands.trouble?.contains("aren’t reaching it") == true)
        hands.close()
        hands.hear(.opened)
        #expect(hands.trouble == nil)
    }

    /// The decoder takes each key frame and gives up a frame or two later, for ever.
    @Test(arguments: [1, 2, 5]) func aPictureThePhoneCannotDecodeIsNotCalledLive(after good: Int) {
        let screen = LiveScreen()
        var taken = 0
        screen.show = { _ in taken += 1; return taken % (good + 1) != 0 }
        for _ in 0..<5 { screen.hear(.bytes(key)); for _ in 0..<good { screen.hear(.bytes(next)) } }
        #expect(screen.state == .dark && screen.trouble?.contains("this phone can’t show it") == true)
        screen.show = { _ in true }
        screen.hear(.bytes(key))
        for _ in 0..<30 { screen.hear(.bytes(next)) }
        #expect(screen.state == .live && screen.trouble == nil)
    }

    @Test func framesKeepComingWhateverIsSaidOfThem() {
        let screen = LiveScreen()
        var offered = 0
        screen.show = { _ in offered += 1; return false }
        for _ in 0..<5 { screen.hear(.bytes(key)); for _ in 0..<9 { screen.hear(.bytes(next)) } }
        #expect(offered == 50 && screen.trouble != nil)
    }

    @Test func oneFrameMissedIsStillLive() {
        let screen = LiveScreen()
        screen.show = { _ in true }
        screen.hear(.bytes(key))
        screen.show = { _ in false }
        screen.hear(.bytes(next))
        screen.show = { _ in true }
        screen.hear(.bytes(key))
        #expect(screen.state == .live && screen.trouble == nil)
    }

    @Test func aDraftStaysWithTheMacItIsAbout() throws {
        let kvm = try #require(KVM("http://127.0.0.1:1")), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        Talk(kvm: kvm, about: "Studio", store: store).draft = "About Studio: leave it alone" // as builds up to 6 kept it
        #expect(Talk(kvm: kvm, about: "Den iMac", store: store).draft.isEmpty && Talk(kvm: kvm, store: store).draft.isEmpty)
        #expect(Talk(kvm: kvm, about: "Studio", store: store).draft == "leave it alone")
    }

    /// He opened it while the KVM was too busy to answer, and saw nothing.
    @Test func showsTheConversationItHadUntilTheKVMAnswers() async throws {
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let kvm = OneAnswer("200 OK", #"{"said":[{"from":"me","text":"Hi","about":"Studio","id":"a"}],"working":false,"asks":[]}"#), url = await kvm.start().absoluteString
        await Talk(kvm: try #require(KVM(url)), store: store).refresh()
        let again = Talk(kvm: try #require(KVM(url)), store: store)
        #expect(again.said.map(\.text) == ["Hi"] && again.said[0].about == "Studio" && !again.read && !again.late)
        #expect(Talk(kvm: try #require(KVM("http://127.0.0.1:1")), store: store).said.isEmpty, "each KVM's own")
    }

    @Test func theChatSaysWhichMacsKVMIsDown() async throws {
        let talk = Talk(kvm: try #require(KVM("http://127.0.0.1:1")), store: try #require(UserDefaults(suiteName: UUID().uuidString)))
        let ask = Talk.Ask(id: "a", text: "Restart it?")
        await talk.answer(ask, allow: true)
        #expect(talk.trouble?.contains("Check that Tailscale is on") == true)
        talk.down = "Studio"
        await talk.answer(ask, allow: true)
        #expect(talk.trouble?.contains("It runs beside Studio") == true && talk.trouble?.contains("Tailscale") == false)
    }

    @Test(arguments: [(5.0, "me", false), (61, "me", true), (61, "agent", false)]) func saysWhenAnAnswerTakesLong(ago: Double, from: String, slow: Bool) async throws {
        let at = Date.now.addingTimeInterval(-ago).formatted(.iso8601)
        let kvm = OneAnswer("200 OK", #"{"said":[{"from":"\#(from)","text":"Hi","at":"\#(at)","id":"a"}],"working":true,"asks":[]}"#)
        let talk = Talk(kvm: try #require(KVM(await kvm.start().absoluteString)), store: try #require(UserDefaults(suiteName: UUID().uuidString)))
        await talk.refresh()
        #expect(talk.working && talk.slow == slow)
    }

    @Test(arguments: [("", true), (#"{"id":"q","text":"Restart it?"}"#, false)]) func youCanSendWhileItWorksButNotOverItsQuestion(asks: String, open: Bool) async throws {
        let kvm = OneAnswer("200 OK", #"{"said":[{"from":"me","text":"Hi","id":"a"},{"from":"me","text":"Stop","id":"b","state":"waiting"}],"working":true,"asks":[\#(asks)]}"#)
        let talk = Talk(kvm: try #require(KVM(await kvm.start().absoluteString)), store: try #require(UserDefaults(suiteName: UUID().uuidString)))
        await talk.refresh()
        #expect(talk.working && talk.canSend == open)
        #expect(talk.said.last?.waiting == true && talk.last?.id == "a", "what it hasn't read isn't what it is on")
    }

    @Test func twoMacsWithOneNameAreAskedAboutAndNothingIsSentUntilThen() async throws {
        let kvm = OneAnswer("409 Conflict", #"{"error":"Which one?","which":[{"to":"own","name":"Where Ada lives"},{"to":"100.64.0.9","name":"Where Grace lives"}]}"#)
        let talk = Talk(kvm: try #require(KVM(await kvm.start().absoluteString)), about: "Mac mini", store: try #require(UserDefaults(suiteName: UUID().uuidString)))
        await talk.send("Tidy it up")
        #expect(talk.outgoing?.state == .which && talk.outgoing?.which?.map(\.name) == ["Where Ada lives", "Where Grace lives"] && !talk.canSend)
        talk.edit()
        #expect(talk.outgoing == nil && talk.draft == "Tidy it up" && talk.about == "Mac mini", "not sent, and nothing lost")
    }

    /// A message for the agent that has one thing, not sent, comes back for editing in a chat about another.
    @Test func anEditedMessageStillGoesToTheAgentItWasFor() async throws {
        let kvm = OneAnswer("409 Conflict", #"{"error":"Which one?","which":[{"to":"own","name":"Where Ada lives"},{"to":"100.64.0.9","name":"Where Grace lives"}]}"#)
        let address = try #require(KVM(await kvm.start().absoluteString)), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let shed = Talk.Piece(agent: "Ada’s agent", to: "100.64.0.9", words: "Paint the shed", part: "Order it"), boiler = Talk.Piece(agent: "Grace’s agent", to: "100.64.0.8", words: "Fix the boiler")
        let first = Talk(kvm: address, about: "Mac mini", piece: shed, store: store)
        await first.send("How far is it?")
        #expect(first.outgoing?.text == shed.opening + "How far is it?" && first.outgoing?.to == shed.to)
        let other = Talk(kvm: address, about: "Mac mini", piece: boiler, store: store)
        other.edit()
        #expect(other.piece == shed && other.draft == "How far is it?")
    }

    /// Words not sent stay with the thing they are about.
    @Test func whatYouHaventSentStaysWithItsPiece() throws {
        let kvm = try #require(KVM("kvm.example.ts.net")), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let shed = Talk.Piece(agent: "A", to: "1", words: "Paint the shed"), boiler = Talk.Piece(agent: "A", to: "1", words: "Fix the boiler")
        Talk(kvm: kvm, about: "Mac mini", piece: shed, store: store).draft = "Blue"
        #expect(Talk(kvm: kvm, about: "Mac mini", piece: boiler, store: store).draft.isEmpty)
        #expect(Talk(kvm: kvm, about: "Mac mini", piece: shed, store: store).draft == "Blue")
    }

    @Test func whatAnotherMacsAgentHasIsNotWhatHousesitterIsOn() async throws {
        let kvm = OneAnswer("200 OK", #"{"said":[{"from":"agent","text":"Hi","id":"a"},{"from":"me","text":"Look?","id":"b","about":"Studio","who":"Grace","passed":"Grace has it","back":false},{"from":"agent","text":"Done","id":"c","who":"Grace"}],"working":true,"asks":[]}"#)
        let talk = Talk(kvm: try #require(KVM(await kvm.start().absoluteString)), store: try #require(UserDefaults(suiteName: UUID().uuidString)))
        await talk.refresh()
        #expect(talk.last?.id == "a" && !talk.slow && talk.said.map(\.who) == [nil, "Grace", "Grace"])
    }
}
