import Foundation

/// A KVM said no, or never answered.
public struct KVMError: Error, Equatable {
    /// What the KVM said, when it answered.
    public var said: String?
    /// It answered that it won't: asking again changes nothing. False when nobody knows whether it did.
    public var refused = false
    /// It could be reached and took too long.
    public var slow = false
    /// It did nothing with what it was asked, and won't later.
    var untaken = false
    /// The HTTP status, when the KVM answered.
    public var status: Int?
    /// The KVM's own page answered, and not what stands in front of it while that is down.
    var there: Bool { status.map { $0 != 502 && $0 != 504 } ?? false }
}

/// One KVM on the tailnet, asked over HTTPS. Tailscale says who is asking; the app holds no password.
public struct KVM: Sendable, Hashable {
    public let url: URL

    /// The KVM at an address a link carried or another KVM gave, such as `https://kvm.example.ts.net:8443/`.
    public init?(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: text.contains("://") ? text : "https://\(text)"), let host = parts.host, !host.isEmpty,
              let scheme = parts.scheme, scheme == "https" || scheme == "http" && host == "127.0.0.1" else { return nil }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host.lowercased()
        origin.port = parts.port ?? 8443
        guard let url = origin.url else { return nil }
        self.url = url
    }

    /// The KVM a `housesitter://add?kvm=…` link names.
    public init?(link: URL) {
        guard link.scheme == "housesitter", link.host == "add",
              let kvm = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "kvm" })?.value else { return nil }
        self.init(kvm)
    }

    /// The KVM takes control only from its own app, which says so with this header, as a browser does for a page.
    func request(_ path: String, socket: Bool = false) -> URLRequest {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        let halves = path.split(separator: "?", maxSplits: 1).map(String.init)
        (parts.path, parts.query) = (halves[0], halves.count > 1 ? halves[1] : nil)
        if socket { parts.scheme = parts.scheme == "https" ? "wss" : "ws" }
        var request = URLRequest(url: parts.url!, timeoutInterval: 12)
        request.setValue(url.absoluteString, forHTTPHeaderField: "Origin")
        return request
    }

    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    public func ask<Answer: Decodable>(_ path: String, _ body: [String: any Sendable]? = nil, timeout: TimeInterval = 12, as: Answer.Type = Answer.self) async throws -> Answer {
        var request = request(path)
        request.timeoutInterval = timeout
        if let body {
            request.httpMethod = "POST"
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data, response: URLResponse
        do { (data, response) = try await Self.session.data(for: request) } catch { throw KVMError(slow: (error as? URLError)?.code == .timedOut) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let no = try? JSONDecoder().decode(Refusal.self, from: data)
            throw KVMError(said: no?.error, refused: 400..<500 ~= status, untaken: no?.untaken == true, status: status)
        }
        do { return try JSONDecoder().decode(Answer.self, from: data) } catch { throw KVMError() }
    }
}

public struct Nothing: Decodable, Sendable {}

private struct Refusal: Decodable { var error: String?, untaken: Bool? }
