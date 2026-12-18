import ActivityKit
import AppIntents
import Foundation
import TimeTrackerCore
import WidgetKit

enum TimerCommand: Sendable { case stop, startLast }

enum TimerActionResult: Equatable, Sendable {
    case synced, pending, syncBlocked, queueHeld, saveFailed, unavailable, busy, alreadyRunning, noPreviousEntry, noRunningTimer
    case projectRequired
}

/// Start/stop logic shared by the widgets, the Live Activity and Shortcuts. When the app process is alive it
/// registers `appHandler` so the live model (and its offline queue) does the work; otherwise the action runs
/// standalone against the App Group snapshot, credentials and offline queue.
enum TimerActions {
    @MainActor static var appHandler: (@MainActor (TimerCommand) async -> TimerActionResult?)?
    static let saveFailureMessage = "The timer change could not be saved on this device."
    static let projectRequiredMessage = "Not recorded. Choose a project and try again."
    static let heldQueueMessage = OfflineQueue.heldMessage

    static func perform(_ command: TimerCommand) async -> TimerActionResult {
        if let handler = await MainActor.run(body: { appHandler }), let result = await handler(command) {
            return result
        }
        return await performStandalone(command, store: KeychainCredentialStore(), now: Date())
    }

    @discardableResult
    static func performStandalone(_ command: TimerCommand, store: CredentialStore, now: Date,
                                  transport: HTTPTransport = URLSessionTransport(),
                                  queue: OfflineQueue = OfflineQueue(fileURL: AppGroup.queueURL, shared: true, accountScoped: true),
                                  defaults: UserDefaults = AppGroup.defaults) async -> TimerActionResult {
        await queue.withTimerCommand {
            await applyStandalone(command, store: store, now: now, transport: transport, queue: queue, defaults: defaults)
        } ?? .busy
    }

    private static func applyStandalone(_ command: TimerCommand, store: CredentialStore, now: Date,
                                        transport: HTTPTransport, queue: OfflineQueue,
                                        defaults: UserDefaults) async -> TimerActionResult {
        guard let creds = store.load() else { return .unavailable }
        let account = SharedStore.owner(for: creds)
        var snap = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
        guard snap.connected, snap.owner == account else { return .unavailable }
        guard queue.authorize(owner: account) else { return .queueHeld }
        let cached = snap.running.map { running in
            TTTimeEntry(id: running.id, workspaceId: running.workspaceId, start: running.start,
                        description: running.description, userId: snap.userId)
        }
        let projected = queue.projectedEntries(over: cached.map { [$0] } ?? [], userId: snap.userId)
        let currentTimer = projected.first(where: \.isRunning)
        if let currentTimer, snap.running?.id != currentTimer.id {
            let metadata = snap.last.flatMap { last in
                last.projectId == currentTimer.projectId && last.workspaceId == currentTimer.workspaceId ? last : nil
            }
            snap.running = .init(id: currentTimer.id, workspaceId: currentTimer.workspaceId,
                                 description: currentTimer.description, projectName: metadata?.projectName,
                                 projectColor: metadata?.projectColor, start: currentTimer.start)
        } else if currentTimer == nil, let cached,
                  let stopped = projected.first(where: { $0.id == queue.resolve(cached.id) })?.stop {
            snap = snap.stopped(at: stopped)
        } else if currentTimer == nil, let cached, cached.isLocalOnly {
            snap.running = nil
        }
        let target: Int
        switch command {
        case .stop:
            guard let running = snap.running else { return .noRunningTimer }
            target = running.id
            let stop = max(now, running.start.addingTimeInterval(1))
            guard queue.saveOperations([.stop(id: target, workspaceId: running.workspaceId, at: stop)], now: now,
                                       when: { store.load() == creds }) else {
                return .saveFailed
            }
            snap = snap.stopped(at: stop)
        case .startLast:
            guard snap.running == nil else { return .alreadyRunning }
            guard let last = snap.last else { return .noPreviousEntry }
            guard let projectId = last.projectId, projectId > 0, last.canRestart == true else { return .projectRequired }
            guard let reserved = queue.reserveTempId() else { return .saveFailed }
            target = reserved
            let entry = NewEntry(workspaceId: last.workspaceId, description: last.description, projectId: projectId,
                                 tagIds: last.tagIds, billable: last.billable, start: now)
            guard queue.saveOperations([.create(tempId: target, entry: entry)], now: now,
                                       when: { store.load() == creds }) else {
                return .saveFailed
            }
            snap = snap.started(id: target, from: last, at: now)
        }
        guard SharedStore.save(snap, defaults: defaults, queueURL: queue.fileURL) else { return .pending }
        WidgetCenter.shared.reloadAllTimelines()
        if command == .stop { await endActivities() }

        guard let userId = snap.userId else { return .pending }
        let client = APIClient(baseURL: creds.baseURL, token: creds.token, transport: transport)
        let session: TTSession
        do {
            session = try await client.session()
        } catch let error as APIError {
            return error.isTransient ? .pending : .syncBlocked
        } catch {
            return .pending
        }
        guard store.load() == creds else { return .unavailable }
        guard session.user.id == userId else { return .syncBlocked }
        let executor = APIQueueExecutor(client: client, replayUserId: userId)
        let outcome = await queue.replay(using: executor, workspaces: Set(session.workspaces.map(\.id)),
                                         when: { store.load() == creds })
        guard store.load() == creds else { return .unavailable }
        var current = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
        if let id = current.running?.id, queue.resolve(id) != id {
            current.running?.id = queue.resolve(id)
            SharedStore.save(current, defaults: defaults, queueURL: queue.fileURL)
        }
        WidgetCenter.shared.reloadAllTimelines()
        let blocked: Bool
        if case .failed = outcome { blocked = true } else { blocked = false }
        return result(command, target: target, queue: queue, blocked: blocked)
    }

