import AppKit
import Foundation
import TimeTrackerCore

/// "Don't forget to track" reminders and the leave-policy deadline reminders.
@MainActor
final class ReminderService {
    private let store: TrackerStore
    private let settings: AppSettings
    private var trackTimer: Timer?
    private var leaveTimer: Timer?
    private var snoozeTimer: Timer?
    private var lastTrackNotification: Date?
    private var leaveTick = 0
    private static let notifiedKey = "leave.notified.v1"

    init(store: TrackerStore, settings: AppSettings) { self.store = store; self.settings = settings }

    func start() {
        rescheduleTrackReminder()
        let t = Timer(timeInterval: 60, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.checkLeaveReminder() } }
        RunLoop.main.add(t, forMode: .common)
        leaveTimer = t
        checkLeaveReminder()
    }

    func rescheduleTrackReminder() {
        trackTimer?.invalidate(); trackTimer = nil
        let schedule = settings.scheduleFromPrefs
        guard let next = schedule.nextFire(after: Date()) else { return }
        let t = Timer(fire: next, interval: 0, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.fireTrackReminder() }
        }
        RunLoop.main.add(t, forMode: .common)
        trackTimer = t
    }

    private func fireTrackReminder() {
        defer { rescheduleTrackReminder() }
        let s = settings.scheduleFromPrefs
        guard store.isConnected, s.shouldNotify(now: Date(), timerRunning: store.current != nil, lastNotified: lastTrackNotification) else { return }
        postTrackNotification()
    }

    private func postTrackNotification() {
        lastTrackNotification = Date()
        Notifier.shared.post(id: "track-reminder", title: "Don't forget to track",
                             body: "No timer is running. Start tracking what you are working on.", category: Notifier.Category.track)
    }

    func snooze(minutes: Int = 15) {
        snoozeTimer?.invalidate()
        let t = Timer(timeInterval: TimeInterval(minutes * 60), repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.store.current == nil else { return }
                self.postTrackNotification()
            }
        }
        RunLoop.main.add(t, forMode: .common)
        snoozeTimer = t
    }

    // MARK: leave policy

    func checkLeaveReminder() {
        guard settings.data.leaveReminderEnabled, store.isConnected else { return }
        leaveTick += 1
        if leaveTick % 10 == 1 { Task { await store.refreshReminderStatus(); self.evaluateLeave() } } else { evaluateLeave() }
    }

    private func evaluateLeave() {
        guard let status = store.reminderStatus else { return }
        var seen = Set(UserDefaults.standard.stringArray(forKey: Self.notifiedKey) ?? [])
        guard let kind = LeaveReminderPlanner.next(status: status, now: Date(), alreadyNotified: seen) else { return }
        let msg = LeaveReminderPlanner.message(kind: kind, status: status)
        Notifier.shared.post(id: "leave-\(kind.rawValue)", title: msg.title, body: msg.body, category: Notifier.Category.info)
        seen.insert(LeaveReminderPlanner.notificationKey(kind, status: status))
        UserDefaults.standard.set(Array(seen.suffix(40)), forKey: Self.notifiedKey)
    }
}
