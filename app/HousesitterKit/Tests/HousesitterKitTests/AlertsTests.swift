import Foundation
import Network
import Testing
@testable import HousesitterKit

/// A server with one answer, that counts who asks.
final class OneAnswer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "answer"), listener = try! NWListener(using: .tcp, on: .any), reply: String
    private var count = 0
    var asked: Int { queue.sync { count } }
    init(_ status: String, _ body: String) { reply = "HTTP/1.1 \(status)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)" }

    func start() async -> URL {
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.newConnectionHandler = { [self] line in line.start(queue: queue); read(line, Data()) }
            listener.start(queue: queue)
        }
        return URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!
    }

    private func read(_ line: NWConnection, _ had: Data) {
        line.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, over, _ in
            let all = had + (data ?? Data())
            let text = String(decoding: all, as: UTF8.self)
            guard text.hasPrefix("GET") ? text.contains("\r\n\r\n") : text.contains("}") else { if !over { read(line, all) }; return }
            count += 1
            line.send(content: Data(reply.utf8), isComplete: true, completion: .contentProcessed { _ in line.cancel() })
        }
    }
}

@MainActor @Suite struct AlertsTests {
    private func offers(_ status: String, _ body: String) async throws -> Int {
        let kvm = OneAnswer(status, body), sender = OneAnswer("200 OK", #"{"address":"https://push.example/a"}"#)
        let store = try #require(UserDefaults(suiteName: UUID().uuidString)), alerts = Alerts(sender: await sender.start(), store: store)
        await alerts.registered(Data([1, 2]))
        var mac = FleetTests.macs(#"[{"name":"Studio","word":"Up","tone":"good"}]"#)[0]
        mac.kvm = await kvm.start()
        for _ in 0..<3 { await alerts.tell([mac]) }
        return kvm.asked
    }

    /// He said yes to notifications, and nothing would come.
    @Test func saysSoWhenTheyCouldNotBeSetUp() async throws {
        for (sender, kvm, says) in [("500 Oops", "200 OK", "couldn’t be set up yet"), ("200 OK", "403 Forbidden", "no Mac’s Housesitter could take"), ("200 OK", "200 OK", nil)] {
            let kvm = OneAnswer(kvm, "{}"), sender = OneAnswer(sender, sender.hasPrefix("200") ? #"{"address":"https://push.example/a"}"# : "{}")
            let alerts = Alerts(sender: await sender.start(), store: try #require(UserDefaults(suiteName: UUID().uuidString)))
            await alerts.registered(Data([1, 2]))
            var mac = FleetTests.macs(#"[{"name":"Studio","word":"Up","tone":"good"}]"#)[0]
            mac.kvm = await kvm.start()
            await alerts.tell([mac])
            alerts.check(allowed: true, now: .now)
            #expect(alerts.trouble == nil, "it gets a moment first")
            alerts.check(allowed: true, now: .now + Fleet.patience)
            #expect(says == nil ? alerts.trouble == nil : alerts.trouble?.contains(says!) == true, "\(alerts.trouble ?? "nothing")")
            alerts.check(allowed: false, now: .now + 60)
            #expect(alerts.trouble == nil)
        }
    }

    @Test func aKVMGetsTheAddressOnce() async throws { #expect(try await offers("200 OK", #"{"ok":true}"#) == 1) }
    @Test func aKVMThatRefusesIsNotAskedAgain() async throws { #expect(try await offers("403 Forbidden", #"{"error":"Only the owner"}"#) == 1) }
    /// It is restarting: it has to have the address before it can tell anyone anything.
    @Test func aKVMInTroubleIsAskedAgain() async throws { #expect(try await offers("503 Unavailable", #"{"error":"Restarting"}"#) == 3) }
}
