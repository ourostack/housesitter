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
            guard let network = names.compactMap(network(of:)).first ?? Self.names.prefix(3).lazy.compactMap(fullName(of:)).compactMap(network(of:)).first else { return [] }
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

    /// The other way to learn it: a short name comes back whole.
    private static func fullName(of short: String) -> String? {
        var hints = addrinfo(), found: UnsafeMutablePointer<addrinfo>?
        (hints.ai_flags, hints.ai_socktype) = (AI_CANONNAME, SOCK_STREAM)
        guard getaddrinfo(short, nil, &hints, &found) == 0, let found else { return nil }
        defer { freeaddrinfo(found) }
        return found.pointee.ai_canonname.map { String(cString: $0) } ?? found.pointee.ai_addr.flatMap { name(of: $0) }
    }
}
