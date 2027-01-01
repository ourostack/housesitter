import Foundation
import Testing
@testable import HousesitterKit

#if os(macOS)
/// The unchanged phone transport against the landed page, not the saved branch's hold/move stand-in.
@MainActor @Suite(.serialized) struct PhoneContinuationTests {
    final class Endpoint {
        let folder: URL
        private var process: Process
        let kvm: KVM
        private let root: String
        private let name: String

        init(_ name: String) throws {
            folder = URL(filePath: try #require(ProcessInfo.processInfo.environment["PHONE_PROOF_HOME"]))
                .appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            root = try #require(ProcessInfo.processInfo.environment["PHONE_PAGE_ROOT"])
            self.name = name
            let started = try Self.start(root, folder, name)
            process = started.0
            kvm = started.1
        }

        private static func start(_ root: String, _ folder: URL, _ name: String) throws -> (Process, KVM) {
            let process = Process()
            let output = Pipe()
            process.executableURL = URL(filePath: "/usr/bin/env")
            process.arguments = ["python3", root + "/test/fixtures/phone-page-v2.py", root, folder.path, name]
            process.standardOutput = output
            try process.run()
            do {
                let kvm = try #require(KVM(String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)))
                return (process, kvm)
            } catch {
                if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                throw error
            }
        }

        func plug() throws {
            let started = try Self.start(root, folder, name)
            process = started.0
            #expect(started.1 == kvm, "the returning endpoint keeps its address")
        }
        func disconnect() throws { try Data().write(to: folder.appending(path: "network-down")) }
        func reconnect() throws { try FileManager.default.removeItem(at: folder.appending(path: "network-down")) }
        func loseResponse() throws { try Data().write(to: folder.appending(path: "lose-response")) }
        var accepted: Int {
            guard FileManager.default.fileExists(atPath: folder.appending(path: "accepted.json").path) else { return 0 }
            do {
                return try JSONDecoder().decode([Acceptance].self, from: Data(contentsOf: folder.appending(path: "accepted.json"))).count
            } catch {
                Issue.record(error)
                return -100
            }
        }

        private struct Acceptance: Decodable { let turn: String, generation: Int }

        func stop() {
            let pid = process.processIdentifier
            if process.isRunning { process.terminate() }
            let until = Date.now + 5
            while process.isRunning && Date.now < until { Thread.sleep(forTimeInterval: 0.05) }
            if process.isRunning { kill(pid, SIGKILL) }
            let killed = Date.now + 5
            while process.isRunning && Date.now < killed { Thread.sleep(forTimeInterval: 0.05) }
            #expect(!process.isRunning, "the exact-owned endpoint process exited")
        }

        deinit { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
    }

    @Test(arguments: ["healthy", "first-unreachable", "second-unreachable", "network-only", "accepted-response-lost"])
    func oneAnswerWithinAMinuteAfterARouteDrops(_ scenario: String) async throws {
        let a = try Endpoint("Maple"), b = try Endpoint("Cedar")
        defer { a.stop(); b.stop() }
        let store = try #require(UserDefaults(suiteName: "phone-proof-" + UUID().uuidString))
        let talk = Talk(kvm: a.kvm, store: store)
        #if SAVED_PHONE
        talk.others = [b.kvm]
        #endif
        let following = Task { await talk.follow() }
        defer { following.cancel() }
        try await Task.sleep(for: .seconds(2))
        await talk.send("Fictional earlier message")
        let seedEnd = Date.now + 20
        while !talk.said.contains(where: { $0.text == "Maple answers: Fictional earlier message" }), Date.now < seedEnd {
            try await Task.sleep(for: .milliseconds(100))
        }
        try #require(talk.said.contains { $0.text == "Maple answers: Fictional earlier message" }, "the healthy starting case answered")
        if scenario == "first-unreachable" { a.stop() }
        if scenario == "second-unreachable" { b.stop() }
        if scenario == "network-only" { try a.disconnect() }
        if scenario == "accepted-response-lost" { try a.loseResponse() }
        let began = Date.now
        await talk.send("Fictional continuity check")
        while !talk.said.contains(where: { $0.from == .agent && $0.text.hasSuffix("answers: Fictional continuity check") }), -began.timeIntervalSinceNow < 59 {
            try await Task.sleep(for: .milliseconds(100))
        }
        let answers = talk.said.filter { $0.from == .agent && $0.text.hasSuffix("answers: Fictional continuity check") }
        print("PHONE-PROOF \(scenario): answers=\(answers.count), seconds=\(-began.timeIntervalSinceNow), acceptedTurnsIncludingSeed=\(a.accepted + b.accepted)")
        #expect(answers.count == 1 && -began.timeIntervalSinceNow < 60, "one answer in under a minute through either reachable endpoint")
        #expect(a.accepted + b.accepted == 2, "one new daemon turn, not just a deduplicated display")
        if scenario == "first-unreachable" { try a.plug() }
        if scenario == "second-unreachable" { try b.plug() }
        if scenario == "network-only" || scenario == "accepted-response-lost" { try a.reconnect() }
        try await Task.sleep(for: .seconds(10))
        #expect(talk.said.filter { $0.from == .me }.map(\.text) == ["Fictional earlier message", "Fictional continuity check"])
        #expect(talk.said.filter { $0.from == .agent }.map(\.text).first == "Maple answers: Fictional earlier message")
        #expect(talk.said.filter { $0.from == .agent }.count == 2)
        #expect(a.accepted + b.accepted == 2)
    }
}
#endif
