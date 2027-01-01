import XCTest

/// A CI job selects a finite piece of the existing fixtures, never a different app behaviour.
@MainActor struct NativeSelection {
    struct Scenario: Codable, Equatable {
        let hour: String?
        let posture: String?
        let routes: [String]?
    }
    struct Job: Decodable {
        let id: String
        let selectors: [String]
        let scenario: Scenario
    }
    private struct Plan: Decodable { let jobs: [Job] }
    private struct Recording: Encodable {
        let job: String
        let method: String
        let scenario: Scenario
    }
    let scenario: Scenario?

    init(_ test: XCTestCase) throws {
        guard let id = ProcessInfo.processInfo.environment["HOUSESITTER_NATIVE_JOB"] else {
            scenario = nil
            return
        }
        let url = try XCTUnwrap(Bundle(for: type(of: test)).url(forResource: "NativeCases", withExtension: "json"), "Missing native case plan")
        let plan = try JSONDecoder().decode(Plan.self, from: Data(contentsOf: url))
        let job = try XCTUnwrap(plan.jobs.first { $0.id == id }, "Unknown or empty HOUSESITTER_NATIVE_JOB: \(id)")
        let words = test.name.replacingOccurrences(of: "-[", with: "").replacingOccurrences(of: "]", with: "").split(separator: " ")
        let owner = try XCTUnwrap(words.first?.split(separator: ".").last, "No XCTest class in \(test.name)")
        let method = try XCTUnwrap(words.last, "No XCTest method in \(test.name)")
        let selector = "HousesitterUITests/\(owner)/\(method)"
        XCTAssertTrue(job.selectors.contains(selector), "\(selector) is not in native job \(id)")
        guard job.selectors.contains(selector) else {
            throw NSError(domain: "HousesitterNativeSelection", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(selector) is not in native job \(id)"])
        }
        scenario = job.scenario
        let data = try JSONEncoder().encode(Recording(job: id, method: "\(owner)/\(method)()", scenario: job.scenario))
        let text = String(decoding: data, as: UTF8.self)
        print("HOUSESITTER_NATIVE_CONTEXT \(text)")
        XCTContext.runActivity(named: "HOUSESITTER_NATIVE_CONTEXT \(text)") { activity in
            let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
            attachment.name = "housesitter-native-context.json"
            attachment.lifetime = .keepAlways
            activity.add(attachment)
        }
    }

    func includes(hour: String) -> Bool { scenario?.hour == nil || scenario?.hour == hour }
    func includes(posture: String) -> Bool { scenario?.posture == nil || scenario?.posture == posture }
    func includes(route: String) -> Bool {
        guard let routes = scenario?.routes else { return true }
        return routes.contains(route)
    }
}
