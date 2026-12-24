import Foundation

/// Where every KVM is found with nothing typed. Each asks Tailscale to be called `housesitter`, and Tailscale numbers those
/// that ask for a name already taken: `housesitter-1`, `housesitter-2`. Only the network's own name is this phone's to learn.
enum Tailnet {
    static let names = ["housesitter"] + (1...9).map { "housesitter-\($0)" }

    /// The KVMs that may be there, or nil with Tailscale off or signed out: this phone then has no address on it.
    static func candidates() async -> [KVM]? {
        // The system's lookups wait for an answer, so they run apart from everything else.
        await Task.detached {
            let own = addresses()
            guard !own.isEmpty else { return nil }
            let names = own.lazy.compactMap { address in withUnsafePointer(to: address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { name(of: $0) } } }
            // Three ways, as no one of them is promised on every phone: the system's, Tailscale's own DNS asked directly, and a short name.
            guard let network = names.compactMap(network(of:)).first ?? own.lazy.compactMap({ asked($0.sin_addr) }).compactMap(network(of:)).first ?? Self.names.prefix(3).lazy.compactMap(fullName(of:)).compactMap(network(of:)).first else { return [] }
            return Self.names.compactMap { KVM("\($0).\(network)") }
        }.value
    }

    /// `quiet-otter.ts.net` of `phone.quiet-otter.ts.net`, or nil for a name that isn't Tailscale's.
    static func network(of name: String) -> String? {
        let parts = name.lowercased().split(separator: ".")
        return parts.count == 4 && parts.suffix(2) == ["ts", "net"] ? parts.dropFirst().joined(separator: ".") : nil
    }

    /// Tailscale gives out 100.64.0.0/10. A phone company may too, but not on a tunnel.
    static func isTailscale(_ address: in_addr) -> Bool { UInt32(bigEndian: address.s_addr) & 0xffc0_0000 == 0x6440_0000 }

    private static func addresses() -> [sockaddr_in] {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0 else { return [] }
        defer { freeifaddrs(first) }
        return sequence(first: first, next: { $0?.pointee.ifa_next }).compactMap { item in
            guard let item, let address = item.pointee.ifa_addr, address.pointee.sa_family == UInt8(AF_INET), String(cString: item.pointee.ifa_name).hasPrefix("utun") else { return nil }
            let found = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            return isTailscale(found.sin_addr) ? found : nil
        }
    }

    /// What Tailscale's own DNS calls an address.
    private static func name(of address: UnsafePointer<sockaddr>) -> String? {
        var name = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        guard getnameinfo(address, socklen_t(address.pointee.sa_len), &name, socklen_t(name.count), nil, 0, NI_NAMEREQD) == 0 else { return nil }
        return String(cString: name)
    }

    /// The same question, put to Tailscale's DNS server itself.
    static func asked(_ address: in_addr, server: String = "100.100.100.100", port: UInt16 = 53) -> String? {
        let line = socket(AF_INET, SOCK_DGRAM, 0)
        guard line >= 0 else { return nil }
        defer { close(line) }
        var wait = timeval(tv_sec: 1, tv_usec: 0), to = sockaddr_in()
        setsockopt(line, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        to.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        (to.sin_family, to.sin_port, to.sin_addr.s_addr) = (sa_family_t(AF_INET), port.bigEndian, inet_addr(server))
        let question = question(withUnsafeBytes(of: address.s_addr) { Array($0) })
        let there = withUnsafePointer(to: &to) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(line, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        guard there == 0, send(line, question, question.count, 0) == question.count else { return nil }
        var answer = [UInt8](repeating: 0, count: 512)
        let count = recv(line, &answer, answer.count, 0)
        return count > question.count ? Self.answer(Array(answer.prefix(count)), to: question.count) : nil
    }

    /// Who has this address? One DNS question of type PTR (12), class IN (1).
    static func question(_ address: [UInt8]) -> [UInt8] {
        let name = (address.reversed().map(String.init) + ["in-addr", "arpa"]).flatMap { [UInt8($0.utf8.count)] + $0.utf8 }
        return [0x48, 0x53, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0] + name + [0, 0, 12, 0, 1]
    }

    /// The name in the first answer, which follows the question. A name may end by pointing at an earlier one (RFC 1035, 4.1.4).
    static func answer(_ said: [UInt8], to end: Int) -> String? {
        func name(_ start: Int) -> (labels: [String], next: Int)? {
            var at = start, labels: [String] = [], next: Int?
            for _ in 0..<64 {
                guard at < said.count else { return nil }
                let size = Int(said[at])
                if size == 0 { return (labels, next ?? at + 1) }
                if size >= 0xc0 {
                    guard at + 1 < said.count else { return nil }
                    next = next ?? at + 2
                    at = (size & 0x3f) << 8 | Int(said[at + 1])
                } else {
                    guard at + 1 + size <= said.count else { return nil }
                    labels.append(String(decoding: said[(at + 1)..<(at + 1 + size)], as: UTF8.self))
                    at += 1 + size
                }
            }
            return nil
        }
        guard said.count > 12, said[0] == 0x48, said[1] == 0x53, said[7] > 0, let owner = name(end), owner.next + 10 < said.count,
              said[owner.next] == 0, said[owner.next + 1] == 12 else { return nil }
        return name(owner.next + 10)?.labels.joined(separator: ".")
    }

    /// And a short name comes back whole.
    private static func fullName(of short: String) -> String? {
        var hints = addrinfo(), found: UnsafeMutablePointer<addrinfo>?
        (hints.ai_flags, hints.ai_socktype) = (AI_CANONNAME, SOCK_STREAM)
        guard getaddrinfo(short, nil, &hints, &found) == 0, let found else { return nil }
        defer { freeaddrinfo(found) }
        return found.pointee.ai_canonname.map { String(cString: $0) } ?? found.pointee.ai_addr.flatMap { name(of: $0) }
    }
}
