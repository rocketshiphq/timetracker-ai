import Foundation

/// "Don't forget to track" schedule: every N minutes between `from` and `to` on chosen weekdays.
/// Weekdays use ISO numbering (1 = Monday ... 7 = Sunday), matching the web preference `reminder_weekdays`.
public struct TrackReminderSchedule: Equatable, Sendable {
    public var enabled: Bool
    public var intervalMinutes: Int
    public var fromMinutes: Int      // minutes after local midnight
    public var toMinutes: Int
    public var weekdays: Set<Int>

    public init(enabled: Bool = false, intervalMinutes: Int = 60, from: String = "09:00", to: String = "17:00", weekdays: Set<Int> = [1, 2, 3, 4, 5]) {
        self.enabled = enabled
        self.intervalMinutes = max(1, intervalMinutes)
        self.fromMinutes = Self.minutes(from) ?? 9 * 60
        self.toMinutes = Self.minutes(to) ?? 17 * 60
        self.weekdays = weekdays
    }

    public static func minutes(_ hhmm: String) -> Int? {
        let p = hhmm.split(separator: ":")
        guard p.count == 2, let h = Int(p[0]), let m = Int(p[1]), (0..<24).contains(h), (0..<60).contains(m) else { return nil }
        return h * 60 + m
    }

    public static func isoWeekday(_ date: Date, calendar: Calendar) -> Int {
        let w = calendar.component(.weekday, from: date) // 1 = Sunday
        return w == 1 ? 7 : w - 1
    }

    /// The next reminder slot strictly after `date`, or nil if disabled/no weekdays. Slots are `from + k*interval`
    /// and never later than `to`.
    public func nextFire(after date: Date, calendar: Calendar = .current) -> Date? {
        guard enabled, !weekdays.isEmpty, toMinutes >= fromMinutes else { return nil }
        let startOfDay = calendar.startOfDay(for: date)
        for dayOffset in 0...8 {
            guard let day = calendar.date(byAdding: .day, value: dayOffset, to: startOfDay) else { continue }
            guard weekdays.contains(Self.isoWeekday(day, calendar: calendar)) else { continue }
            var m = fromMinutes
            while m <= toMinutes {
                if let slot = calendar.date(bySettingHour: m / 60, minute: m % 60, second: 0, of: day), slot > date { return slot }
                m += intervalMinutes
            }
        }
        return nil
    }

    /// Should a reminder show right now, given the last one shown? (Used when the Mac wakes mid-day.)
    public func shouldNotify(now: Date, timerRunning: Bool, lastNotified: Date?, calendar: Calendar = .current) -> Bool {
        guard enabled, !timerRunning else { return false }
        guard weekdays.contains(Self.isoWeekday(now, calendar: calendar)) else { return false }
        let m = calendar.component(.hour, from: now) * 60 + calendar.component(.minute, from: now)
        guard m >= fromMinutes && m <= toMinutes else { return false }
        if let last = lastNotified, now.timeIntervalSince(last) < Double(intervalMinutes) * 60 - 1 { return false }
        return true
    }

    public init(preferences p: PreferencesDict) {
        self.init(enabled: p["reminder_enabled"]?.boolValue ?? false,
                  intervalMinutes: p["reminder_interval_minutes"]?.intValue ?? 60,
                  from: p["reminder_from"]?.stringValue ?? "09:00",
                  to: p["reminder_to"]?.stringValue ?? "17:00",
                  weekdays: Set((p["reminder_weekdays"]?.arrayValue ?? [1, 2, 3, 4, 5].map { .number(Double($0)) }).compactMap { $0.intValue }))
    }
}

/// Leave-policy deadline maths: hours for a working day must be logged by 12:00 (Europe/Madrid, "CET")
/// or 14:00 IST (Asia/Kolkata) on the next working day. Weekends and `leave_dates` are not working days.
public enum LeaveDeadline {
    public enum Region: Sendable {
        case europe, india
        public var timeZone: TimeZone { TimeZone(identifier: self == .india ? "Asia/Kolkata" : "Europe/Madrid")! }
        public var deadlineHour: Int { self == .india ? 14 : 12 }
        public var label: String { self == .india ? "2 PM IST" : "12 PM CET" }
        public static func forTimeZone(_ id: String?) -> Region {
            guard let id else { return .europe }
            return ["Asia/Kolkata", "Asia/Calcutta"].contains(id) ? .india : .europe
        }
    }

    static func calendar(_ tz: TimeZone) -> Calendar {
        var c = Calendar(identifier: .gregorian); c.timeZone = tz; c.firstWeekday = 2; return c
    }

    public static func isWorkingDay(_ day: Date, calendar: Calendar, leaveDates: Set<String>) -> Bool {
        let wd = calendar.component(.weekday, from: day)
        if wd == 1 || wd == 7 { return false }
        return !leaveDates.contains(dateKey(day, calendar: calendar))
    }

    public static func dateKey(_ day: Date, calendar: Calendar) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: day)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// The most recent working day strictly before `now`'s local date.
    public static func previousWorkingDay(before now: Date, region: Region, leaveDates: Set<String> = []) -> Date {
        let cal = calendar(region.timeZone)
        var d = cal.startOfDay(for: now)
        repeat { d = cal.date(byAdding: .day, value: -1, to: d)! } while !isWorkingDay(d, calendar: cal, leaveDates: leaveDates)
        return d
    }

    /// Deadline for logging `workday`: the next working day after it, at the region's cut-off time.
    public static func deadline(forWorkday workday: Date, region: Region, leaveDates: Set<String> = []) -> Date {
        let cal = calendar(region.timeZone)
        var d = cal.startOfDay(for: workday)
        repeat { d = cal.date(byAdding: .day, value: 1, to: d)! } while !isWorkingDay(d, calendar: cal, leaveDates: leaveDates)
        return cal.date(bySettingHour: region.deadlineHour, minute: 0, second: 0, of: d)!
    }
}

public enum LeaveReminderKind: String, Codable, Sendable { case due, oneHourBefore }

/// Decides which leave-policy notification (if any) to show for a fresh `ReminderStatus`.
public enum LeaveReminderPlanner {
    public static func notificationKey(_ kind: LeaveReminderKind, status: ReminderStatus) -> String {
        "\(kind.rawValue)|\(status.date ?? "")|\(status.deadline.map { String(Int($0.timeIntervalSince1970)) } ?? "")"
    }

    /// - Parameter alreadyNotified: keys from `notificationKey` that were shown before.
    public static func next(status: ReminderStatus, now: Date, alreadyNotified: Set<String>) -> LeaveReminderKind? {
        guard status.state == .due else { return nil }
        if let deadline = status.deadline, deadline <= now { return nil }
        if !alreadyNotified.contains(notificationKey(.due, status: status)) { return .due }
        if let deadline = status.deadline, deadline.timeIntervalSince(now) <= 3600,
           !alreadyNotified.contains(notificationKey(.oneHourBefore, status: status)) { return .oneHourBefore }
        return nil
    }

    public static func message(kind: LeaveReminderKind, status: ReminderStatus) -> (title: String, body: String) {
        let label = status.deadlineLabel ?? "the deadline"
        let hours = status.hours.map { String(format: "%.1f", $0) } ?? "0"
        switch kind {
        case .due:
            return ("Log your time", "Only \(hours) h are tracked for the previous working day. Please add your time by \(label).")
        case .oneHourBefore:
            return ("One hour left to log your time", "The deadline is \(label)" + (status.consequence.map { " (otherwise: \($0))" } ?? "") + ".")
        }
    }
}
