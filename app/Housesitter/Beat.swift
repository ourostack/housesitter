import Foundation

/// Probe only (#1608): asks the main thread for a sign of life ten times a second, and writes down each wait over half a second.
nonisolated enum Beat {
    static func note(_ line: String) {
        guard let file = fopen("/tmp/beat.log", "a") else { return }
        fputs(String(format: "%.2f ", Date.now.timeIntervalSince1970) + line + "\n", file)
        fclose(file)
    }

    static func start() {
        note("APP starts")
        Thread.detachNewThread {
            while true {
                let from = Date.now, alive = DispatchSemaphore(value: 0)
                DispatchQueue.main.async { alive.signal() }
                if alive.wait(timeout: .now() + 2) == .timedOut {
                    note("STUCK")
                    alive.wait()
                }
                let gap = Date.now.timeIntervalSince(from)
                if gap > 0.5 { note(String(format: "WAIT %.2f", gap)) }
                Thread.sleep(forTimeInterval: 0.1)
            }
        }
    }
}
