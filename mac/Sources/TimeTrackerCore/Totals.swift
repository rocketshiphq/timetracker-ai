import Foundation

public struct RecentEntryDay: Identifiable, Sendable {
    public let day: Date
    public let entries: [TTTimeEntry]
    public let seconds: Int
    public var id: Date { day }

    public init(day: Date, entries: [TTTimeEntry], seconds: Int) {
        self.day = day
        self.entries = entries
        self.seconds = seconds
    }
}

public enum Totals {
    public static func seconds(of entries: [TTTimeEntry], from: Date, to: Date, now: Date = Date()) -> Int {
        entries.filter { !$0.isDeleted }.reduce(0) { acc, e in
            let end = e.stop ?? now
            let a = max(e.start, from), b = min(end, to)
            return acc + (b > a ? Int(b.timeIntervalSince(a)) : 0)
        }
    }

    public static func startOfWeek(_ date: Date, firstWeekday: Int, calendar: Calendar) -> Date {
        var cal = calendar
        cal.firstWeekday = firstWeekday // 1 = Sunday ... 2 = Monday
        let comps = cal.dateComponents([.yearForWeekOfYear, .weekOfYear], from: date)
        return cal.date(from: comps) ?? cal.startOfDay(for: date)
    }

    public static func week(containing date: Date, beginningOfWeek: Int?, calendar: Calendar) -> DateInterval {
        var calendar = calendar
        let first = beginningOfWeek ?? 1
        calendar.firstWeekday = (0...7).contains(first) ? first % 7 + 1 : 2
        return calendar.dateInterval(of: .weekOfYear, for: date)!
    }

    public static func overlapping(_ entries: [TTTimeEntry], from: Date, to: Date) -> [TTTimeEntry] {
        entries.filter { !$0.isDeleted && $0.start < to && ($0.stop ?? .distantFuture) > from }
    }

    public static func recentDays(of entries: [TTTimeEntry], now: Date, days: Int, calendar: Calendar) -> [RecentEntryDay] {
        let today = calendar.startOfDay(for: now)
        return (0..<max(0, days)).compactMap { offset in
            guard let day = calendar.date(byAdding: .day, value: -offset, to: today),
                  let span = calendar.dateInterval(of: .day, for: day) else { return nil }
            let rows = overlapping(entries, from: span.start, to: span.end).sorted { $0.start > $1.start }
            guard !rows.isEmpty else { return nil }
            return RecentEntryDay(day: span.start, entries: rows,
                                  seconds: seconds(of: rows, from: span.start, to: span.end, now: now))
        }
    }

    private struct MirrorKey: Hashable {
        let workspaceId: Int
        let userId: Int
        let projectId: Int?
        let taskId: Int?
        let description: String
        let billable: Bool
        let tagIds: [Int]
        let start: Date
        let stop: Date
        let duration: Int
    }

    /// Match the web and reports projection while retaining every raw record for sync and edits.
    public static func withoutImportMirrors(_ rows: [TTTimeEntry]) -> [TTTimeEntry] {
        var groups: [MirrorKey: [TTTimeEntry]] = [:]
        for row in rows {
            guard !row.isLocalOnly, !row.isDeleted, row.createdWith != "duplicate", row.duration >= 0,
                  let stop = row.stop, let userId = row.userId else { continue }
            let key = MirrorKey(workspaceId: row.workspaceId, userId: userId, projectId: row.projectId,
                                taskId: row.taskId, description: row.description, billable: row.billable,
                                tagIds: row.tagIds.sorted(), start: row.start, stop: stop, duration: row.duration)
            groups[key, default: []].append(row)
        }
        let hidden = Set(groups.values.compactMap { group -> Int? in
            guard group.count == 2, group[0].id != group[1].id,
                  group.contains(where: { $0.source == "toggl-import" }) else { return nil }
            return group.first(where: { $0.source == "timetracker" })?.id
        })
        return rows.filter { !hidden.contains($0.id) }
    }

    /// Merge fetched entries into the local list (by id), dropping deleted ones; newest first.
    public static func merge(_ local: [TTTimeEntry], with fetched: [TTTimeEntry]) -> [TTTimeEntry] {
        var byId = Dictionary(uniqueKeysWithValues: local.map { ($0.id, $0) })
        for e in fetched {
            if e.isDeleted { byId[e.id] = nil } else { byId[e.id] = e }
        }
        return byId.values.sorted { $0.start > $1.start }
    }
}
