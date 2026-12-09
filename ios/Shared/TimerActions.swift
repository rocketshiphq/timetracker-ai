import ActivityKit
import AppIntents
import Foundation
import TimeTrackerCore
import WidgetKit

enum TimerCommand: Sendable { case stop, startLast }

/// Start/stop logic shared by the widgets, the Live Activity and Shortcuts. When the app process is alive it
/// registers `appHandler` so the live model (and its offline queue) does the work; otherwise the action runs
/// standalone against the App Group snapshot, credentials and offline queue.
enum TimerActions {
    @MainActor static var appHandler: (@MainActor (TimerCommand) async -> Void)?

    static func perform(_ command: TimerCommand, store: CredentialStore = KeychainCredentialStore(), now: Date = Date()) async {
        if let handler = await MainActor.run(body: { appHandler }) {
            await handler(command)
            return
        }
        await performStandalone(command, store: store, now: now)
    }

    private final class IdBox: @unchecked Sendable {
        private let lock = NSLock(); private var value: Int?
        func set(_ v: Int) { lock.lock(); value = v; lock.unlock() }
        func get() -> Int? { lock.lock(); defer { lock.unlock() }; return value }
    }

    static func performStandalone(_ command: TimerCommand, store: CredentialStore, now: Date,
                                  transport: HTTPTransport = URLSessionTransport(),
                                  queue: OfflineQueue = OfflineQueue(fileURL: AppGroup.queueURL),
                                  defaults: UserDefaults = AppGroup.defaults) async {
        var snap = SharedStore.load(defaults: defaults)
        let started = IdBox()
        switch command {
        case .stop:
            guard let r = snap.running else { return }
            queue.enqueue(.stop(id: r.id, workspaceId: r.workspaceId, at: now))
            snap = snap.stopped(at: now)
        case .startLast:
            guard snap.running == nil, let l = snap.last else { return }
            let temp = queue.allocateTempId()
            queue.enqueue(.create(tempId: temp, entry: NewEntry(workspaceId: l.workspaceId, description: l.description,
                                                                 projectId: l.projectId, tagIds: l.tagIds, billable: l.billable, start: now)))
            snap = snap.started(id: temp, from: l, at: now)
        }
        SharedStore.save(snap, defaults: defaults)
        WidgetCenter.shared.reloadAllTimelines()
        if command == .stop { await endActivities() }

        guard let creds = store.load() else { return }
        let client = APIClient(baseURL: creds.baseURL, token: creds.token, transport: transport)
        _ = await queue.replay(using: APIQueueExecutor(client: client), onCreated: { _, e in started.set(e.id) })
        if let id = started.get() {
            var s = SharedStore.load(defaults: defaults)
            if let rid = s.running?.id, rid < 0 { s.running?.id = id; SharedStore.save(s, defaults: defaults) }
        }
        WidgetCenter.shared.reloadAllTimelines()
    }

    static func endActivities() async {
        for a in Activity<TimerActivityAttributes>.activities { await a.end(nil, dismissalPolicy: .immediate) }
    }
}

struct StopTimerIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Stop Timer"
    static var description = IntentDescription("Stops the running Time Tracker timer.")
    func perform() async throws -> some IntentResult {
        await TimerActions.perform(.stop)
        return .result()
    }
}

struct StartTimerIntent: AppIntent {
    static var title: LocalizedStringResource = "Start Timer"
    static var description = IntentDescription("Starts a timer for the last entry you tracked.")
    func perform() async throws -> some IntentResult {
        await TimerActions.perform(.startLast)
        return .result()
    }
}
