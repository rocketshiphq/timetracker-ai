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
    }
    var connected = false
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

    static func load(defaults: UserDefaults = AppGroup.defaults) -> TimerSnapshot {
        guard let data = defaults.data(forKey: key),
              let s = try? JSONDecoder().decode(TimerSnapshot.self, from: data) else { return .empty }
        return s
    }

    static func save(_ s: TimerSnapshot, defaults: UserDefaults = AppGroup.defaults) {
        if let data = try? JSONEncoder().encode(s) { defaults.set(data, forKey: key) }
    }
}