    static func result(_ command: TimerCommand, target: Int, queue: OfflineQueue, blocked: Bool) -> TimerActionResult {
        let resolved = queue.resolve(target)
        if command == .startLast, resolved > 0 { return .synced }
        let pending = queue.pending.contains { item in
            guard queue.resolve(item.op.targetId) == resolved else { return false }
            switch item.op {
            case .create(_, let entry): return command == .startLast || entry.stop != nil
            case .stop: return command == .stop
            default: return false
            }
        }
        if pending { return blocked ? .syncBlocked : .pending }
        return command == .stop ? .synced : .unavailable
    }

    static func endActivities() async {
        for a in Activity<TimerActivityAttributes>.activities { await a.end(nil, dismissalPolicy: .immediate) }
    }
}

struct StopTimerIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Stop Timer"
    static var description = IntentDescription("Stops the running Time Tracker timer.")
    func perform() async throws -> some IntentResult & ProvidesDialog {
        switch await TimerActions.perform(.stop) {
        case .synced: return .result(dialog: "Timer stopped.")
        case .pending: return .result(dialog: "Timer stopped on this device. Sync is pending.")
        case .syncBlocked: return .result(dialog: "Stop saved on this device. Open Time Tracker to resolve the sync error.")
        case .queueHeld: return .result(dialog: "Open Time Tracker to check your saved offline changes.")
        case .saveFailed: return .result(dialog: "The stop could not be saved on this device.")
        case .busy: return .result(dialog: "Time Tracker is handling another timer action. Try again.")
        case .noRunningTimer: return .result(dialog: "There’s no running timer to stop.")
        case .alreadyRunning, .noPreviousEntry, .projectRequired, .unavailable:
            return .result(dialog: "Open Time Tracker and try stopping the timer again.")
        }
    }
}

struct StartTimerIntent: AppIntent {
    static var title: LocalizedStringResource = "Start Timer"
    static var description = IntentDescription("Starts a timer for the last entry you tracked.")
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await TimerActions.perform(.startLast)
        let dialog: IntentDialog
        switch outcome {
        case .synced: dialog = "Timer started."
        case .pending: dialog = "Timer started on this device and is waiting to sync."
        case .syncBlocked: dialog = "Timer saved on this device. Open Time Tracker to resolve the sync error."
        case .queueHeld: dialog = "Open Time Tracker to check your saved offline changes."
        case .saveFailed: dialog = "The timer could not be saved on this device."
        case .busy: dialog = "Time Tracker is handling another timer action. Try again."
        case .alreadyRunning: dialog = "A timer is already running."
        case .noPreviousEntry: dialog = "There is no previous time entry to continue."
        case .projectRequired: dialog = "Open Time Tracker to choose a project and start the timer."
        case .unavailable, .noRunningTimer: dialog = "Open Time Tracker to connect your account."
        }
        return .result(dialog: dialog)
    }
}
