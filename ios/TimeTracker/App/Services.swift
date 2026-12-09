import ActivityKit
import Foundation
import Network
import UserNotifications
import TimeTrackerCore

// MARK: Live Activity

@MainActor
protocol ActivityManaging: AnyObject {
    func sync(running: TimerSnapshot.Running?)
}

@MainActor
final class LiveActivityManager: ActivityManaging {
    func sync(running: TimerSnapshot.Running?) {
        let existing = Activity<TimerActivityAttributes>.activities
        guard let r = running else {
            for a in existing { Task { await a.end(nil, dismissalPolicy: .immediate) } }
            return
        }
        let state = TimerActivityAttributes.ContentState(description: r.description, projectName: r.projectName,
                                                         projectColor: r.projectColor, start: r.start)
        if let a = existing.first(where: { $0.attributes.entryId == r.id }) {
            if a.content.state != state { Task { await a.update(ActivityContent(state: state, staleDate: nil)) } }
            for other in existing where other.id != a.id { Task { await other.end(nil, dismissalPolicy: .immediate) } }
            return
        }
        for a in existing { Task { await a.end(nil, dismissalPolicy: .immediate) } }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do {
            _ = try Activity.request(attributes: TimerActivityAttributes(entryId: r.id),
                                     content: ActivityContent(state: state, staleDate: nil), pushType: nil)
        } catch { /* Live Activities are optional; the widget still shows the timer */ }
    }
}

@MainActor
final class NoActivities: ActivityManaging { func sync(running: TimerSnapshot.Running?) {} }

// MARK: Notifications

@MainActor
protocol NotificationScheduling: AnyObject {
    func requestAuthorization() async -> Bool
    func replaceTrackReminders(_ plan: [PlannedNotification]) async
    func addLeaveReminders(_ plan: [PlannedNotification]) async
    func removeLeaveReminders() async
    func removeAll() async
}

@MainActor
final class NoNotifications: NotificationScheduling {
    var tracked: [PlannedNotification] = []
    var leave: [PlannedNotification] = []
    func requestAuthorization() async -> Bool { true }
    func replaceTrackReminders(_ plan: [PlannedNotification]) async { tracked = plan }
    func addLeaveReminders(_ plan: [PlannedNotification]) async { leave += plan }
    func removeLeaveReminders() async { leave = [] }
    func removeAll() async { tracked = []; leave = [] }
}

@MainActor
final class NotificationScheduler: NotificationScheduling {
    private let center = UNUserNotificationCenter.current()

    func requestAuthorization() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    private func authorized() async -> Bool {
        let s = await center.notificationSettings().authorizationStatus
        return s == .authorized || s == .provisional || s == .ephemeral
    }

    private func add(_ p: PlannedNotification) async {
        let c = UNMutableNotificationContent()
        c.title = p.title; c.body = p.body; c.sound = .default
        let interval = max(1, p.fireDate.timeIntervalSinceNow)
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: interval, repeats: false)
        try? await center.add(UNNotificationRequest(identifier: p.id, content: c, trigger: trigger))
    }

    private func pendingIds(prefix: String) async -> [String] {
        await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(prefix) }
    }

    func replaceTrackReminders(_ plan: [PlannedNotification]) async {
        center.removePendingNotificationRequests(withIdentifiers: await pendingIds(prefix: NotificationPlanner.trackPrefix))
        guard await authorized() else { return }
        for p in plan { await add(p) }
    }

    func addLeaveReminders(_ plan: [PlannedNotification]) async {
        guard await authorized() else { return }
        for p in plan { await add(p) }
    }

    func removeLeaveReminders() async {
        center.removePendingNotificationRequests(withIdentifiers: await pendingIds(prefix: NotificationPlanner.leavePrefix))
    }

    func removeAll() async {
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }
}

/// Shows reminders as banners even while the app is open.
final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }
}

// MARK: Reachability

final class Reachability: @unchecked Sendable {
    private let monitor = NWPathMonitor()
    var onChange: (@Sendable (Bool) -> Void)?
    private var last: Bool?
    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let ok = path.status == .satisfied
            if self.last != ok { self.last = ok; self.onChange?(ok) }
        }
        monitor.start(queue: DispatchQueue(label: "reachability"))
    }
    func stop() { monitor.cancel() }
}

// MARK: Favourites (create/delete are not part of TimeTrackerCore's read-only client)

extension APIClient {
    func addFavorite(workspaceId: Int, from e: TTTimeEntry) async throws {
        var body: [String: Any] = ["workspace_id": workspaceId, "description": e.description, "billable": e.billable, "tag_ids": e.tagIds]
        if let p = e.projectId { body["project_id"] = p }
        try await send("POST", "/api/v9/me/favorites", body: body)
    }

    func removeFavorite(id: Int) async throws {
        try await send("DELETE", "/api/v9/me/favorites/\(id)", body: nil)
    }

    private func send(_ method: String, _ path: String, body: [String: Any]?) async throws {
        var s = baseURL.absoluteString
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s + path) else { throw APIError.notConfigured }
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue(APIClient.basicAuth(token: token), forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            r.httpBody = try JSONSerialization.data(withJSONObject: body)
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, http) = try await transport.send(r)
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 401 { throw APIError.unauthorized }
            throw APIError.http(status: http.statusCode, message: String(data: data, encoding: .utf8) ?? "")
        }
    }
}
