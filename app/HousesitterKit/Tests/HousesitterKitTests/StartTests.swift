import Foundation
import Network
import Testing
@testable import HousesitterKit

/// A KVM that takes a moment to answer, and answers with how its Mac was when it was asked.
private final class SlowKVM: @unchecked Sendable {
    private let queue = DispatchQueue(label: "kvm"), listener = try! NWListener(using: .tcp, on: .any)
    private var doing = "null", asked = 0
    var looks: Int { queue.sync { asked } }

    func start() async -> String {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] line in line.start(queue: queue); read(line, Data()) }
            listener.start(queue: queue)
        }
        return "http://127.0.0.1:\(listener.port!.rawValue)"
    }

    private func read(_ line: NWConnection, _ had: Data) {
        line.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, over, _ in
            let all = had + (data ?? Data()), text = String(decoding: all, as: UTF8.self)
            guard text.contains("\r\n\r\n"), !text.hasPrefix("POST") || text.contains("\"op\"") else { if !over { read(line, all) }; return }
            if text.hasPrefix("POST") { doing = "\"power_cycle\""; return answer(line, #"{"doing":"power_cycle"}"#) }
            asked += 1
            let said = #"{"macs":[{"name":"Studio","word":"Frozen","tone":"bad","here":true,"action":["power_cycle","Restart"],"doing":\#(doing)}]}"#
            queue.asyncAfter(deadline: .now() + 0.6) { self.answer(line, said) }
        }
    }

    private func answer(_ line: NWConnection, _ body: String) {
        line.send(content: Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8), isComplete: true, completion: .contentProcessed { _ in line.cancel() })
    }
}

private final class Switch: @unchecked Sendable { var value = false }

private final class IdentityKVM: @unchecked Sendable {
    private let queue = DispatchQueue(label: "identity-kvm"), listener = try! NWListener(using: .tcp, on: .any)
    private var answer = 503
    func set(_ status: Int) { queue.sync { answer = status } }

    func start() async -> String {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] line in
                line.start(queue: queue)
                line.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] _, _, _, _ in
                    if answer == 0 { line.cancel(); return }
                    let body = answer == 503
                        ? #"{"error":"Can't check your identity with Tailscale. Try again in a moment."}"#
                        : #"{"macs":[{"name":"Studio","word":"Up","tone":"good","here":true}]}"#
                    line.send(content: Data("HTTP/1.1 \(answer) Response\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8), isComplete: true, completion: .contentProcessed { _ in line.cancel() })
                }
            }
            listener.start(queue: queue)
        }
        return "http://127.0.0.1:\(listener.port!.rawValue)"
    }
}

@MainActor @Suite struct StartTests {
    @Test func discoveryPrefersAHealthyKVMToAnIdentityFailure() async throws {
        let failing = try #require(KVM(await IdentityKVM().start()))
        let healthy = try #require(KVM(await SlowKVM().start()))
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let fleet = Fleet(store: store) { [failing, healthy] }
        await fleet.refresh()
        #expect(fleet.macs.map(\.name) == ["Studio"])
        #expect(fleet.macs.first?.reached == true)
    }

