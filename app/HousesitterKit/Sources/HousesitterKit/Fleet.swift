import Foundation
import Observation

/// Every Mac, asked of every KVM directly, so it works while any of them is down.
@MainActor @Observable public final class Fleet {
    public private(set) var macs: [Mac]
    /// The KVMs someone added here. The rest come from what these say.
    public private(set) var added: [KVM]
    /// Nil until the first round ends.
    public private(set) var reachedAny: Bool?
    /// What kept the last thing you started from reaching a KVM, until the next try.
    public private(set) var failed: [Mac.ID: String] = [:]
    /// Where the one Housesitter you talk to is: on the KVM you added first, if it has one, or else the first there is. It stays
    /// while its KVM doesn't answer, so its row doesn't come and go.
    public private(set) var sitter: Sitter?
    private let store: UserDefaults
    private var asking: Task<Void, Never>?

    public struct Sitter: Codable, Hashable, Sendable {
        public var kvm: URL
        public var mac: String
    }

    public init(store: UserDefaults = .standard) {
        self.store = store
        added = (store.stringArray(forKey: "kvms") ?? []).compactMap { KVM($0) }
        macs = store.data(forKey: "macs").flatMap { try? JSONDecoder().decode([Mac].self, from: $0) } ?? []
        sitter = store.data(forKey: "sitter").flatMap { try? JSONDecoder().decode(Sitter.self, from: $0) }
    }

    /// Adds a KVM once it has answered, so a wrong address is never kept.
    public func add(_ kvm: KVM) async throws {
        _ = try await kvm.ask("/api/macs", as: Answer.self)
        if !added.contains(kvm) { added.append(kvm) }
        store.set(added.map(\.url.absoluteString), forKey: "kvms")
        await refresh()
    }

    public func refresh() async {
        let round = asking ?? Task { await round() }
        asking = round
        await round.value
        asking = nil
    }

    struct Answer: Decodable, Sendable { var macs: [Mac] }

    private func round() async {
        var asked: [KVM] = [], answers: [KVM: [Mac]] = [:]
        // What one KVM says may name another, so ask until there is none new.
        while true {
            let next = (added + (macs + answers.values.flatMap(\.self)).compactMap { $0.page.flatMap { KVM($0.absoluteString) } })
                .reduce(into: [KVM]()) { if !asked.contains($1), !$0.contains($1) { $0.append($1) } }
            if next.isEmpty { break }
            asked += next
            await withTaskGroup(of: (KVM, [Mac]?).self) { group in
                for kvm in next { group.addTask { (kvm, try? await kvm.ask("/api/macs", as: Answer.self).macs) } }
                for await (kvm, said) in group { answers[kvm] = said }
            }
        }
        reachedAny = !answers.isEmpty
        guard let merged = Self.merge(asked, answers) else {
            for i in macs.indices { macs[i].reached = false }
            return
        }
        // Those that need a person come first; the rest keep their order.
        macs = merged.filter(\.needsYou) + merged.filter { !$0.needsYou }
        sitter = Self.sitter(added, merged, was: sitter)
        store.set(try? JSONEncoder().encode(sitter), forKey: "sitter")
        store.set(try? JSONEncoder().encode(macs), forKey: "macs")
    }

    static func sitter(_ added: [KVM], _ macs: [Mac], was: Sitter?) -> Sitter? {
        if let was, let mac = macs.first(where: { $0.kvm == was.kvm }), !mac.reached { return was }
        let have = macs.filter { $0.housesitter != nil && $0.kvm != nil }
        guard let mac = have.first(where: { $0.kvm == added.first?.url }) ?? have.first, let kvm = mac.kvm else { return nil }
        return Sitter(kvm: kvm, mac: mac.name)
    }

    /// Each KVM speaks for its own Mac; the rest of the list is what the first to answer has heard.
    static func merge(_ order: [KVM], _ answers: [KVM: [Mac]]) -> [Mac]? {
        guard let from = order.first(where: { answers[$0] != nil }), let list = answers[from] else { return nil }
        return list.map { heard in
            guard let kvm = heard.here ? from : heard.page.flatMap({ KVM($0.absoluteString) }) else { return heard }
            let own = answers[kvm]?.first(where: \.here)
            var mac = own ?? heard
            mac.kvm = kvm.url
            mac.page = kvm.url
            mac.reached = own != nil
            return mac
        }
    }

    /// Starts what the Mac needs, such as Restart. The KVM checks again before it does anything.
    public func start(_ mac: Mac) async {
        guard let action = mac.action, let kvm = mac.address else { return }
        failed[mac.id] = nil
        do { _ = try await kvm.ask("/api/do", ["op": action.op], as: Nothing.self) } catch {
            failed[mac.id] = (error as? KVMError)?.said ?? "\(mac.name)'s KVM didn't answer. Look again in a moment, before you try once more."
        }
        await refresh()
    }

    /// One line on how they all are.
    public static func summary(_ macs: [Mac]) -> String {
        let need = macs.filter(\.needsYou)
        guard let first = need.first else { return macs.isEmpty ? "Looking for your Macs…" : "All well." }
        let same = need.filter { $0.word == first.word }, rest = need.count - same.count
        let names = same.count > 2 ? "\(first.name) and \(same.count - 1) others" : same.map(\.name).joined(separator: " and ")
        return "\(names): \(first.word.lowercased())." + (rest > 0 ? " \(rest) other\(rest == 1 ? " needs" : "s need") a look." : "")
    }
}
