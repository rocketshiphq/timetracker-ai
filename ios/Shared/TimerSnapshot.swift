import Foundation
import TimeTrackerCore

/// What widgets, the Live Activity and App Intents need to know, shared through the App Group.
struct TimerSnapshot: Codable, Equatable {
    struct Running: Codable, Equatable {
        var id: Int
        var workspaceId: Int
        var description: String
        var projectName: String?
        var projectColor: String?
        var start: Date
    }
    struct Last: Codable, Equatable {
        var workspaceId: Int
        var description: String
        var projectId: Int?
        var projectName: String?
        var projectColor: String?
        var tagIds: [Int]
        var billable: Bool
        var canRestart: Bool? = nil
    }
    var connected = false
    var owner: String?
    var userId: Int?
    var running: Running?
    /// Seconds tracked today in finished entries (the running entry is not included).
    var completedToday = 0
    /// Start of the local day `completedToday` refers to.
    var dayStart = Calendar.current.startOfDay(for: Date())
    var last: Last?
    var updatedAt = Date(timeIntervalSince1970: 0)

    static let empty = TimerSnapshot()

    /// A fake start time such that `Text(timerInterval: anchor...)` counts today's total up live while a timer runs.
    func todayAnchor(now: Date = Date()) -> Date? {
        guard let r = running else { return nil }
        let day = Calendar.current.startOfDay(for: now)
        return max(r.start, day).addingTimeInterval(-Double(effectiveCompleted(now: now)))
    }

    func effectiveCompleted(now: Date = Date()) -> Int {
        Calendar.current.isDate(dayStart, inSameDayAs: now) ? completedToday : 0
    }

    func todayTotal(now: Date = Date()) -> Int {
        let base = effectiveCompleted(now: now)
        guard let r = running else { return base }
        let from = max(r.start, Calendar.current.startOfDay(for: now))
        return base + max(0, Int(now.timeIntervalSince(from)))
    }

    // MARK: pure transitions used by the app and the App Intents

    /// The timer stopped at `at`; its time (limited to today) joins the finished total.
    func stopped(at: Date) -> TimerSnapshot {
        var s = self
        guard let r = running else { return s }
        let day = Calendar.current.startOfDay(for: at)
        s.completedToday = effectiveCompleted(now: at) + max(0, Int(at.timeIntervalSince(max(r.start, day))))
        s.dayStart = day
        s.running = nil
        s.updatedAt = at
        return s
    }

    func started(id: Int, from l: Last, at: Date) -> TimerSnapshot {
        var s = self
        let day = Calendar.current.startOfDay(for: at)
        if !Calendar.current.isDate(dayStart, inSameDayAs: at) { s.completedToday = 0; s.dayStart = day }
        s.running = Running(id: id, workspaceId: l.workspaceId, description: l.description,
                            projectName: l.projectName, projectColor: l.projectColor, start: at)
        s.updatedAt = at
        return s
    }
}

enum SharedStore {
    private static let key = "timerSnapshot.v1"

    private static func snapshotURL(for queueURL: URL) -> URL {
        queueURL.deletingPathExtension().appendingPathExtension("snapshot.json")
    }

    static func owner(for credentials: Credentials) -> String {
        OfflineQueue.accountID(baseURL: credentials.baseURL, token: credentials.token)
    }

    static func load() -> TimerSnapshot {
        guard let credentials = KeychainCredentialStore().load() else { return .empty }
        let snapshot = load(defaults: AppGroup.defaults, queueURL: AppGroup.queueURL)
        return snapshot.owner == owner(for: credentials) ? snapshot : .empty
    }

    static func load(defaults: UserDefaults, queueURL: URL? = nil) -> TimerSnapshot {
        let fallback = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(TimerSnapshot.self, from: $0) }
        guard let queueURL, let data = try? Data(contentsOf: snapshotURL(for: queueURL)),
              let snapshot = try? JSONDecoder().decode(TimerSnapshot.self, from: data) else { return fallback ?? .empty }
        // A failed atomic replacement can leave an older file beside newer app-group defaults.
        if let fallback, fallback.owner == snapshot.owner, fallback.updatedAt > snapshot.updatedAt { return fallback }
        return snapshot
    }

    @discardableResult
    static func save(_ s: TimerSnapshot, defaults: UserDefaults, queueURL: URL? = nil) -> Bool {
        guard let data = try? JSONEncoder().encode(s) else { return false }
        if let queueURL {
            let url = snapshotURL(for: queueURL)
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try data.write(to: url, options: .atomic)
            } catch {
                // Keep widgets usable when no snapshot file can be created.
                defaults.set(data, forKey: key)
                return false
            }
        }
        defaults.set(data, forKey: key)
        return true
    }
}
