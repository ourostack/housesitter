import CoreGraphics
import Foundation
import Testing
@testable import HousesitterKit

@Suite struct AddressTests {
    @Test func readsAnAddress() {
        #expect(KVM("kvm-studio.example.ts.net")?.url.absoluteString == "https://kvm-studio.example.ts.net:8443")
        #expect(KVM(" https://KVM-Studio.example.ts.net:8443/ \n") == KVM("kvm-studio.example.ts.net"))
        #expect(KVM(link: URL(string: "housesitter://add?kvm=https%3A%2F%2Fkvm-studio.example.ts.net%3A8443")!) == KVM("kvm-studio.example.ts.net"))
    }

    @Test func refusesTheRest() {
        for bad in ["", "http://kvm-studio.example.ts.net", "ftp://x"] { #expect(KVM(bad) == nil, "\(bad)") }
        #expect(KVM(link: URL(string: "https://add?kvm=x.example")!) == nil)
    }

    @Test func asksWithAQuestion() {
        #expect(KVM("kvm.example.ts.net")!.request("/api/talk?notice").url?.absoluteString == "https://kvm.example.ts.net:8443/api/talk?notice")
    }

    /// The KVM takes control only from its own app, by this header (`from_app` in device/page.py).
    @Test func saysWhereItComesFrom() {
        let request = KVM("kvm.example.ts.net")!.request("/api/hands", socket: true)
        #expect(request.url?.absoluteString == "wss://kvm.example.ts.net:8443/api/hands")
        #expect(request.value(forHTTPHeaderField: "Origin") == "https://kvm.example.ts.net:8443")
    }
}

@Suite struct TailnetTests {
    @Test func learnsTheNetworkFromAPhonesOwnName() {
        #expect(Tailnet.network(of: "phone.quiet-otter.ts.net") == "quiet-otter.ts.net")
        for no in ["phone", "phone.local", "a.b.example.com", "quiet-otter.ts.net"] { #expect(Tailnet.network(of: no) == nil, "\(no)") }
        #expect(Tailnet.isTailscale(in_addr(s_addr: inet_addr("100.127.255.254"))) && !Tailnet.isTailscale(in_addr(s_addr: inet_addr("100.128.0.1"))))
    }

    @Test func readsTailscalesOwnAnswer() {
        let question = Tailnet.question([100, 64, 0, 7])
        #expect(String(decoding: question[12...], as: UTF8.self).hasPrefix("\u{1}7\u{1}0\u{2}64\u{3}100\u{7}in-addr\u{4}arpa"))
        let head: [UInt8] = [0x48, 0x53, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0], name = Array("\u{5}phone\u{b}quiet-otter\u{2}ts\u{3}net\0".utf8)
        let record: [UInt8] = [0xc0, 12, 0, 12, 0, 1, 0, 0, 2, 88, 0, UInt8(name.count)]
        let said = head + Array(question[12...]) + record + name
        #expect(Tailnet.answer(said, to: question.count) == "phone.quiet-otter.ts.net")
        for cut in 0..<said.count { #expect(Tailnet.answer(Array(said.prefix(cut)), to: question.count) == nil) }
        #expect(Tailnet.answer(head + Array(question[12...]) + [0xc0, UInt8(question.count)], to: question.count) == nil, "a name that points at itself")
    }
}

@MainActor @Suite struct FleetTests {
    @Test func identityFailureNeedsTheRightStatusAndMessage() {
        let message = "Can't check your identity with Tailscale. Try again in a moment."
        #expect(Fleet.identityFailure(KVMError(said: message, status: 503)))
        #expect(!Fleet.identityFailure(KVMError(said: message, status: 500)))
        #expect(!Fleet.identityFailure(KVMError(said: "Another failure", status: 503)))
        #expect(!Fleet.identityFailure(KVMError()))
        #expect(!Fleet.identityFailure(nil))
    }

    @Test func aKVMThatCannotCheckYouHidesNoOtherTrouble() {
        var macs = Self.macs(#"[{"name":"A","word":"Frozen","tone":"bad","kvm":"https://a.example"},{"name":"B","word":"Awake","tone":"good","kvm":"https://b.example"}]"#)
        macs[1].lost = true
        let unsure: Set = [URL(string: "https://b.example")!]
        #expect(Fleet.gable(macs, reachedAny: true, identityTrouble: unsure).words == "2 Macs need a look")
        #expect(Fleet.gable([macs[1]], reachedAny: true, identityTrouble: unsure).words == "B’s box can’t check who you are")
        #expect(Fleet.gable([macs[1]], reachedAny: true).words == "Can’t reach B")
        #expect(Fleet.gable(macs, reachedAny: false, identityTrouble: unsure).words == "Can’t check who you are")
    }

    static func macs(_ json: String) -> [Mac] { try! JSONDecoder().decode([Mac].self, from: Data(json.utf8)) }
    let studio = KVM("kvm-studio.example")!, garage = KVM("kvm-garage.example")!

    @Test func eachKVMSpeaksForItsOwnMac() throws {
        let heard = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good","here":true,"action":null},{"name":"Garage","word":"Up","tone":"good","page":"https://kvm-garage.example:8443/"}]"#)
        let own = Self.macs(#"[{"name":"Garage","word":"Frozen","tone":"bad","here":true,"action":["power_cycle","Restart"]}]"#)
        let merged = try #require(Fleet.merge([studio, garage], [studio: heard, garage: own]))
        #expect(merged.map(\.word) == ["Up", "Frozen"])
        #expect(merged[1].action == Mac.Action(op: "power_cycle", word: "Restart"))
        #expect(merged.allSatisfy { $0.mayControl && $0.reached })
    }

    @Test func aKVMThatIsDownKeepsWhatAnotherHeard() throws {
        let heard = Self.macs(#"[{"name":"Garage","word":"Up","tone":"good","here":true},{"name":"Studio","word":"Off","tone":"bad","page":"https://kvm-studio.example:8443/"}]"#)
        let merged = try #require(Fleet.merge([studio, garage], [garage: heard]))
        #expect(merged[1].word == "Off")
        #expect(!merged[1].reached)
        #expect(!merged[1].mayControl)
        #expect(Fleet.merge([studio], [:]) == nil)
    }

    /// Garage answers first and has never heard of Studio: whoever is controlling Studio must not lose it for that.
    @Test func aMacStaysWhileItsKVMIsStillBeingAsked() throws {
        var was = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good"},{"name":"Garage","word":"Up","tone":"good"},{"name":"iMac","word":"Up","tone":"good"}]"#)
        (was[0].kvm, was[1].kvm) = (studio.url, garage.url)
        let own = Self.macs(#"[{"name":"Garage","word":"Off","tone":"bad","here":true},{"name":"Studio","word":"Up","tone":"good"}]"#)
        let list = try #require(Fleet.merge([studio, garage], [garage: own]))
        let during = Fleet.keep(list, was, added: [garage], waiting: true)
        #expect(during.map(\.id) == was.map(\.id), "all of them, once each, where they were")
        #expect(during[1].word == "Off", "and what is new is shown at once")
        #expect(Fleet.keep(list, was, added: [garage], waiting: false).map(\.name) == ["Studio", "Garage"], "one no KVM lists any more goes")
        #expect(Fleet.keep(list, was, added: [studio], waiting: false).map(\.id).contains(studio.url.absoluteString), "one you added stays")
        var renamed = was[0]
        renamed.kvm = garage.url
        #expect(Fleet.keep([renamed], [was[0]], added: [studio], waiting: false).map(\.id) == [garage.url.absoluteString], "a KVM with a new name is one Mac, not two")
    }

    @Test func aKVMYouAddedIsShownThoughTheFirstHasNotHeardOfIt() throws {
        let one = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good","here":true}]"#), two = Self.macs(#"[{"name":"Garage","word":"Up","tone":"good","here":true}]"#)
        #expect(Fleet.merge([studio, garage], [studio: one, garage: two])?.map(\.kvm) == [studio.url, garage.url])
    }

    /// Garage was off when the Mac without a KVM checked in. Its trouble must not leave the house because Garage comes first.
    @Test func aMacWithoutAKVMStaysThoughTheFirstHasNotHeardOfIt() throws {
        let first = Self.macs(#"[{"name":"Garage","word":"Up","tone":"good","here":true}]"#)
        let other = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good","here":true},{"name":"Laptop","word":"Needs a look","tone":"warn","at":2000},{"name":"Garage","word":"Awake","tone":"good","at":2000}]"#)
        let list = try #require(Fleet.merge([garage, studio], [garage: first, studio: other]))
        #expect(list.map(\.name) == ["Garage", "Studio", "Laptop"], "each once")
        #expect(list.last?.needsYou == true && list.last?.hasHousesitter == false)

        let attic = KVM("kvm-attic.example")!
        let old = Self.macs(#"[{"name":"Attic","word":"Up","tone":"good","here":true},{"name":"Laptop","word":"Not answering","tone":"bad","at":1000}]"#)
        let latest = try #require(Fleet.merge([garage, attic, studio], [garage: first, attic: old, studio: other]))
        #expect(latest.filter { $0.name == "Laptop" }.map(\.word) == ["Needs a look"], "the latest check-in is the one told")
    }

    /// The chat is about "Mac mini" to the KVMs, and about Grace's to you.
    @Test func theChatCallsAMacWhatItsWindowDoes() {
        let house = Self.macs(#"[{"name":"Mac mini","agent":"Grace","word":"Up","tone":"good"},{"name":"Studio","agent":"Ada","word":"Up","tone":"good"}]"#)
        #expect(["Mac mini", "Studio", "Sold last year"].map(house.title) == ["Grace’s Mac mini", "Studio", "Sold last year"])
        let two = house + Self.macs(#"[{"name":"Mac mini","agent":"Evangeline","word":"Up","tone":"good"}]"#)
        #expect(two.title(of: "Mac mini") == "Mac mini", "it doesn't guess between two")
    }

    /// Else the house gets shorter when Garage answers, and Studio slides away from under your finger.
    @Test func theHouseIsTheSameWhicheverKVMComesFirst() throws {
        let one = Self.macs(#"[{"name":"Garage","word":"Up","tone":"good","here":true}]"#)
        let all = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good","here":true},{"name":"Garage","word":"Up","tone":"good","page":"https://kvm-garage.example:8443/"},{"name":"Attic","word":"Off","tone":"bad","page":"https://kvm-attic.example:8443/"},{"name":"kvm-new","word":"No Mac yet","tone":"warn"}]"#)
        let list = try #require(Fleet.merge([garage, studio], [garage: one, studio: all])), other = try #require(Fleet.merge([studio, garage], [garage: one, studio: all]))
        #expect(Set(list.map(\.id)) == Set(other.map(\.id)) && list.count == 4 && other.count == 4)
        let attic = try #require(list.first { $0.name == "Attic" })
        #expect(!attic.reached && attic.kvm != nil && attic.hasHousesitter, "one that doesn't answer keeps its window")

        // The new Housesitter has got its Mac, and Studio hasn't heard.
        let new = KVM("kvm-new.example")!, mac = Self.macs(#"[{"name":"Shed","word":"Up","tone":"good","here":true}]"#)
        #expect(Fleet.merge([garage, new, studio], [garage: one, new: mac, studio: all])?.contains(where: \.empty) == false, "it isn't also shown without one")
    }

    /// Studio has said this phone isn't its owner's. Missing one answer doesn't make that unknown again.
    @Test func whatAKVMSaidOfYouStaysThoughItMissesAnAnswer() throws {
        var mac = Self.macs(#"[{"name":"Studio","word":"Up","tone":"good","here":true}]"#)[0]
        mac.kvm = studio.url
        #expect(!mac.unheard)
        mac.reached = false
        #expect(!mac.unheard)
        let heard = Self.macs(#"[{"name":"Garage","word":"Up","tone":"good","here":true},{"name":"Studio","word":"Up","tone":"good","page":"https://kvm-studio.example:8443/"}]"#)
        #expect(try #require(Fleet.merge([garage, studio], [garage: heard])).map(\.unheard) == [false, true], "what Garage has heard of Studio says nothing about you")
    }

    /// Tailscale waking up is not a fault.
    @Test func aFirstOpenIsConnectingAndNotAFault() async throws {
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set(["http://127.0.0.1:9"], forKey: "kvms")
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"http://127.0.0.1:9"}]"#.utf8), forKey: "macs")
        let fleet = Fleet(store: store) { [] }
        #expect(fleet.macs.map(\.unheard) == [true], "from the first frame")
        await fleet.refresh()
        #expect(fleet.reachedAny == nil && fleet.unnamed && !fleet.tailscaleOff)
        #expect(fleet.macs.map(\.lost) == [false])
        #expect(fleet.macs.map(\.word) == ["Up"], "what was last seen stays")
    }

    @Test func readsHousesittersOwnWorkAndNeverLosesTheMacsOverIt() throws {
        let read = { (own: String) in try JSONDecoder().decode(Fleet.Answer.self, from: Data(#"{"macs":[{"name":"A","word":"Up","tone":"good"}],"own_work":\#(own)}"#.utf8)) }
        let desk = try read(#"{"now":{"text":"Tidying the attic","why":null,"since":1000},"past":[{"text":"Fixed the gate","why":"It squeaked.","at":1000}]}"#).desk
        #expect(desk?.now?.text == "Tidying the attic" && desk?.past.first?.why == "It squeaked." && desk?.held.isEmpty == true)
        let held = try read(#"{"now":null,"waiting":[{"text":"Hanging the door","why":null,"needs":"The hinges have to arrive.","since":1000}],"past":[]}"#).desk?.held
        #expect(held?.map(\.needs) == ["The hinges have to arrive."])
        #expect(try read("null").desk == nil)
        let odd = try read("[1]")
        #expect(odd.desk == nil && odd.macs.count == 1)
    }

    @Test func aPlugCountsOnlyWhenTheMacIsOnIt() {
        let plugs = Self.macs(#"[{"name":"A","word":"Up","tone":"good","plug":{"on":false,"mac":true}},{"name":"B","word":"Up","tone":"good","plug":{"on":false,"mac":null}},{"name":"C","word":"Up","tone":"good"}]"#).map(\.plug?.on)
        #expect(plugs == [false, nil, nil])
        // Off is news, but not while Housesitter has it off for a restart.
        let off = Self.macs(#"[{"name":"A","word":"Off","tone":"bad","plug":{"on":false,"mac":true}},{"name":"A","word":"Off","tone":"bad","plug":{"on":false,"mac":true},"doing":"power_cycle"}]"#).map(\.plugOff)
        #expect(off == [true, false])
        let trouble = Self.macs(#"[{"name":"A","word":"Up","tone":"good","plug":{"on":false,"mac":true}},{"name":"A","word":"Up","tone":"good","plug":{"on":true,"mac":true}},{"name":"A","word":"Frozen","tone":"bad"}]"#).map(\.inTrouble)
        #expect(trouble == [true, false, true], "a Mac that says it is well is in trouble while its plug is off")
    }

    @Test func readsWhatWasDoneAndByWhom() throws {
        let work = try JSONDecoder().decode(Work.self, from: Data(#"{"looked":1000,"every":60,"now":null,"past":[{"at":1000,"text":"Unlocked it","why":null,"by":"watchdog","ok":true},{"at":0,"text":"Used its screen","why":"Closing windows","by":"builder","ok":false}]}"#.utf8))
        #expect(work.past.map(\.by) == [.watchdog, .other("builder")])
        #expect(work.lookedAt == Date(timeIntervalSince1970: 1))
        #expect(Self.macs(#"[{"name":"A","word":"Up","tone":"good","work":{"now":{"text":"Restarting it","why":"You asked for it.","since":1,"by":"you"},"last":null}}]"#)[0].work?.now?.by == .you)
    }

    /// A tone a later KVM adds must not empty the list.
    @Test func readsWhatALaterKVMSays() {
        #expect(Self.macs(#"[{"name":"A","word":"New","tone":"sparkling","extra":{"a":1}}]"#)[0].tone == .quiet)
    }

    @Test func saysAllIsWellOnlyWhenNothingWaitsForYou() {
        let well = #"{"name":"A","word":"Up","tone":"good"}"#
        let bad = { (n: String, w: String) in "{\"name\":\"\(n)\",\"word\":\"\(w)\",\"tone\":\"bad\"}" }
        let say = { (json: String, asks: Int, held: Int) in Fleet.gable(Self.macs(json), reachedAny: true, asks: asks, held: held).words }
        #expect(say("[\(well)]", 0, 0) == "All is well")
        #expect(say("[\(well)]", 1, 1) == "Housesitter needs your OK")
        #expect(say("[\(well)]", 0, 1) == "Every Mac is well", "something on hold may wait for you")
        #expect(say("[\(well),\(bad("B", "Frozen"))]", 1, 1) == "B: frozen", "a Mac in trouble comes first")
        #expect(say("[\(bad("B", "Frozen")),\(well),\(bad("C", "Off"))]", 0, 0) == "2 Macs need a look")
        #expect(say(#"[{"name":"A","word":"Up","tone":"good","plug":{"on":false,"mac":true}}]"#, 0, 0) == "A: its plug is off")
        #expect(say(#"[{"name":"kvm-new","word":"No Mac yet","tone":"warn"}]"#, 0, 0) == "No Mac connected yet")
        #expect(say(#"[{"name":"A","word":"Awake","tone":"warn"}]"#, 0, 0) == "A: can’t see its screen", "its KVM went quiet")
        #expect(Fleet.gable(Self.macs("[\(well)]"), reachedAny: true, asks: nil).words == "Every Mac is well", "Housesitter has not said whether it waits for you")
        #expect(Fleet.gable(Self.macs("[\(well)]"), reachedAny: nil).words == "Connecting…")
        #expect(Fleet.gable(Self.macs("[\(well)]"), reachedAny: false).words == "Can’t reach your Macs")
        var gone = Self.macs("[\(well)]")
        gone[0].reached = false
        #expect(Fleet.gable(gone, reachedAny: true).words == "Connecting…", "what one said before is not how it is now")
        gone[0].lost = true
        #expect(Fleet.gable(gone, reachedAny: true) == Fleet.Gable(words: "Can’t reach A", lines: "Can’t reach\nA", short: "Can’t reach one Mac"), "a long name gets a line of its own before it goes")
    }

    @Test func anEmptyHousesitterDoesNotCountAsAMacNeedingALook() {
        let empty = Self.macs(#"[{"name":"kvm-new","word":"No Mac yet","tone":"warn"}]"#)[0]
        let trouble = Self.macs(#"[{"name":"A","word":"Frozen","tone":"bad"},{"name":"B","word":"Off","tone":"bad"},{"name":"C","word":"Needs a look","tone":"bad"}]"#)
        #expect(Fleet.gable(trouble + [empty], reachedAny: true).words == "3 Macs need a look")
        #expect(Fleet.gable([empty], reachedAny: true).words == "No Mac connected yet")
        #expect(empty.title == "A box without a Mac" && empty.state == "No Mac connected")
        #expect(!empty.needsYou && !empty.inTrouble)

        var unreachable = empty
        unreachable.lost = true
        #expect(Fleet.gable([unreachable], reachedAny: true).words == "Can’t reach the empty box")
        #expect(Fleet.gable([unreachable, trouble[0]], reachedAny: true).words == "A: frozen")
    }

    /// A Mac that says only what kind it is gets its agent's name, and no window says a name twice.
    @Test func callsAMacWhatAPersonWould() {
        let called = { (name: String, agent: String?) in
            let agent = agent.map { ",\"agent\":\"\($0)\"" } ?? ""
            let mac = Self.macs("[{\"name\":\"\(name)\",\"kind\":\"work\",\"word\":\"Up\",\"tone\":\"good\"\(agent)}]")[0]
            return [mac.title, mac.whose]
        }
        #expect(called("Mac mini", "Grace") == ["Grace’s Mac mini", nil])
        #expect(called("Ada's Mac mini", "Ada") == ["Ada’s Mac mini", nil])
        #expect(called("Studio", "Ada") == ["Studio", "Ada’s Mac"], "work or not is not said")
        #expect(called("Mac mini", nil) == ["Mac mini", nil])
    }

    /// Two Macs with one name are two cards, each under its own agent's name.
    @Test func tellsTwoMacsWithOneNameApart() {
        let twins = Self.macs(#"[{"name":"Mac mini","agent":"Grace","word":"Needs a look","tone":"warn"},{"name":"Mac mini","agent":"Ada","word":"Needs a look","tone":"warn"}]"#)
        #expect(Set(twins.map(\.id)).count == 2)
        #expect(twins.map(\.title) == ["Grace’s Mac mini", "Ada’s Mac mini"])
    }

    @Test func anExistingMacKeepsItsAddressAndOneCaptionAcrossLaunches() throws {
        let own = Self.macs(#"[{"name":"birch-mini","display_names":["Birch's Mac mini"],"agent":"Birch","here":true,"word":"Needs a look","tone":"warn"}]"#)
        let merged = try #require(Fleet.merge([studio], [studio: own]))
        let kept = try JSONDecoder().decode([Mac].self, from: JSONEncoder().encode(merged))
        for mac in [merged[0], kept[0]] {
            #expect(mac.title == "Birch’s Mac mini" && mac.whose == nil)
            #expect(mac.name == "birch-mini" && mac.id == studio.url.absoluteString)
            #expect(Fleet.gable([mac], reachedAny: true).words == "Birch’s Mac mini: needs a look")
        }
        #expect(own[0].id == "birch-mini, Birch")
    }

    @Test func matchingCaptionsDoNotHideWhichMacIsWhich() {
        let pair = Self.macs(#"[{"name":"a-mini","display_names":["The Workshop","Birch's Mac mini"],"agent":"Birch","word":"Up","tone":"good"},{"name":"b-mini","display_names":["The Workshop","Birchwood's Mac mini"],"agent":"Birchwood","word":"Up","tone":"good"}]"#)
        #expect(pair[0].title == "The Workshop" && pair[0].whose == nil)
        let both = Fleet.keep(pair, [], added: [], waiting: false)
        #expect(both.map(\.title) == ["Birch’s Mac mini", "Birchwood’s Mac mini"])
        #expect(both.map(\.id) == ["a-mini, Birch", "b-mini, Birchwood"])
    }

    /// Only a Mac on a KVM has a window, also when that KVM is silent, has no Mac yet, or was last seen before the app closed.
    @Test func knowsWhichMacsHaveAHousesitter() throws {
        let macs = Self.macs(#"[{"name":"A","word":"Up","tone":"good","here":true},{"name":"B","word":"Up","tone":"good","page":"https://b.example:8443/"},{"name":"C","word":"No news","tone":"bad","silent":null},{"name":"kvm-d","word":"No Mac yet","tone":"warn"},{"name":"Laptop","word":"Awake","tone":"good"}]"#)
        #expect(macs.map(\.hasHousesitter) == [true, true, true, true, false])
        let kept = try JSONDecoder().decode([Mac].self, from: JSONEncoder().encode(macs))
        #expect(kept.map(\.hasHousesitter) == [true, true, true, true, false])
    }

    @Test func keepsWhatItSawAndNothingItMayDo() throws {
        let mac = Self.macs(#"[{"name":"A","word":"Up","tone":"good","here":true,"action":["power_cycle","Restart"]}]"#)[0]
        let back = try JSONDecoder().decode(Mac.self, from: JSONEncoder().encode(mac))
        #expect(back.word == "Up")
        #expect(!back.mayControl)
        #expect(back.action == nil)
    }
}

@Suite struct KeysTests {
    @Test func typesAUSKeyboard() {
        let (strokes, missing) = Keys.strokes("aB1!\n~")
        #expect(strokes.map(\.code) == ["KeyA", "KeyB", "Digit1", "Digit1", "Enter", "Backquote"])
        #expect(strokes.map(\.shift) == [false, true, false, true, false, true])
        #expect(missing.isEmpty)
    }

    @Test func putsBackWhatAPhoneChangedAndNamesWhatItCannotType() {
        #expect(Keys.strokes("“it’s—”").strokes.map(\.code) == ["Quote", "KeyI", "KeyT", "Quote", "KeyS", "Minus", "Minus", "Quote"])
        #expect(Keys.strokes("é🙂a").missing == "é🙂")
    }
}

@Suite struct VideoTests {
    @Test func readsARealKeyFrame() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/screen.h264")
        let frame = try #require(VideoFrame(Data([1, 1]) + Data(contentsOf: file)))
        #expect(frame.isKey)
        let format = try #require(frame.format())
        let size = format.dimensions
        #expect(size.width > 600 && size.height > 300)
        #expect(frame.sample(format) != nil)
    }

    @Test func splitsUnitsAtBothStartCodes() throws {
        let frame = try #require(VideoFrame(Data([1, 0, 0, 0, 0, 1, 0x67, 9, 0, 0, 1, 0x68, 8, 7])))
        #expect(frame.units == [Data([0x67, 9]), Data([0x68, 8, 7])])
        #expect(!frame.isKey)
        #expect(VideoFrame(Data([0, 1, 0, 0, 1, 5, 5])) == nil, "sound, not a picture")
    }
}

@MainActor @Suite struct SitterTests {
    let studio = KVM("kvm-studio.example")!, garage = KVM("kvm-garage.example")!

    private func macs(_ studioReached: Bool, _ studioHas: Bool, garageHas: Bool = true) -> [Mac] {
        var macs = FleetTests.macs(#"[{"name":"Garage","word":"Up","tone":"good"},{"name":"Studio","word":"Up","tone":"good"}]"#)
        (macs[0].kvm, macs[1].kvm) = (garage.url, studio.url)
        if garageHas { macs[0].housesitter = "Housesitter" }
        if studioHas { macs[1].housesitter = "Housesitter" }
        macs[1].reached = studioReached
        return macs
    }

    @Test func isTheOneOnTheKVMYouAddedFirst() {
        #expect(Fleet.sitter([studio], macs(true, true), was: nil)?.mac == "Studio")
        #expect(Fleet.sitter([studio], macs(true, false), was: nil)?.mac == "Garage")
        #expect(Fleet.sitter([studio], macs(true, false, garageHas: false), was: nil) == nil)
    }

    /// Down is not gone: another KVM hears of the Mac, and not of its Housesitter.
    @Test func staysWhileItsKVMIsDown() {
        let was = Fleet.Sitter(kvm: studio.url, mac: "Studio")
        #expect(Fleet.sitter([studio], macs(false, false), was: was) == was)
        #expect(Fleet.sitter([studio], macs(true, false), was: was)?.mac == "Garage")
    }

    /// With another KVM answering, the phone's Tailscale is fine, so the chat must not blame it.
    @Test(arguments: [(true, true, "Studio" as String?), (false, true, nil), (true, false, nil)]) func isDownOnlyOnceItHasBeenTooLongAndAnotherKVMAnswers(studioLost: Bool, garageReached: Bool, down: String?) {
        var macs = macs(false, true)
        (macs[0].reached, macs[1].lost) = (garageReached, studioLost)
        #expect(Fleet.down(Fleet.Sitter(kvm: studio.url, mac: "Studio"), macs) == down)
    }
}

@Suite struct WordsTests {
    @Test func aNotificationHasNoMarkdown() {
        let answer = "# Done\nOn **Studio** I:\n\n1. Closed `Update`\n2. Left [the files](https://example.com)\n\n- one\n  - *under* it\n\n```\nls -la\n```\n\n---\n\n| Mac | Free |\n|---|---|\n| Studio | 412 GB |"
        #expect(plainWords(answer) == "Done\nOn Studio I:\n1. Closed Update\n2. Left the files\n• one\n• under it\nls -la\nMac, Free\nStudio, 412 GB")
    }

    @Test func anUnfinishedAnswerKeepsItsWords() {
        #expect(plainWords("2 * 3 * 4, snake_case_name and **half a") == "2 * 3 * 4, snake_case_name and half a")
        #expect(plainWords("Read [résumé](") == "Read résumé")
        #expect(plainWords("Read [résumé](https://example.invalid/a_b") == "Read résumé https://example.invalid/a_b")
        #expect(plainWords("**Déjà fini** and **café encore") == "Déjà fini and café encore")
    }

    @Test func plainWordsStayAsTheyAre() {
        for text in ["Studio froze at 9:16. It still has power.", "2 * 3 * 4, snake_case_name and **/*.log", "[1] [sic] (really!)", ""] {
            #expect(plainWords(text) == text)
        }
        #expect(plainWords(#"\*\*literal and \_open \[partial]( here"#) == "**literal and _open [partial]( here")
        #expect(plainWords("`**literal and _open`") == "**literal and _open")
        #expect(plainWords("```swift\n**literal and _open [partial]( here") == "**literal and _open [partial]( here")
    }
}

@Suite struct WantedTests {
    @Test func waitTimesSayWhichTransitionWasRecorded() {
        let now = Date(timeIntervalSince1970: 10), at = Date(timeIntervalSince1970: 1)
        let waiting = Wanted.Wait(state: "waiting", reason: "a person to confirm the date", since: at)
        #expect(waiting.explanation(now: now).contains("Waiting began") && waiting.explanation(now: now).contains("doesn’t name anyone"))
        let ready = Wanted.Wait(state: "ready", reason: "the review finished", since: at)
        #expect(ready.explanation(now: now).contains("Wait ended") && !ready.explanation(now: now).contains("Since"))
        #expect(ready.explanation(old: true, now: now).hasPrefix("Last reported:"))
        #expect(Wanted.Wait(state: "waiting", reason: "a review", since: nil).explanation(now: now).contains("When waiting began wasn’t recorded"))
        #expect(Wanted.Wait(state: "ready", reason: "done", since: nil).explanation(now: now).contains("When the wait ended wasn’t recorded"))
        #expect(Wanted.Wait(state: "waiting", reason: "a review", since: now + 1).explanation(now: now).contains("ahead of this phone’s clock"))
        for state in ["waiting", "ready", "unknown"] {
            for date in [now + 1, now + 86400] {
                let line = Wanted.Wait(state: state, reason: "a review", since: date).explanation(old: true, now: now)
                #expect(line.contains(date.formatted(date: .abbreviated, time: .shortened)) && line.contains("ahead of this phone’s clock"))
                #expect(line.contains(state == "waiting" ? "Waiting began" : state == "ready" ? "Wait ended" : "Wait state recorded"))
            }
        }
        #expect(Wanted.Wait(state: "unknown", reason: "reports disagree", since: nil).explanation(now: now).contains("When this state was recorded is unknown"))
        #expect(!waiting.explanation(now: now).contains("Ask about"), "the model cannot promise an available chat")
    }

    @Test func approvalDetailsNeverInventACommandOrGiveApproval() {
        let now = Date(timeIntervalSince1970: 10)
        let agent = Wanted.Agent(name: "Build agent", mac: "kitchen", heard: now, quiet: false)
        var leave = Wanted.Leave(id: "approval", tool: "shell", until: now + 1, agent: agent)
        let explanation = leave.explanation(on: "Kitchen iMac", now: now)
        #expect(explanation.contains("run commands on Kitchen iMac") && explanation.contains("exact action and the location"))
        #expect(explanation.contains("Build agent’s conversation") && explanation.contains("can’t approve it here"))
        #expect(leave.question(on: "Kitchen iMac").contains("not giving approval"))
        let other = Wanted.Leave(id: "approval-two", tool: leave.tool, until: leave.until, agent: agent)
        #expect(leave.question(on: "Kitchen iMac") != other.question(on: "Kitchen iMac"))
        #expect(leave.question(on: "Kitchen iMac").contains("“approval”") && leave.question(on: "Kitchen iMac").contains("expiring"))
        var wanted = Wanted()
        wanted.leave = [leave, other]
        #expect(wanted.needsYou == 0, "expired requests are history, not current decisions on the house")
        leave.until = now - 1
        #expect(leave.explanation(on: "Kitchen iMac", now: now).contains("expired"))
        leave.tool = nil
        #expect(leave.explanation(on: "Kitchen iMac", now: now).contains("hasn’t recorded what"))
        leave.tool = "custom_tool"
        #expect(leave.explanation(on: "Kitchen iMac", now: now).contains("“custom_tool”"))
    }

    private func report(_ mac: String, at: Double = 9_000_000, quiet: Bool = false, leave: String = "", _ asks: String) throws -> Wanted.Report {
        try JSONDecoder().decode(Wanted.Report.self, from: Data(#"{"agent": "Agent \#(mac)", "mac": "\#(mac)", "at": \#(at), "quiet": \#(quiet), "id": "\#(mac)", "asks": [\#(asks)], "leave": [\#(leave)]}"#.utf8))
    }

    private func ask(_ id: String, changed: Double = 1000, waits: Bool = false, working: String? = nil, _ parts: String...) -> String {
        #"{"id": "\#(id)", "words": "\#(id)", "asked": 1000, "changed": \#(changed), "waits": \#(waits), "working": \#(working.map { "\"\($0)\"" } ?? "null"), "parts": [\#(parts.joined(separator: ","))]}"#
    }

    private let open = #"{"text": "a", "done": false}"#, now = #"{"text": "a", "done": false, "who": {"now": true}}"#, later = #"{"text": "a", "done": false, "who": {"now": false, "next": 5000}}"#

    @Test func groupsEachThingByWhoHasIt() throws {
        let wanted = Wanted([try report("one", ask("waits", waits: true, now) + "," + ask("now", now) + "," + ask("later", later) + "," + ask("nobody", open))])
        for (group, id) in [(Wanted.Group.needsYou, "waits"), (.now, "now"), (.later, "later"), (.nobody, "nobody")] { #expect(wanted.things(group).map(\.id) == [id]) }
        #expect(wanted.needsYou == 1 && wanted.quiet.isEmpty)
    }

    /// A session has the whole of it, so no part gets a name, and it counts only while its Mac still reports.
    @Test func aSessionOnTheWholeOfAThingIsWorkOnItNow() throws {
        let all = [ask("open", working: "this", open), ask("later", working: "this", later), ask("waits", waits: true, working: "this", open), ask("shared", working: "several", open), ask("newer word", working: "x", open)].joined(separator: ",")
        let wanted = Wanted([try report("one", all)])
        #expect(Set(wanted.things(.now).map(\.id)) == ["open", "later"] && wanted.things(.needsYou).map(\.id) == ["waits"] && Set(wanted.things(.nobody).map(\.id)) == ["shared", "newer word"])
        #expect(wanted.things.first { $0.id == "shared" }?.session == .several && wanted.things.first { $0.id == "newer word" }?.session == nil)
        #expect(wanted.things.first { $0.id == "open" }?.parts[0].who.isEmpty == true)
        let quiet = try report("one", quiet: true, ask("open", working: "this", open)), other = try report("two", ask("open", open))
        #expect(Wanted([quiet]).things[0].group == .old && Wanted([quiet, other]).things[0].group == .nobody)
    }

    @Test func recordedWaitsNeverAssignAnyoneOrTickAPart() throws {
        let waiting = #"{"text":"a","done":false,"wait":{"state":"waiting","reason":"a review","since":1000}}"#
        let ready = #"{"text":"b","done":false,"who":{"now":false,"next":5000},"wait":{"state":"ready","reason":"the review finished","since":2000}}"#
        let unknown = #"{"text":"c","done":false,"wait":{"state":"future-state","reason":"not checked","since":null}}"#
        let done = #"{"text":"d","done":true,"wait":{"state":"waiting","reason":"obsolete","since":1000}}"#
        let thing = try #require(Wanted([try report("one", ask("x", waiting, ready, unknown, done, open))]).things.first)
        #expect(thing.parts[0].who.isEmpty && thing.parts[0].wait?.summary == "Waiting: a review")
        #expect(thing.parts[0].wait?.since == Date(timeIntervalSince1970: 1))
        #expect(!thing.parts[1].done && thing.parts[1].wait?.summary == "Wait ended: the review finished")
        #expect(thing.parts[2].wait?.summary == "Wait state unknown: not checked" && thing.parts[2].wait?.since == nil)
        #expect(thing.parts[3].wait == nil && thing.parts[4].wait == nil)
        #expect(thing.group == .later && thing.waiting.isEmpty)
    }

    @Test func waitChangesUseTheNewestFreshWordNotAnOlderMacOrKVM() throws {
        let waiting = #"{"text":"a","done":false,"wait":{"state":"waiting","reason":"a review","since":1000}}"#
        let ready = #"{"text":"a","done":false,"wait":{"state":"ready","reason":"review finished","since":2000}}"#
        let fresh = try report("one", at: 4000, ask("x", changed: 3000, ready))
        for reports in [
            [fresh, try report("one", at: 1000, ask("x", changed: 3000, waiting))],
            [fresh, try report("two", at: 2000, ask("x", changed: 3000, waiting))],
            [fresh, try report("two", at: 9000, quiet: true, ask("x", changed: 9000, waiting))]
        ] {
            #expect(Wanted(reports).things[0].parts[0].wait?.state == "ready")
            #expect(Wanted(reports.reversed()).things[0].parts[0].wait?.state == "ready")
        }
        let legacy = try report("one", at: 5000, ask("x", changed: 4000, open))
        #expect(Wanted([legacy, fresh]).things[0].parts[0].wait == nil, "no old wait is borrowed into newer unknown data")
        #expect(try Wanted([report("one", quiet: true, ask("x", waiting))]).things[0].group == .old)
        for other in ["one", "z"] {
            let conflict = try report(other, at: 4000, ask("x", changed: 3000, waiting))
            for reports in [[fresh, conflict], [conflict, fresh]] {
                #expect(Wanted(reports).things[0].parts[0].wait?.summary == "Wait state unknown: reports disagree about this wait")
            }
        }
        let older = #"{"text":"a","done":false}"#, over = #"{"text":"a","done":false,"wait":null}"#
        for (mac, at) in [("one", 4001.0), ("one", 4000), ("two", 4001)] {
            #expect(Wanted([fresh, try report(mac, at: at, ask("x", changed: 3000, older))]).things[0].parts[0].wait?.state == "ready", "an older Mac or KVM can't say, which takes nothing back")
        }
        #expect(Wanted([fresh, try report("one", at: 4001, ask("x", changed: 3000, over))]).things[0].parts[0].wait == nil, "one that can say has said it is over")
        for at in [4000.0, 4001] {
            #expect(Wanted([fresh, try report("two", at: at, ask("x", changed: 3000, over))]).things[0].parts[0].wait?.state == "ready", "one Mac with none recorded takes nothing back from another")
        }
        let staleDuplicate = try report("one", at: 4000, quiet: true, ask("x", changed: 9000, waiting))
        for reports in [[staleDuplicate, fresh], [fresh, staleDuplicate]] {
            #expect(Wanted(reports).things[0].parts[0].wait?.state == "ready")
        }
    }

    /// Two Macs keep the same thing: the newest word on its parts, and whichever has one.
    @Test func putsTogetherWhatTwoMacsSay() throws {
        let done = #"{"text": "b", "done": true, "by": 8000}"#, seen = #"{"text": "b", "done": true, "at": 7000}"#
        let thing = try #require(Wanted([try report("one", ask("x", changed: 3000, open, done)), try report("two", ask("x", changed: 2000, now, seen))]).things.first)
        #expect(thing.group == .now && thing.done == 1 && thing.holders.map(\.agent.mac) == ["two"])
        #expect(thing.moved == .init(at: Date(timeIntervalSince1970: 7), seen: true))
    }

    /// Whoever has a part isn't always who waits.
    @Test func saysWhichAgentWaits() throws {
        let thing = try #require(Wanted([try report("one", ask("x", waits: true, open)), try report("two", ask("x", now))]).things.first)
        #expect(thing.group == .needsYou && thing.waiting.map(\.mac) == ["one"] && thing.holders.map(\.agent.mac) == ["two"])
    }

    /// What a Mac said before it went quiet is never shown as now, nor counted as needing you.
    @Test func keepsOldNewsApart() throws {
        let leave = #"{"id": "l", "tool": "shell", "until": 9000}"#
        let alone = Wanted([try report("one", quiet: true, leave: leave, ask("x", waits: true, now))])
        #expect(alone.things.map(\.group) == [.old] && alone.needsYou == 0 && alone.quiet.map(\.mac) == ["one"])
        let both = Wanted([try report("one", quiet: true, ask("x", changed: 9000, now)), try report("two", ask("x", changed: 2000, open))])
        #expect(both.things.map(\.group) == [.old], "a quiet Mac may still have it, so it isn't free either")
    }

    /// A Mac that never told what it was asked keeps anyone from saying that nothing waits, until one KVM has heard it.
    @Test func aMacThatNeverSaidIsNotSilentConsent() throws {
        let never = try JSONDecoder().decode(Wanted.Report.self, from: Data(#"{"agent": "A", "mac": "one", "at": null, "quiet": true, "id": "one", "asks": [], "leave": []}"#.utf8))
        #expect(Wanted([never]).quiet.map(\.heard) == [nil] && !Wanted([never]).told)
        #expect(try Wanted([never, report("one", ask("x", open))]).quiet.isEmpty)
    }

    /// Every KVM tells what every Mac said, one a little later than another.
    @Test func countsAMacOnceHoweverManyKVMsTellIt() throws {
        let leave = #"{"id": "l", "until": 9000}"#
        let wanted = Wanted([try report("one", at: 2000, leave: leave, ask("x", open)), try report("one", at: 1000, leave: leave, ask("x", now))])
        #expect(wanted.leave.count == 1 && wanted.things.map(\.group) == [.nobody])
        let older = try JSONDecoder().decode(Wanted.Report.self, from: Data(#"{"agent": "Agent one", "mac": "one", "at": 3000, "quiet": false, "asks": [], "leave": [\#(leave)]}"#.utf8))
        #expect(Wanted([older, try report("one", at: 2000, leave: leave, "")]).leave.count == 1 && Wanted([older]).leave.count == 1, "from a KVM that gives no id yet")
    }
}