    @Test func identityFailureIsNotSilence() async throws {
        let server = IdentityKVM(), address = await server.start()
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set([address], forKey: "kvms")
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"\#(address)","page":"\#(address)"}]"#.utf8), forKey: "macs")
        let fleet = Fleet(store: store) { [] }
        await fleet.refresh()
        #expect(fleet.identityTrouble.isEmpty)
        try await Task.sleep(for: .seconds(16))
        await fleet.refresh()
        let mac = try #require(fleet.macs.first)
        #expect(fleet.identityTrouble(mac))
        #expect(fleet.gable.words == "Can’t check who you are")
        #expect(fleet.sitterTrouble?.contains("can’t check who you are") == true, "nor does Housesitter's own page say it can't be reached")
        server.set(0)
        await fleet.refresh()
        #expect(fleet.identityTrouble(mac), "one try it misses says nothing yet")
        try await Task.sleep(for: .seconds(21))
        await fleet.refresh()
        #expect(fleet.identityTrouble.isEmpty)
        #expect(fleet.gable.words == "Can’t reach home")
        server.set(200)
        await fleet.refresh()
        #expect(fleet.macs.first?.reached == true)
        #expect(fleet.identityTrouble.isEmpty)
        #expect(!fleet.gable.words.contains("check who you are"))
    }

    @Test func aNewPhoneWhoseOnlyKVMCannotCheckYouSaysSo() async throws {
        let failing = try #require(KVM(await IdentityKVM().start()))
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let fleet = Fleet(store: store) { [failing] }
        await fleet.refresh()
        #expect(fleet.macs.isEmpty && store.data(forKey: "macs") == nil)
        try await Task.sleep(for: .seconds(16))
        await fleet.refresh()
        #expect(fleet.identityTroubleEverywhere)
        #expect(fleet.gable.words == "Can’t check who you are")
    }

    /// The phone's own look finds no tailnet, yet the KVM it knows answers: only Tailscale could have carried that. Once it stops, Tailscale is off.
    @Test func aKVMThatCannotCheckYouProvesTailscaleIsOn() async throws {
        let server = IdentityKVM(), address = await server.start()
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set([address], forKey: "kvms")
        let fleet = Fleet(store: store) { nil }
        await fleet.refresh()
        try await Task.sleep(for: .seconds(16))
        await fleet.refresh()
        #expect(!fleet.tailscaleOff)
        #expect(fleet.gable.words == "Can’t check who you are")
        server.set(0)
        await fleet.refresh()
        #expect(fleet.tailscaleOff)
        #expect(fleet.gable.words == "Tailscale is off")
    }

    /// It misses the first try of a round and answers the second: it was heard, so it isn't silent.
    @Test func whatALaterLookHearsCounts() async throws {
        let server = IdentityKVM(), address = await server.start(), kvm = try #require(KVM(address))
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set([address], forKey: "kvms")
        let fleet = Fleet(store: store) { server.set(503); return [kvm] }
        await fleet.refresh()
        try await Task.sleep(for: .seconds(21))
        server.set(0)
        await fleet.refresh()
        #expect(fleet.gable.words == "Can’t check who you are")
    }

    /// Finding the network's name can take long while Tailscale wakes. A KVM asked only once meanwhile isn't silent yet.
    @Test func aFirstLookThatTakesLongIsStillConnecting() async throws {
        let store = try #require(UserDefaults(suiteName: UUID().uuidString)), looked = Switch()
        store.set(["http://127.0.0.1:9"], forKey: "kvms")
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"http://127.0.0.1:9"}]"#.utf8), forKey: "macs")
        let fleet = Fleet(store: store) {
            if !looked.value { looked.value = true; try? await Task.sleep(for: .seconds(Fleet.patience + 1)) }
            return []
        }
        await fleet.refresh()
        #expect(fleet.gable.words == "Connecting…" && fleet.macs.map(\.lost) == [false])
        await fleet.refresh()
        #expect(fleet.gable.words == "Can’t reach home" && fleet.macs.map(\.lost) == [true], "asked again, and still nothing")
    }

    /// A new phone: Tailscale is off, then on. Of the names a KVM may have, some are nobody's.
    @Test func findsYourMacsWithNothingTyped() async throws {
        let kvm = try #require(KVM(await SlowKVM().start())), nobody = try #require(KVM("http://127.0.0.1:9"))
        let store = try #require(UserDefaults(suiteName: UUID().uuidString)), on = Switch()
        let fleet = Fleet(store: store) { on.value ? [nobody, kvm] : nil }
        await fleet.refresh()
        #expect(fleet.tailscaleOff && fleet.macs.isEmpty)
        on.value = true
        await fleet.refresh()
        #expect(!fleet.tailscaleOff && fleet.macs.map(\.name) == ["Studio"])
        // From then on it knows the way, whatever the shared names do.
        let later = Fleet(store: store) { Issue.record("it looked again"); return [] }
        await later.refresh()
        #expect(later.macs.map(\.reached) == [true])
    }

    /// A phone from before the KVMs had one name: the address it kept is nobody's now.
    @Test func anOldAddressLeavesNoDeadRow() async throws {
        let kvm = try #require(KVM(await SlowKVM().start())), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set(["http://127.0.0.1:9"], forKey: "kvms")
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"http://127.0.0.1:9","page":"http://127.0.0.1:9"}]"#.utf8), forKey: "macs")
        let fleet = Fleet(store: store) { [kvm] }
        await fleet.refresh()
        #expect(fleet.macs.map(\.kvm) == [kvm.url] && fleet.macs.map(\.reached) == [true])
    }

    /// Studio's old address is asked once and never again. That must not keep the app at "Connecting…" when its new one stops answering.
    @Test func anOldAddressDoesNotHideThatHomeIsDown() async throws {
        let server = IdentityKVM(), kvm = try #require(KVM(await server.start())), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set(Data(#"[{"name":"Studio","word":"Up","tone":"good","kvm":"http://127.0.0.1:9","page":"http://127.0.0.1:9"}]"#.utf8), forKey: "macs")
        server.set(200)
        let fleet = Fleet(store: store) { [kvm] }
        await fleet.refresh()
        #expect(fleet.macs.map(\.kvm) == [kvm.url])
        server.set(0)
        await fleet.refresh()
        #expect(fleet.gable.words == "Connecting…")
        try await Task.sleep(for: .seconds(Fleet.patience + 1))
        await fleet.refresh()
        #expect(fleet.gable.words == "Can’t reach home")
    }

    /// The list was already being asked for when Restart was pressed, so what comes back is from before it.
    @Test func whatYouStartedShowsAtOnceAndStays() async throws {
        let kvm = SlowKVM(), store = try #require(UserDefaults(suiteName: UUID().uuidString))
        store.set([await kvm.start()], forKey: "kvms")
        let fleet = Fleet(store: store)
        await fleet.refresh()
        let studio = try #require(fleet.macs.first)
        #expect(studio.doing == nil)
        let looks = kvm.looks
        async let before: Void = fleet.refresh()
        while kvm.looks == looks { try await Task.sleep(for: .milliseconds(5)) }
        var seen: [String?] = []
        async let started: Void = fleet.start(studio)
        while seen.last != "power_cycle", seen.count < 60 { seen.append(fleet.macs.first?.doing); try await Task.sleep(for: .milliseconds(5)) }
        #expect(seen.last == "power_cycle", "it says so as soon as the KVM has taken it")
        for _ in 0..<40 { #expect(fleet.macs.first?.doing == "power_cycle"); try await Task.sleep(for: .milliseconds(20)) }
        _ = await (before, started)
        #expect(fleet.macs.first?.doing == "power_cycle", "an older answer doesn't take it back")
    }
}
