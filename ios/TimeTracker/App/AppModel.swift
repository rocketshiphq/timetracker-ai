import Foundation
import SwiftUI
import TimeTrackerCore
import WidgetKit

enum SyncState: Equatable {
    case notConnected, synced, syncing, offline, failed(String)
    var label: String {
        switch self {
        case .notConnected: return "Not connected"
        case .synced: return "Synced"
        case .syncing: return "Syncing…"
        case .offline: return "Offline"
        case .failed: return "Sync failed"
        }
    }
}

/// Everything persisted so the app opens instantly (and offline) with the last known data.
struct CachedState: Codable {
    var owner: String?
    var user: TTUser?
    var workspaceId: Int?
    var entries: [TTTimeEntry] = []
    var projects: [TTProject] = []
    var clients: [TTClient] = []
    var tags: [TTTag] = []
    var favorites: [TTFavorite] = []
    var prefs: PreferencesDict = [:]
    var webBaseURL: URL?
}

/// App state and the sync engine. Every mutation is applied locally first and recorded in the offline queue
/// (with `_base` for edits); the queue is replayed whenever the network allows.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var user: TTUser?
    @Published private(set) var workspaceId: Int?
    @Published private(set) var entries: [TTTimeEntry] = []
    @Published private(set) var projects: [TTProject] = []
    @Published private(set) var clients: [TTClient] = []
    @Published private(set) var tags: [TTTag] = []
    @Published private(set) var favorites: [TTFavorite] = []
    @Published private(set) var prefs: PreferencesDict = [:]
    @Published private(set) var reminderStatus: ReminderStatus?
    @Published private(set) var syncState: SyncState = .notConnected
    @Published private(set) var pendingCount = 0
    @Published private(set) var webBaseURL: URL?
    @Published private(set) var serverURL: URL?
    @Published var needsReconnect = false
    @Published var message: String?
    @Published var timerDraft = EntryDraft()
    @Published var choosingTimerProject = false
    @Published private(set) var hasHeldOfflineChanges = false

    let credentialStore: CredentialStore
    let queue: OfflineQueue
    private let transport: HTTPTransport
    let defaults: UserDefaults
    private let notifier: NotificationScheduling
    private let activities: ActivityManaging
    private let cacheURL: URL?
    private let clock: () -> Date
    private var client: APIClient?
    private var activeCredentials: Credentials?
    private var connectionGeneration = 0
    private var connectionAttempt = 0
    private var refreshTask: Task<Void, Never>?
    private var resyncRequested = false
    private var flushing = false
    private var queueAuthorized = true
    private var lastSince = 0
    private var streamTask: Task<Void, Never>?
    private var hasRefreshedEntries = false
    private(set) var loadedFloor: Date
    private let reachability = Reachability()
    private var trackedRunning: Bool?

    init(credentials: CredentialStore = KeychainCredentialStore(),
         transport: HTTPTransport = URLSessionTransport(),
         queue: OfflineQueue = OfflineQueue(fileURL: AppGroup.queueURL, shared: true, accountScoped: true),
         defaults: UserDefaults = AppGroup.defaults,
         notifier: NotificationScheduling? = nil,
         activities: ActivityManaging? = nil,
         cacheURL: URL? = nil,
         clock: @escaping () -> Date = { Date() },
         monitorNetwork: Bool = false) {
        self.credentialStore = credentials
        self.transport = transport
        self.queue = queue
        self.defaults = defaults
        self.notifier = notifier ?? NoNotifications()
        self.activities = activities ?? NoActivities()
        self.cacheURL = cacheURL
        self.clock = clock
        self.loadedFloor = Calendar.current.startOfDay(for: clock().addingTimeInterval(-35 * 86400))
        loadCache()
        if let c = credentials.load() {
            activeCredentials = c
            client = APIClient(baseURL: c.baseURL, token: c.token, transport: transport)
            serverURL = c.baseURL
            queueAuthorized = queue.authorize(owner: SharedStore.owner(for: c))
            hasHeldOfflineChanges = queue.hasHeldChanges
            pendingCount = queue.count
            syncState = queueAuthorized ? (pendingCount > 0 ? .offline : .synced) : .failed(TimerActions.heldQueueMessage)
            if queueAuthorized { restoreQueuedTimers() }
        }
        if monitorNetwork {
            reachability.onChange = { [weak self] ok in
                Task { @MainActor [weak self] in
                    guard let self, self.client != nil else { return }
                    if ok { await self.refresh() } else { self.syncState = .offline }
                }
            }
            reachability.start()
        }
        TimerActions.appHandler = { [weak self] cmd in
            await self?.performTimerCommand(cmd)
        }
        publishDerived()
    }

    // MARK: derived

    var isConnected: Bool { client != nil }
    var running: TTTimeEntry? { entries.first { $0.isRunning && !$0.isDeleted } }
    var hasBlockedQueue: Bool { if case .failed = syncState { return pendingCount > 0 }; return false }
    /// Calendar numbering (1 = Sunday). Toggl's `beginning_of_week` is 0 = Sunday ... 6 = Saturday; Monday by default.
    var firstWeekday: Int { ((user?.beginningOfWeek ?? 1) % 7) + 1 }
    func project(_ id: Int?) -> TTProject? { id.flatMap { id in projects.first { $0.id == id } } }
    func tagNames(_ ids: [Int]) -> [String] { ids.compactMap { id in tags.first { $0.id == id }?.name } }
    func todaySeconds(now: Date = Date()) -> Int { EntryGrouping.total(on: now, entries: entries, now: now) }
    var sections: [DaySection] { EntryGrouping.sections(entries, now: clock()) }

    // MARK: connect

    /// Validates the token against the server, then stores it. Throws a user-presentable error.
    func connect(baseURL: URL, token: String) async throws {
        connectionAttempt += 1
        let attempt = connectionAttempt
        let candidate = APIClient(baseURL: baseURL, token: token, transport: transport)
        let session = try await candidate.session()
        guard connectionAttempt == attempt else { return }
        let credentials = Credentials(baseURL: baseURL, token: token)
        let sameAccount = serverURL == baseURL &&
            (user.map { $0.id == session.user.id } ?? (activeCredentials == credentials))
        guard queue.changeConnection(keepingQueue: sameAccount, owner: SharedStore.owner(for: credentials), committing: {
            let snapshot = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
            if (!sameAccount || activeCredentials != credentials) &&
                !SharedStore.save(.empty, defaults: defaults, queueURL: queue.fileURL) { return false }
            guard credentialStore.save(credentials) else {
                SharedStore.save(snapshot, defaults: defaults, queueURL: queue.fileURL)
                return false
            }
            return true
        }) else {
            throw APIError.http(status: 0, message: "Could not connect. Sync or resolve pending time changes before switching accounts.")
        }
        connectionGeneration += 1
        queueAuthorized = true
        hasHeldOfflineChanges = queue.hasHeldChanges
        stopStreaming()
        if !sameAccount { resetData() }
        activeCredentials = credentials
        client = candidate
        serverURL = baseURL
        user = session.user
        workspaceId = session.user.defaultWorkspaceId ?? session.workspaces.first?.id
        webBaseURL = session.webBaseUrl.flatMap(URL.init(string:))
        needsReconnect = false
        syncState = .synced
        requestNotificationsOnce()
        await refresh()
    }

    func disconnect() {
        connectionAttempt += 1
        guard queue.changeConnection(keepingQueue: false, committing: {
            guard SharedStore.save(.empty, defaults: defaults, queueURL: queue.fileURL) else { return false }
            credentialStore.clear()
            return true
        }) else {
            message = "Sync or resolve pending time changes before disconnecting."
            return
        }
        connectionGeneration += 1
        stopStreaming()
        client = nil
        activeCredentials = nil
        resetData()
        serverURL = nil
        syncState = .notConnected
        needsReconnect = false
        Task { await notifier.removeAll() }
        publishDerived()
    }

    private func resetData() {
        pendingCount = 0
        hasRefreshedEntries = false
        lastSince = 0
        loadedFloor = Calendar.current.startOfDay(for: clock().addingTimeInterval(-35 * 86400))
        timerDraft = EntryDraft()
        choosingTimerProject = false
        user = nil; workspaceId = nil; entries = []; projects = []; clients = []; tags = []
        favorites = []; prefs = [:]; reminderStatus = nil; webBaseURL = nil
        if let cacheURL { try? FileManager.default.removeItem(at: cacheURL) }
        defaults.removeObject(forKey: "leaveNotified")
    }

    func requestNotificationsOnce() {
        guard !defaults.bool(forKey: "askedNotifications") else { return }
        defaults.set(true, forKey: "askedNotifications")
        Task { _ = await notifier.requestAuthorization() }
    }

    // MARK: refresh / sync

    /// Replays pending changes, then reloads everything from the server.
    func refresh() async {
        guard client != nil else { return }
        if let running = refreshTask { resyncRequested = true; await running.value; return }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            repeat {
                self.resyncRequested = false
                await self.refreshOnce()
            } while self.resyncRequested
            self.refreshTask = nil
        }
        refreshTask = task
        await task.value
    }

    private func refreshOnce() async {
        guard let client, let credentials = activeCredentials, credentialStore.load() == credentials else { return }
        let generation = connectionGeneration
        queueAuthorized = queue.authorize(owner: SharedStore.owner(for: credentials))
        hasHeldOfflineChanges = queue.hasHeldChanges
        pendingCount = queue.count
        syncState = .syncing
        if queueAuthorized {
            restoreQueuedTimers()
            if !queue.isEmpty, !(await flush()) { return }
        }
        guard generation == connectionGeneration else { return }
        let started = clock()
        let from = loadedFloor
        do {
            async let session = client.session()
            async let projects = client.projects()
            async let clients = client.clients()
            async let tags = client.tags()
            async let fetched = client.entries(from: from, to: started.addingTimeInterval(86400))
            async let current = client.currentEntry()
            async let favoriteResponse = try? client.favorites()
            async let preferenceResponse = try? client.preferences()
            async let reminderResponse = try? client.reminderStatus()
            let (s, p, c, t, f, cur) = try await (session, projects, clients, tags, fetched, current)
            let (newFavorites, newPreferences, newReminder) = await (favoriteResponse, preferenceResponse, reminderResponse)
            guard generation == connectionGeneration, credentialStore.load() == credentials else { return }
            guard user == nil || user?.id == s.user.id else {
                syncState = .failed(TimerActions.heldQueueMessage)
                needsReconnect = true
                return
            }
            user = s.user
            workspaceId = s.user.defaultWorkspaceId ?? s.workspaces.first?.id
            webBaseURL = s.webBaseUrl.flatMap(URL.init(string:)) ?? webBaseURL
            self.projects = p; self.clients = c; self.tags = t
            mergeFetched(f + (cur.map { [$0] } ?? []), from: from)
            hasRefreshedEntries = true
            lastSince = Int(started.timeIntervalSince1970) - 5
            favorites = newFavorites ?? favorites
            prefs = newPreferences ?? prefs
            reminderStatus = newReminder
            syncState = queueAuthorized ? .synced : .failed(TimerActions.heldQueueMessage)
            needsReconnect = false
        } catch {
            guard generation == connectionGeneration else { return }
            handle(error)
        }
        publishDerived()
        await planLeaveReminders()
    }

    /// Loads an older range (week view navigation) without disturbing newer data.
    func loadRange(from: Date, to: Date) async {
        guard let client, from < loadedFloor else { return }
        let generation = connectionGeneration
        do {
            let f = try await client.entries(from: from, to: to)
            guard generation == connectionGeneration else { return }
            loadedFloor = Calendar.current.startOfDay(for: from)
            mergeFetched(f, from: from, replaceNewer: false)
            publishDerived()
        } catch { if generation == connectionGeneration { handle(error) } }
    }

    private func mergeFetched(_ fetched: [TTTimeEntry], from: Date, replaceNewer: Bool = true) {
        var byId: [Int: TTTimeEntry] = [:]
        for e in entries where !e.isLocalOnly && (!replaceNewer || e.start < from) { byId[e.id] = e }
        for e in fetched where !e.isDeleted { byId[e.id] = e }
        // An entry missing from the fetched window disappears unless a pending change recreates it.
        entries = projectedEntries(over: Array(byId.values))
    }

    private func handle(_ error: Error) {
        if let e = error as? APIError {
            switch e {
            case .unauthorized: needsReconnect = true; syncState = .failed(e.localizedDescription)
            default: syncState = e.isTransient ? .offline : .failed(e.localizedDescription)
            }
        } else {
            syncState = .offline
        }
    }

    /// Returns true when the queue is empty afterwards.
    @discardableResult
    func flush() async -> Bool {
        guard let client, let credentials = activeCredentials, credentialStore.load() == credentials,
              queue.authorize(owner: SharedStore.owner(for: credentials)) else { return false }
        guard !flushing else { return queue.isEmpty }
        let generation = connectionGeneration
        flushing = true
        defer { flushing = false }
        let session: TTSession
        do {
            session = try await client.session()
        } catch {
            guard generation == connectionGeneration, credentialStore.load() == credentials else { return false }
            pendingCount = queue.count
            restoreQueuedTimers()
            handle(error)
            publishDerived()
            return false
        }
        guard generation == connectionGeneration, credentialStore.load() == credentials else { return false }
        guard user == nil || user?.id == session.user.id else {
            syncState = .failed(TimerActions.heldQueueMessage)
            return false
        }
        let outcome = await queue.replay(using: APIQueueExecutor(client: client, replayUserId: session.user.id),
                                         workspaces: Set(session.workspaces.map(\.id)),
                                         when: { self.credentialStore.load() == credentials })
        guard generation == connectionGeneration, credentialStore.load() == credentials else { return false }
        pendingCount = queue.count
        let projected = projectedEntries(over: entries)
        if projected != entries {
            entries = projected
            publishDerived()
        }
        switch outcome {
        case .empty, .synced: return true
        case .offline: syncState = .offline; return false
        case .failed(let message, _):
            syncState = .failed(message)
            if message.localizedCaseInsensitiveContains("token") { needsReconnect = true }
            return false
        }
    }

    /// Drops the change the queue is stuck on (after a permanent server error) and carries on.
    func discardBlockedChange() {
        guard !flushing, let credentials = activeCredentials, credentialStore.load() == credentials,
              queue.authorize(owner: SharedStore.owner(for: credentials)),
              let first = queue.pending.first,
              queue.dropFirst(expectedId: first.id) else { return }
        pendingCount = queue.count
        restoreQueuedTimers()
        publishDerived()
        Task { await refresh() }
    }

    func reloadQueueFromDisk() {
        guard let credentials = activeCredentials, credentialStore.load() == credentials, !flushing else { return }
        queue.reload()
        queueAuthorized = queue.authorize(owner: SharedStore.owner(for: credentials))
        hasHeldOfflineChanges = queue.hasHeldChanges
        pendingCount = queue.count
        let previous = entries
        restoreQueuedTimers()
        if entries != previous { publishDerived() }
    }

    private func queued() {
        pendingCount = queue.count
        publishDerived()
        Task { await refresh() }
    }

    private func restoreQueuedTimers() {
        entries = projectedEntries(over: entries)
    }

    private func projectedEntries(over cached: [TTTimeEntry]) -> [TTTimeEntry] {
        let projected = queueAuthorized ? queue.projectedEntries(over: cached, userId: user?.id) : []
        if queueAuthorized && !queue.unreadable { return projected }
        return cached.filter { !$0.isLocalOnly }.sorted { $0.start > $1.start }
    }

    // MARK: live updates (SSE)

    func startStreaming() {
        guard streamTask == nil, client != nil else { return }
        streamTask = Task { [weak self] in await self?.streamLoop() }
    }

    func stopStreaming() { streamTask?.cancel(); streamTask = nil }

    private func streamLoop() async {
        let generation = connectionGeneration
        var backoff = 2.0
        while generation == connectionGeneration && !Task.isCancelled {
            guard let client else { return }
            do {
                for try await batch in client.streamEntries(since: lastSince) {
                    guard generation == connectionGeneration, !Task.isCancelled else { return }
                    backoff = 2
                    lastSince = Int(clock().timeIntervalSince1970) - 2
                    applyRemote(batch)
                }
            } catch APIError.unauthorized {
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                needsReconnect = true; streamTask = nil; return
            } catch {}
            try? await Task.sleep(for: .seconds(backoff))
            backoff = min(backoff * 2, 30)
        }
    }

    func applyRemote(_ batch: [TTTimeEntry]) {
        // Local changes not yet acknowledged would be overwritten; the post-flush refresh picks the batch up.
        if flushing || !queue.isEmpty || refreshTask != nil { resyncRequested = true; return }
        entries = Totals.merge(entries, with: batch)
        publishDerived()
    }

    // MARK: timer actions (optimistic + queued)

    var activeWorkspaceId: Int? { workspaceId }

    @discardableResult
    func startTimer(_ draft: EntryDraft, at start: Date? = nil) -> TTTimeEntry? {
        guard let ws = workspaceId, let projectId = requireTimerProject(draft) else { return nil }
        return localTimerCommand {
            startTimer(draft, workspaceId: ws, projectId: projectId, at: start)
        }
    }

    private func localTimerCommand<T>(_ action: () -> T?) -> T? {
        let result: T?? = queue.withLocalTimerCommand {
            guard let credentials = activeCredentials, credentialStore.load() == credentials else { return nil }
            let snapshot = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
            restoreQueuedTimers()
            // A widget may already have synced and emptied the queue while the app was asleep.
            if snapshot.owner == SharedStore.owner(for: credentials),
               snapshot.running.map({ queue.resolve($0.id) }) != running.map({ queue.resolve($0.id) }) {
                message = "Timer changed on another screen. Refreshing, please try again."
                Task { await refresh() }
                return nil
            }
            return action()
        }
        guard let result else {
            message = "Another timer action is in progress. Please try again."
            return nil
        }
        return result
    }

    func recordingProjects(in workspace: Int?) -> [TTProject] {
        projects.filter { $0.active != false && ($0.workspaceId == nil || $0.workspaceId == workspace) }
    }

    private func canRecord(_ id: Int?, in workspace: Int?) -> Bool {
        guard let id, id > 0, let project = project(id) else { return false }
        return project.active != false && (project.workspaceId == nil || project.workspaceId == workspace)
    }

    private func requireTimerProject(_ draft: EntryDraft) -> Int? {
        guard let projectId = draft.projectId, canRecord(projectId, in: workspaceId) else {
            timerDraft = draft
            choosingTimerProject = true
            message = TimerActions.projectRequiredMessage
            return nil
        }
        return projectId
    }

    private func startTimer(_ draft: EntryDraft, workspaceId: Int, projectId: Int, at start: Date?) -> TTTimeEntry? {
        guard draft.tagIds.allSatisfy({ id in
            tags.contains { $0.id == id && ($0.workspaceId == nil || $0.workspaceId == workspaceId) }
        }) else {
            timerDraft = draft
            message = "Not recorded. Choose tags from this workspace and try again."
            return nil
        }
        let now = start ?? clock()
        let previous = running
        guard let temp = queue.reserveTempId() else {
            message = TimerActions.saveFailureMessage
            return nil
        }
        let new = NewEntry(workspaceId: workspaceId, description: draft.description, projectId: projectId,
                           tagIds: draft.tagIds, billable: draft.billable, start: now)
        var operations: [QueuedOperation] = []
        if let previous {
            let stop = max(now, previous.start.addingTimeInterval(1))
            operations.append(.stop(id: previous.id, workspaceId: previous.workspaceId, at: stop))
        }
        operations.append(.create(tempId: temp, entry: new))
        guard saveOperations(operations, now: now) else {
            message = TimerActions.saveFailureMessage
            return nil
        }
        if let previous { stopLocally(previous, at: now) }
        let e = TTTimeEntry(id: temp, workspaceId: workspaceId, projectId: projectId, billable: draft.billable, start: now,
                            description: draft.description, tagIds: draft.tagIds, userId: user?.id)
        entries.insert(e, at: 0)
        choosingTimerProject = false
        queued()
        return e
    }

    func performTimerCommand(_ command: TimerCommand) async -> TimerActionResult {
        await queue.withTimerCommand { [self] in
            await applyTimerCommand(command)
        } ?? .busy
    }

    private func applyTimerCommand(_ command: TimerCommand) async -> TimerActionResult {
        guard let credentials = activeCredentials, credentialStore.load() == credentials else { return .unavailable }
        guard queue.authorize(owner: SharedStore.owner(for: credentials)) else { return .queueHeld }
        reloadQueueFromDisk()
        let sharedSnapshot = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
        let target: Int
        switch command {
        case .startLast:
            let sharedTimer = sharedSnapshot.owner == SharedStore.owner(for: credentials) ? sharedSnapshot.running : nil
            guard running == nil, sharedTimer == nil else { return .alreadyRunning }
            guard let ws = workspaceId else { return .unavailable }
            guard let last = entries.first(where: { !$0.isRunning && !$0.isDeleted }) else { return .noPreviousEntry }
            let draft = timerDraft(from: last)
            guard let projectId = requireTimerProject(draft) else { return .projectRequired }
            guard let started = startTimer(draft, workspaceId: ws, projectId: projectId, at: nil) else { return .saveFailed }
            target = started.id
        case .stop:
            guard let current = running else { return .noRunningTimer }
            guard stopCurrentTimer(at: nil) else { return .saveFailed }
            target = current.id
        }
        await refresh()
        guard credentialStore.load() == credentials else { return .unavailable }
        return TimerActions.result(command, target: target, queue: queue, blocked: hasBlockedQueue)
    }

    @discardableResult
    func continueEntry(_ e: TTTimeEntry) -> TTTimeEntry? {
        startTimer(timerDraft(from: e))
    }

    private func timerDraft(from entry: TTTimeEntry) -> EntryDraft {
        EntryDraft(description: entry.description, projectId: entry.projectId, tagIds: entry.tagIds, billable: entry.billable)
    }

    func startFavorite(_ f: TTFavorite) {
        startTimer(EntryDraft(description: f.description ?? "", projectId: f.projectId, tagIds: f.tagIds ?? [], billable: f.billable ?? false))
    }

    @discardableResult
    func stopTimer(at: Date? = nil) -> Bool {
        localTimerCommand { stopCurrentTimer(at: at) } ?? false
    }

    private func stopCurrentTimer(at: Date?) -> Bool {
        guard let r = running else { return false }
        let when = at ?? clock()
        let stop = max(when, r.start.addingTimeInterval(1))
        guard saveOperations([.stop(id: r.id, workspaceId: r.workspaceId, at: stop)], now: when) else {
            message = TimerActions.saveFailureMessage
            return false
        }
        stopLocally(r, at: stop)
        queued()
        return true
    }

    private func stopLocally(_ r: TTTimeEntry, at: Date) {
        guard let i = entries.firstIndex(where: { $0.id == r.id }) else { return }
        entries[i] = EntryPatch(stop: max(at, r.start.addingTimeInterval(1))).apply(to: entries[i])
    }

    @discardableResult
    func createEntry(_ new: NewEntry) -> Bool {
        guard let ws = workspaceId, canRecord(new.projectId, in: ws) else { return false }
        guard let temp = queue.reserveTempId() else {
            message = "Couldn’t save the time entry on this device. Try again."
            return false
        }
        var n = new; n.workspaceId = ws
        guard saveEntryChange(.create(tempId: temp, entry: n)) else { return false }
        entries.insert(TTTimeEntry(id: temp, workspaceId: ws, projectId: n.projectId, billable: n.billable, start: n.start,
                                   stop: n.stop, description: n.description, tagIds: n.tagIds, userId: user?.id), at: 0)
        entries.sort { $0.start > $1.start }
        queued()
        return true
    }

    @discardableResult
    func updateEntry(_ e: TTTimeEntry, patch: EntryPatch) -> Bool {
        guard !patch.isEmpty else { return true }
        guard let i = entries.firstIndex(where: { $0.id == e.id }),
              entries[i].projectId == nil || !patch.clearProject,
              patch.projectId.map({ canRecord($0, in: e.workspaceId) }) ?? true else { return false }
        // `_base` = what the server had for the fields we change, so a newer remote edit of another field survives.
        let withBase = e.isLocalOnly ? patch : patch.recordingBase(from: entries[i])
        guard saveEntryChange(.update(id: e.id, workspaceId: e.workspaceId, patch: withBase)) else { return false }
        entries[i] = patch.apply(to: entries[i])
        entries.sort { $0.start > $1.start }
        queued()
        return true
    }

    @discardableResult
    func deleteEntry(_ e: TTTimeEntry) -> Bool {
        guard saveEntryChange(.delete(id: e.id, workspaceId: e.workspaceId)) else { return false }
        entries.removeAll { $0.id == e.id }
        queued()
        return true
    }

    private func saveEntryChange(_ operation: QueuedOperation) -> Bool {
        if saveOperations([operation], now: clock()) { return true }
        message = "The time entry change could not be saved on this device."
        return false
    }

    private func saveOperations(_ operations: [QueuedOperation], now: Date) -> Bool {
        guard queueAuthorized, let credentials = activeCredentials else { return false }
        return queue.saveOperations(operations, now: now, when: { self.credentialStore.load() == credentials })
    }

    // MARK: favourites

    func toggleFavorite(for e: TTTimeEntry) async {
        guard let client, let ws = workspaceId else { return }
        let generation = connectionGeneration
        do {
            if let f = favorite(matching: e) { try await client.removeFavorite(id: f.favoriteId) }
            else { try await client.addFavorite(workspaceId: ws, from: e) }
            let response = try await client.favorites()
            guard generation == connectionGeneration else { return }
            favorites = response
            saveCache()
        } catch {
            guard generation == connectionGeneration else { return }
            message = (error as? LocalizedError)?.errorDescription ?? "Couldn't update favourites while offline."
        }
    }

    func favorite(matching e: TTTimeEntry) -> TTFavorite? {
        favorites.first { $0.description == e.description && $0.projectId == e.projectId }
    }

    // MARK: preferences (reminders live on the server so the Mac app shares them)

    func savePreferences(_ changes: PreferencesDict) async {
        guard let client else { return }
        let generation = connectionGeneration
        for (k, v) in changes { prefs[k] = v }
        do {
            let response = try await client.savePreferences(changes)
            guard generation == connectionGeneration else { return }
            prefs = response
        } catch {
            guard generation == connectionGeneration else { return }
            message = "Couldn't save settings: \(error.localizedDescription)"
        }
        publishDerived()
    }

    // MARK: derived state: widgets, Live Activity, notifications, cache

    func publishDerived() {
        entries.sort { $0.start > $1.start }
        let now = clock()
        let previous = SharedStore.load(defaults: defaults, queueURL: queue.fileURL)
        guard activeCredentials == credentialStore.load() else { return }
        let account = activeCredentials.map(SharedStore.owner(for:))
        var snap = previous.owner == account ? previous : .empty
        snap.owner = account
        snap.userId = user?.id
        snap.connected = client != nil
        let day = Calendar.current.startOfDay(for: now)
        snap.dayStart = day
        snap.completedToday = EntryGrouping.total(on: now, entries: entries.filter { !$0.isRunning }, now: now)
        if let r = running {
            let p = project(r.projectId)
            snap.running = .init(id: r.id, workspaceId: r.workspaceId, description: r.description,
                                 projectName: p?.name, projectColor: p?.color, start: r.start)
        } else if hasRefreshedEntries || !queue.isEmpty { snap.running = nil }
        if let l = entries.first(where: { !$0.isRunning && !$0.isDeleted }) ?? running {
            let p = project(l.projectId)
            snap.last = .init(workspaceId: l.workspaceId, description: l.description, projectId: l.projectId,
                              projectName: p?.name, projectColor: p?.color, tagIds: l.tagIds, billable: l.billable,
                              canRestart: canRecord(l.projectId, in: l.workspaceId) && l.tagIds.allSatisfy { id in
                                  tags.contains { $0.id == id && ($0.workspaceId == nil || $0.workspaceId == l.workspaceId) }
                              })
        }
        snap.updatedAt = now
        if client == nil { snap = TimerSnapshot() }
        if snap != previous {
            SharedStore.save(snap, defaults: defaults, queueURL: queue.fileURL)
            WidgetCenter.shared.reloadAllTimelines()
        }
        activities.sync(running: client == nil ? nil : snap.running)
        saveCache()
        if trackedRunning != (running != nil) {
            trackedRunning = running != nil
            Task { await planTrackReminders() }
        }
    }

    func planTrackReminders() async {
        let plan = NotificationPlanner.trackReminders(schedule: TrackReminderSchedule(preferences: prefs), now: clock(),
                                                      timerRunning: running != nil)
        await notifier.replaceTrackReminders(client == nil ? [] : plan)
    }

    private func planLeaveReminders() async {
        await planTrackReminders()
        guard let status = reminderStatus else { return }
        guard status.state == .due else { await notifier.removeLeaveReminders(); return }
        var notified = Set(defaults.stringArray(forKey: "leaveNotified") ?? [])
        let plan = NotificationPlanner.leaveReminders(status: status, now: clock(), notified: notified)
        guard !plan.isEmpty else { return }
        await notifier.addLeaveReminders(plan)
        plan.forEach { notified.insert(String($0.id.dropFirst(NotificationPlanner.leavePrefix.count))) }
        defaults.set(Array(notified.suffix(40)), forKey: "leaveNotified")
    }

    private func saveCache() {
        guard let cacheURL, let credentials = activeCredentials, credentialStore.load() == credentials else { return }
        let c = CachedState(owner: SharedStore.owner(for: credentials), user: user, workspaceId: workspaceId,
                            entries: Array(entries.filter { !$0.isLocalOnly }.prefix(600)), projects: projects,
                            clients: clients, tags: tags, favorites: favorites, prefs: prefs, webBaseURL: webBaseURL)
        if let data = try? JSONEncoder().encode(c) { try? data.write(to: cacheURL, options: .atomic) }
    }

    private func loadCache() {
        guard let cacheURL, let data = try? Data(contentsOf: cacheURL),
              let c = try? JSONDecoder().decode(CachedState.self, from: data),
              let credentials = credentialStore.load(), c.owner == SharedStore.owner(for: credentials) else { return }
        user = c.user; workspaceId = c.workspaceId; entries = c.entries; projects = c.projects
        clients = c.clients; tags = c.tags; favorites = c.favorites; prefs = c.prefs; webBaseURL = c.webBaseURL
    }
}
