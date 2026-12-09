import Foundation
import TimeTrackerCore

struct PlannedNotification: Equatable, Identifiable {
    var id: String
    var title: String
    var body: String
    var fireDate: Date
}

/// Decides which local notifications should exist. Applying them (UNUserNotificationCenter) happens in
/// `NotificationScheduler`, so this stays pure and testable.
enum NotificationPlanner {
    static let trackPrefix = "track."
    static let leavePrefix = "leave."

    /// "Don't forget to track" reminders: the next `count` slots of the schedule, none while a timer runs
    /// (the app re-plans when the timer stops) and none for a slot the user already covered.
    static func trackReminders(schedule: TrackReminderSchedule, now: Date, timerRunning: Bool,
                               calendar: Calendar = .current, count: Int = 24) -> [PlannedNotification] {
        guard schedule.enabled, !timerRunning else { return [] }
        var out: [PlannedNotification] = []
        var cursor = now
        while out.count < count, let next = schedule.nextFire(after: cursor, calendar: calendar) {
            out.append(PlannedNotification(id: trackPrefix + String(Int(next.timeIntervalSince1970)),
                                           title: "Time Tracker", body: "Don't forget to track your time. No timer is running.",
                                           fireDate: next))
            cursor = next
        }
        return out
    }

    /// Leave-policy reminders for a fresh `/tt/v1/reminders/status`:
    ///  - `due` (hours missing for the previous working day): a heads-up shortly after the app learns about it,
    ///    plus one hour before the deadline when that is still in the future.
    static func leaveReminders(status: ReminderStatus, now: Date, notified: Set<String>) -> [PlannedNotification] {
        guard status.state == .due else { return [] }
        var out: [PlannedNotification] = []
        if let deadline = status.deadline, deadline <= now { return [] }
        let dueKey = LeaveReminderPlanner.notificationKey(.due, status: status)
        if !notified.contains(dueKey) {
            let m = LeaveReminderPlanner.message(kind: .due, status: status)
            out.append(PlannedNotification(id: leavePrefix + dueKey, title: m.title, body: m.body, fireDate: now.addingTimeInterval(3)))
        }
        let hourKey = LeaveReminderPlanner.notificationKey(.oneHourBefore, status: status)
        if let deadline = status.deadline, !notified.contains(hourKey) {
            let m = LeaveReminderPlanner.message(kind: .oneHourBefore, status: status)
            let fire = max(deadline.addingTimeInterval(-3600), now.addingTimeInterval(5))
            out.append(PlannedNotification(id: leavePrefix + hourKey, title: m.title, body: m.body, fireDate: fire))
        }
        return out
    }
}
