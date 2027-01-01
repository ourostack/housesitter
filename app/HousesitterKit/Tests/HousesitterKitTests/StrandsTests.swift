import Foundation
import Testing
@testable import HousesitterKit

#if os(macOS)
/// One Housesitter on two KVMs, and either may lose power: the app's own chat against two real pages (`test/fixtures/strand.py`).
@MainActor @Suite struct StrandsTests {
    final class Strand {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString), name: String
        private(set) var kvm: KVM!
        private var process: Process?

        init(_ name: String) throws {
            self.name = name
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try plug()
        }

        func plug() throws {
            let process = Process(), out = Pipe()
            process.executableURL = URL(filePath: "/usr/bin/env")
            process.arguments = ["python3", URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/strand.py").standardizedFileURL.path, folder.path, name]
            process.standardOutput = out
            try process.run()
            self.process = process
            kvm = try #require(KVM(String(decoding: out.fileHandleForReading.availableData, as: UTF8.self)))
        }

        func unplug() {
            guard let process else { return }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            while process.isRunning { usleep(10_000) } // on Linux `waitUntilExit` can miss the end and hold up every test
            self.process = nil
        }

        func mark(_ name: String, _ text: String = "") throws { try Data(text.utf8).write(to: folder.appending(path: name)) }

        var runs: Bool { process?.isRunning == true }

        /// It stands still, with everything open, as one that is badly short of memory does.
        func stall(_ still: Bool) { if let process { kill(process.processIdentifier, still ? SIGSTOP : SIGCONT) } }

        /// What the agent itself was sent, each a turn it took.
        var heard: [String] {
            struct Event: Decodable { struct Told: Decodable { var text: String? }; var type: String, data: Told }
            let all = (try? JSONDecoder().decode([Event].self, from: Data(contentsOf: folder.appending(path: "journal.json")))) ?? []
            return all.filter { $0.type == "user_message" }.compactMap(\.data.text)
        }

        deinit {
            if let process, process.isRunning { kill(process.processIdentifier, SIGKILL) }
            try? FileManager.default.removeItem(at: folder)
        }
    }

    private func open(_ home: Strand, _ other: Strand, _ store: UserDefaults) -> (Talk, Task<Void, Never>) {
        let talk = Talk(kvm: home.kvm, store: store)
        talk.others = [other.kvm]
        return (talk, Task { await talk.follow() })
    }

    private func until(_ what: Comment, for seconds: Double = 60, _ done: @MainActor () -> Bool) async {
        let end = Date.now + seconds
        while !done(), Date.now < end { try? await Task.sleep(for: .milliseconds(100)) }
        #expect(done(), what)
    }

    private func turns(_ words: String, _ strands: Strand...) -> Int { strands.flatMap(\.heard).filter { $0.hasSuffix("\n\n" + words) }.count }
    private func answers(_ words: String, _ talk: Talk) -> Int { talk.said.filter { $0.from == .agent && $0.text.hasSuffix("answers: " + words) }.count }

    @Test func theOtherAnswersWhileTheFirstIsUnpluggedAndTheConversationIsWholeAfter() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up: the first answers") { answers("first", talk) == 1 }
        #expect(turns("first", a) == 1 && turns("first", b) == 0)

        a.unplug()
        await talk.send("second")
        await until("an answer in under a minute") { answers("second", talk) == 1 }
        #expect(talk.outgoing == nil && talk.trouble == nil)
        #expect(b.heard.last?.contains(#""text": "Studio answers: first""#) == true, "the other knows what was said on the first")
        #expect(b.heard.last?.contains("unanswered") == false)

        try a.plug()
        await until("it is back") { talk.said.map(\.text) == ["first", "Studio answers: first", "second", "Garage answers: second"] }
        try await Task.sleep(for: .seconds(12)) // long enough for the first to be read again, and to answer it too if it would
        #expect(turns("second", a, b) == 1 && answers("second", talk) == 1)

        await talk.send("third")
        await until("and answers again") { answers("third", talk) == 1 }
        #expect(turns("third", a) == 1 && turns("third", b) == 0)
        #expect(a.heard.last?.contains(#""text": "Garage answers: second""#) == true && a.heard.last?.contains(#""text": "Studio answers: first""#) == false, "it is told what it missed, and only that")
        #expect(talk.said.map(\.text) == ["first", "Studio answers: first", "second", "Garage answers: second", "third", "Studio answers: third"], "and nothing of that shows in the chat")
    }

    @Test func theFirstGoesOnWhileTheOtherIsUnplugged() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        b.unplug()
        await talk.send("first")
        await until("at once", for: 10) { answers("first", talk) == 1 }
        try b.plug()
        try await Task.sleep(for: .seconds(10))
        #expect(turns("first", a, b) == 1 && answers("first", talk) == 1)
    }

    /// The first took both messages. It was at work on one and held the other when its power went, before it could say so.
    @Test func whatTheFirstHeldWhenItsPowerWentIsAnsweredOnce() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        var (talk, following) = open(a, b, store)
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        await talk.send("hello, then Studio loses power")
        a.unplug()
        talk.lost = [a.kvm.url]
        await until("the other answers") { answers("hello, then Studio loses power", talk) == 1 }
        #expect(talk.said.contains { $0.from == .app && $0.text.contains("stopped answering before it finished this") }, "what the first was at work on says so")
        following.cancel()

        try a.plug() // it can't know the other answered, so it waits, whoever else reads there
        for _ in 0..<8 {
            _ = try await URLSession.shared.data(from: a.kvm.url.appending(path: "api/talk"))
            try await Task.sleep(for: .seconds(1))
        }
        #expect(turns("hello, then Studio loses power", a) == 0)
        (talk, following) = open(a, b, store) // the app was closed meanwhile
        defer { following.cancel() }
        await until("the first is read again") { talk.said.contains { $0.text == "It was stopped before it finished." } }
        try await Task.sleep(for: .seconds(10))
        #expect(turns("hello, then Studio loses power", a, b) == 1 && answers("hello, then Studio loses power", talk) == 1)
        #expect(talk.said.filter { $0.from == .me }.map(\.text) == ["slowly count the Macs", "hello, then Studio loses power"])
    }

    @Test func leaveGoesToTheOneThatAsked() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        a.unplug()
        await talk.send("may you restart it?")
        await until("it asks") { talk.asks.first?.kvm == b.kvm.url }
        try a.plug()
        await talk.answer(try #require(talk.asks.first), allow: true)
        await until("and goes on") { answers("may you restart it?", talk) == 1 }
        #expect(talk.trouble == nil && turns("may you restart it?", a) == 0)
    }

    /// The phone saw the second message waiting on the first, so it goes ahead there by itself, with the chat closed and the other off for good.
    @Test func whatThePhoneSawWaitingGoesAheadByItself() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        await talk.send("and the garage")
        await until("it has both") { talk.outgoing == nil && talk.said.last?.waiting == true }
        try await Task.sleep(for: .seconds(1))
        following.cancel()
        a.unplug()
        b.unplug()
        try await Task.sleep(for: .seconds(12)) // longer than a page can be away without holding what may have moved
        try a.plug()
        await until("it is answered", for: 20) { turns("and the garage", a) == 1 }
    }

    /// The phone that sent it was closed before it heard, so another phone can't know where it went.
    /// Short looks at the chat are enough, whichever KVM answers first.
    @Test(arguments: [false, true]) func whatAnotherPhoneSentWaitsAndSaysWhy(otherAnswersLast: Bool) async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), sender = try #require(UserDefaults(suiteName: UUID().uuidString)), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        var (talk, following) = open(a, b, sender)
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        let sending = Task { await talk.send("hello, then Studio loses power") }
        await until("its power went") { !a.runs }
        following.cancel()
        await sending.value
        b.unplug()
        try await Task.sleep(for: .seconds(12))
        try a.plug()

        (talk, following) = open(a, b, store)
        talk.lost = [b.kvm.url]
        await until("it says why it waits") { talk.said.contains { $0.text.contains("came from another phone") } }
        following.cancel()
        if otherAnswersLast { try b.mark("slow", "1") }
        try b.plug()
        for _ in 0..<4 { // short looks count together
            (talk, following) = open(a, b, store)
            talk.holding = 6
            try await Task.sleep(for: .seconds(4))
            following.cancel()
        }
        await until("it is answered", for: 20) { turns("hello, then Studio loses power", a) == 1 }
        #expect(turns("hello, then Studio loses power", b) == 0)
    }

    /// Another phone sent it to both, and both lost power before either was told to go ahead.
    @Test(arguments: [false, true]) func whatBothHoldIsAnsweredOnce(otherAnswersLast: Bool) async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let id = UUID().uuidString.lowercased()
        for strand in [a, b] {
            _ = try await strand.kvm.ask("/api/talk", ["text": "slowly count the Macs", "id": UUID().uuidString.lowercased(), "moves": true], as: Nothing.self)
            _ = try await strand.kvm.ask("/api/talk", ["text": "on both", "id": id, "moves": true], as: Nothing.self)
            strand.unplug()
        }
        try await Task.sleep(for: .seconds(12))
        if otherAnswersLast { try b.mark("slow", "1") }
        try a.plug()
        try b.plug()
        let (talk, following) = open(a, b, store)
        talk.holding = 0
        defer { following.cancel() }
        await until("it is answered", for: 30) { turns("on both", a, b) > 0 }
        try await Task.sleep(for: .seconds(12)) // long enough for both to be read again
        #expect(turns("on both", a, b) == 1 && answers("on both", talk) == 1)
    }

    /// It takes what the phone sends and says nothing, which is what a phone sees of a KVM without power.
    @Test func aMessageLeavesASilentOneWhileYouAreGone() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        a.stall(true)
        let sending = Task { await talk.send("second") }
        try await Task.sleep(for: .seconds(2))
        following.cancel()
        #expect(await talk.finish(), "within the time iOS gives")
        #expect(turns("second", b) == 1)
        await sending.value
        a.stall(false)
        try await Task.sleep(for: .seconds(8))
        #expect(turns("second", a) == 0)
    }

    @Test func aMessageGoesAgainWhenItsKVMWasAwayForAMoment() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        a.stall(true)
        let sending = Task { await talk.send("second") }
        try await Task.sleep(for: .seconds(13)) // its post has timed out, and the phone hasn't given up on it
        a.stall(false)
        await until("one answer") { answers("second", talk) == 1 }
        await until("it is settled") { talk.canSend }
        await sending.value
        #expect(turns("second", a, b) == 1)
    }

    @Test func aChatOpenedMeanwhileTakesOver() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (left, leaving) = open(a, b, store)
        await left.send("first")
        await until("both are up") { answers("first", left) == 1 }
        a.stall(true)
        let sending = Task { await left.send("second") }
        try await Task.sleep(for: .seconds(2))
        leaving.cancel()
        let finishing = Task { await left.finish() }
        try await Task.sleep(for: .seconds(14)) // it is asking for the message back
        let (talk, following) = open(a, b, store)
        a.stall(false)
        var failed = false
        await until("one answer") {
            failed = failed || talk.outgoing?.state == .failed
            return answers("second", talk) == 1
        }
        #expect(!failed)
        await until("it is settled") { talk.canSend }
        await talk.send("slowly count")
        #expect(await finishing.value)
        await sending.value
        await until("it has the next one") { turns("slowly count", a, b) == 1 }
        following.cancel()
        #expect(turns("second", a, b) == 1)
    }

    @Test func theOtherAnswersWhenOnlyThePageIsDown() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        try a.mark("broken")
        await talk.send("second")
        await until("the other answers") { answers("second", talk) == 1 }
        #expect(turns("second", a) == 0 && talk.canSend)
    }

    /// It gives the message back after the phone has stopped listening.
    @Test func aSlowGiveBackLosesNothing() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        try a.mark("slow", "20")
        try a.mark("heavy", "9")
        await talk.send("second")
        var shown = true
        await until("the other answers", for: 90) {
            shown = shown && (talk.outgoing?.text == "second" || talk.said.contains { $0.text == "second" })
            return answers("second", talk) == 1
        }
        #expect(shown, "it never left the chat")
        #expect(turns("second", a, b) == 1)
    }

    @Test func oneThatCannotTellWhoAsksHoldsUpNothing() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        try a.mark("unknown")
        await talk.send("second")
        await until("the other answers") { answers("second", talk) == 1 && talk.canSend }
        #expect(turns("second", a, b) == 1)
    }

    /// Nobody can say whether it began, so nobody else does it, and you hear that.
    @Test func whatTheAgentDiedOnGoesNowhereElseAndYouGoOn() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        let words = "restart it, then the agent dies"
        await talk.send(words)
        await until("you can go on") { talk.canSend }
        #expect(talk.said.contains { $0.text == words })
        await talk.send("third")
        await until("the other answers that") { answers("third", talk) == 1 }
        #expect(b.heard.last?.contains(#""unanswered": true"#) == true, "it isn't told that this was done")
        try FileManager.default.removeItem(at: a.folder.appending(path: "down"))
        await until("it never arrived, so you can send it again") { talk.outgoing?.text == words && talk.outgoing?.state == .failed }
        #expect(turns(words, a, b) == 0)
    }

    @Test func whatYouSayAsItOpensReachesTheOneAtWork() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        var (talk, following) = open(a, b, store)
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        following.cancel()
        try a.mark("slow", "5")
        (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("stop")
        await until("the first has it") { talk.said.contains { $0.text == "stop" && $0.waiting } }
        #expect(turns("stop", b) == 0)
    }

    @Test func aSlowOneStillAsksForLeave() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("may you restart it?")
        await until("it asks") { talk.asks.first?.kvm == a.kvm.url }
        try a.mark("slow", "20")
        for _ in 0..<44 {
            try await Task.sleep(for: .seconds(0.5))
            if talk.asks.isEmpty { break }
        }
        #expect(talk.asks.first?.kvm == a.kvm.url)
        a.stall(true)
        talk.lost = [a.kvm.url]
        await until("a silent one holds up nothing") { talk.canSend }
    }

    @Test func aStalledOneDoesNotStartLateOnWhatTheOtherAnswered() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await until("both answer") { talk.read }
        try await Task.sleep(for: .seconds(2))
        a.stall(true)
        await talk.send("hello")
        await until("the other answers") { answers("hello", talk) == 1 }
        a.stall(false)
        try await Task.sleep(for: .seconds(12))
        #expect(turns("hello", a, b) == 1 && answers("hello", talk) == 1)
    }

    @Test(arguments: [0, 20]) func youAreToldOfWhatTheAgentDiedOnAfterYouLeave(_ seconds: Int) async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        await talk.send("restart it, then the agent dies")
        try await Task.sleep(for: .seconds(seconds))
        following.cancel()
        #expect(talk.unfinished)
        #expect(await !talk.finish())
        #expect(turns("restart it, then the agent dies", b) == 0)
    }

    /// More has happened there than its page looks back on.
    @Test(arguments: [nil, true] as [Bool?]) func whatAKVMCannotAccountForIsSaid(seen: Bool?) async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        try a.mark("sure")
        let words = "restart it"
        var left = Talk.Outgoing(text: words, id: UUID().uuidString.lowercased(), triedAt: .now - 600, state: .unsure)
        left.seen = seen
        store.set(try JSONEncoder().encode([a.kvm.url.absoluteString: [left]]), forKey: "theirs")
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await until("you are told, and can send it again") { talk.outgoing?.text == words && talk.outgoing?.state == .failed && talk.outgoing?.mayBeDone == true }
        talk.drop()
        try await Task.sleep(for: .seconds(3))
        #expect(talk.canSend && !talk.unfinished && turns(words, a, b) == 0)
    }

    @Test func aFrozenAgentHoldsUpNothingItWasNeverTold() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        await talk.send("older")
        await until("it waits there") { talk.canSend && talk.said.contains { $0.text == "older" && $0.waiting } }
        a.unplug()
        try a.mark("frozen")
        try a.plug()
        await talk.send("newer")
        await until("the other answers") { answers("newer", talk) == 1 && talk.canSend }
        #expect(turns("newer", a, b) == 1 && turns("older", b) == 0)
    }

    @Test func whatIsMeantForAJobReachesItAfterAHiccup() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("slowly count the Macs")
        await until("it is at work") { talk.working }
        try a.mark("slow", "3")
        try a.mark("unknown")
        await talk.send("stop")
        try await Task.sleep(for: .seconds(1))
        try FileManager.default.removeItem(at: a.folder.appending(path: "unknown"))
        await until("it is with the job") { talk.canSend && talk.said.contains { $0.text == "stop" && $0.waiting } }
        #expect(turns("stop", b) == 0)
    }

    @Test func theOtherAnswersWhenOnlyTheAgentIsDown() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        try a.mark("down")
        await talk.send("second")
        await until("the other answers") { answers("second", talk) == 1 }
        #expect(turns("second", a) == 0)
    }

    @Test func oneThatCannotGiveAMessageBackKeepsIt() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        try a.mark("older")
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        await talk.send("slowly count, then Studio loses power")
        await until("you can go on") { talk.canSend }
        await talk.send("next")
        await until("the other answers that") { answers("next", talk) == 1 }
        #expect(talk.said.contains { $0.from == .app && $0.text.contains("stopped answering before it finished this") })
        try a.plug()
        await until("it is settled") { !talk.unfinished && talk.canSend && talk.said.contains { $0.text == "It was stopped before it finished." } }
        #expect(turns("slowly count, then Studio loses power", b) == 0)
    }

    /// Another KVM comes first now, and it still knows what was on its way and who has yet to give it back.
    @Test func whatWasOnItsWaySurvivesAChangeOfTheFirst() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        var (talk, following) = open(a, b, store)
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        a.unplug()
        b.unplug()
        await talk.send("second")
        following.cancel()
        try b.plug()
        (talk, following) = open(b, a, store)
        defer { following.cancel() }
        await until("the one that is up answers") { answers("second", talk) == 1 }
        try a.plug()
        try await Task.sleep(for: .seconds(12))
        #expect(turns("second", a, b) == 1 && talk.outgoing == nil)
    }

    @Test func aMessageGoesOnAfterYouLeave() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        await talk.send("first")
        await until("both are up") { answers("first", talk) == 1 }
        a.unplug()
        await talk.send("second")
        following.cancel()
        #expect(await talk.finish() && turns("second", b) == 1)
    }

    /// The list of Macs can be slow while the chat there is fine.
    @Test func oneWhoseChatAnswersIsNotLost() async throws {
        let a = try Strand("Studio"), b = try Strand("Garage"), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let (talk, following) = open(a, b, store)
        defer { following.cancel() }
        talk.lost = [a.kvm.url]
        await until("it is read") { talk.read }
        try await Task.sleep(for: .seconds(2))
        await talk.send("may you restart it?")
        await until("it asks") { talk.asks.first?.kvm == a.kvm.url }
        #expect(turns("may you restart it?", b) == 0)
    }

    @Test func aKVMWithoutTheTimeKeepsItsPlace() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let old = { (n: Int) in Talk.Said(from: .me, text: "\(n)", at: "1970-01-01T00:01:0\(n)Z", id: "\(n)") }
        let good = { (n: Int) in Talk.Said(from: .agent, text: "good \(n)", at: (now - 9000 + Double(n)).formatted(.iso8601), id: "good \(n)") }
        let first = Talk.dated([old(1)], was: [:], now: now)
        #expect(first.said.map(\.date) == [now])
        #expect(Talk.dated([old(1), old(2)], was: first.dates, now: now + 60).said.map(\.date) == [now, now + 60], "the first keeps its date")
        #expect(Talk.dated([old(1)] + (0..<70).map(good), was: [:], now: now).said.first?.date == now - 9000, "one from long before the phone looked")
    }

    @Test func whatIsLeftOutOfWhatItIsToldIsNamed() {
        let a = URL(string: "https://a.example:8443")!, b = URL(string: "https://b.example:8443")!
        let rows = (0..<100).map { Talk.Row(said: .init(from: .agent, text: "\($0) " + String(repeating: "é", count: $0 == 99 ? 5000 : 10), id: "\($0)"), kvm: a) }
        let first = Talk.before(b, rows)
        #expect(first.rows.count == 60 && first.more == 40 && first.rows.last?["text"]?.hasSuffix("(1003 more characters are left out)") == true)
        #expect(Talk.before(b, rows, told: Set(first.keys)).rows.isEmpty && Talk.before(a, rows).rows.isEmpty)
    }

    @Test func aMessageThatReachedTwoIsShownOnceWithItsAnswer() {
        let a = URL(string: "https://a.example:8443")!, b = URL(string: "https://b.example:8443")!
        let at = { (s: Int) in "2026-12-29T10:00:0\(s)Z" }
        let me = Talk.Said(from: .me, text: "hi", at: at(1), id: "x"), cut = Talk.Said(from: .app, text: "It was stopped before it finished.", id: "x")
        let old = Talk.Said(from: .me, text: "before", at: at(0), id: "w"), answer = Talk.Said(from: .agent, text: "hello", at: at(3), id: "x")
        let rows = { (first: [Talk.Said], second: [Talk.Said]) in Talk.merge([(a, first), (b, second)]).map(\.said.text) }
        #expect(rows([old, me, cut], [me, answer]) == ["before", "hi", "hello"])
        #expect(rows([old, me, .init(from: .agent, text: "later", at: at(9), id: "x")], [me, answer]) == ["before", "hi", "hello"])
        #expect(Talk.merge([(a, [me, cut])]).count == 2, "one KVM's record is left as it is")
        let more = Talk.Said(from: .me, text: "and this", at: at(2), id: "y", state: "read")
        #expect(rows([me, more, cut], [me, answer]).filter { $0 != "before" } == ["hi", "and this", cut.text, "hello"], "what the other never had is still without an answer")
    }

    @Test func onlyTheSameHousesitterIsAStrand() {
        let kvms = ["studio", "garage", "attic"].map { URL(string: "https://\($0).example.ts.net:8443")! }
        let mac = { (i: Int, agent: String?, reached: Bool) in
            var mac = FleetTests.macs(#"[{"name":"Mac \#(i)","word":"Up","tone":"good"}]"#)[0]
            (mac.kvm, mac.housesitter, mac.reached) = (kvms[i], agent, reached)
            return mac
        }
        let home = Fleet.Sitter(kvm: kvms[0], mac: "Mac 0", agent: "Housesitter")
        #expect(Fleet.strands(home, [mac(0, "Housesitter", true), mac(1, "Housesitter", true), mac(2, "Somebody", true)], was: []) == [kvms[0], kvms[1]])
        #expect(Fleet.strands(home, [mac(0, nil, false), mac(1, "Housesitter", true)], was: []) == [kvms[0], kvms[1]], "while the first is down too")
        #expect(Fleet.strands(home, [mac(0, "Housesitter", true), mac(1, nil, false)], was: [kvms[1]]) == [kvms[0], kvms[1]], "one that is down stays")
        #expect(Fleet.strands(home, [mac(0, "Housesitter", true), mac(1, nil, true)], was: [kvms[1]]) == [kvms[0]])
    }
}
#endif
