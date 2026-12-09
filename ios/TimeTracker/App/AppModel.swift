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

    let credentialStore: CredentialStore
    private(set) var queue: OfflineQueue
    private let transport: HTTPTransport
    let defaults: UserDefaults
    private let notifier: NotificationScheduling
    private let activities: ActivityManaging
    private let cacheURL: URL?
    private let clock: () -> Date
    private var client: APIClient?
    private var refreshTask: Task<Void, Never>?
    private var resyncRequested = false
    private var flushing = false
    private var lastSince = 0
    private var streamTask: Task<Void, Never>?
    private(set) var loadedFloor: Date
    private let reachability = Reachability()
    private var trackedRunning: Bool?

    init(credentials: CredentialStore = KeychainCredentialStore(),
         transport: HTTPTransport = URLSessionTransport(),
         queue: OfflineQueue = OfflineQueue(fileURL: AppGroup.queueURL),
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
        pendingCount = queue.count
        loadCache()
        if let c = credentials.load() {
            client = APIClient(baseURL: c.baseURL, token: c.token, transport: transport)
            serverURL = c.baseURL
            syncState = pendingCount > 0 ? .offline : .synced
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
            guard let self else { return }
            switch cmd {
            case .stop: self.stopTimer()
            case .startLast: self.startLast()
            }
            await self.refresh()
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
        let candidate = APIClient(baseURL: baseURL, token: token, transport: transport)
        let session = try await candidate.session()
        guard credentialStore.save(Credentials(baseURL: baseURL, token: token)) else {
            throw APIError.http(status: 0, message: "Couldn't save the token to the Keychain.")
        }
        resetData()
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
        stopStreaming()
        credentialStore.clear()
        client = nil
        resetData()
        serverURL = nil
        syncState = .notConnected
        needsReconnect = false
        Task { await notifier.removeAll() }
        publishDerived()
    }

    private func resetData() {
        queue.clear(); pendingCount = 0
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
        guard let client else { return }
        syncState = .syncing
        if !queue.isEmpty, !(await flush()) { return }
        let started = clock()
        let from = loadedFloor
        do {
            async let session = client.session()
            async let projects = client.projects()
            async let clients = client.clients()
            async let tags = client.tags()
            async let fetched = client.entries(from: from, to: started.addingTimeInterval(86400))
            async let current = client.currentEntry()
            let (s, p, c, t, f, cur) = try await (session, projects, clients, tags, fetched, current)
            user = s.user
            workspaceId = s.user.defaultWorkspaceId ?? s.workspaces.first?.id
            webBaseURL = s.webBaseUrl.flatMap(URL.init(string:)) ?? webBaseURL
            self.projects = p; self.clients = c; self.tags = t
            mergeFetched(f + (cur.map { [$0] } ?? []), from: from)
            lastSince = Int(started.timeIntervalSince1970) - 5
            favorites = (try? await client.favorites()) ?? favorites
            prefs = (try? await client.preferences()) ?? prefs
            reminderStatus = try? await client.reminderStatus()
            syncState = .synced
            needsReconnect = false
        } catch {
            handle(error)
        }
        publishDerived()
        await planLeaveReminders()
    }

    /// Loads an older range (week view navigation) without disturbing newer data.
    func loadRange(from: Date, to: Date) async {
        guard let client, from < loadedFloor else { return }
        do {
            let f = try await client.entries(from: from, to: to)
            loadedFloor = Calendar.current.startOfDay(for: from)
            mergeFetched(f, from: from, replaceNewer: false)
            publishDerived()
        } catch { handle(error) }
    }

    private func mergeFetched(_ fetched: [TTTimeEntry], from: Date, replaceNewer: Bool = true) {
        var byId: [Int: TTTimeEntry] = [:]
        // Local placeholders survive only while their create is still waiting in the queue.
        let unsent = Set(queue.pending.compactMap { item -> Int? in if case .create(let t, _) = item.op { return t }; return nil })
        for e in entries where e.isLocalOnly ? unsent.contains(e.id) : (replaceNewer ? e.start < from : true) { byId[e.id] = e }
        for e in fetched where !e.isDeleted { byId[e.id] = e }
        // An entry that ran in the fetched window but is no longer reported (deleted elsewhere) disappears.
        entries = byId.values.sorted { $0.start > $1.start }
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
        guard let client else { return false }
        guard !flushing else { return queue.isEmpty }
        flushing = true
        defer { flushing = false }
        let outcome = await queue.replay(using: APIQueueExecutor(client: client))
        pendingCount = queue.count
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
        queue.dropFirst()
        pendingCount = queue.count
        Task { await refresh() }
    }

    func reloadQueueFromDisk() {
        guard let url = queue.fileURL, !flushing else { return }
        queue = OfflineQueue(fileURL: url)
        pendingCount = queue.count
    }

    private func queued() {
        pendingCount = queue.count
        publishDerived()
        Task { await refresh() }
    }

    // MARK: live updates (SSE)

    func startStreaming() {
        guard streamTask == nil, client != nil else { return }
        streamTask = Task { [weak self] in await self?.streamLoop() }
    }

    func stopStreaming() { streamTask?.cancel(); streamTask = nil }

    private func streamLoop() async {
        var backoff = 2.0
        while !Task.isCancelled {
            guard let client else { return }
            do {
                for try await batch in client.streamEntries(since: lastSince) {
                    backoff = 2
                    lastSince = Int(clock().timeIntervalSince1970) - 2
                    applyRemote(batch)
                }
            } catch APIError.unauthorized {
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
        guard let ws = workspaceId else { return nil }
        let now = start ?? clock()
        if let r = running { stopLocally(r, at: now) }
        let temp = queue.allocateTempId()
        let new = NewEntry(workspaceId: ws, description: draft.description, projectId: draft.projectId,
                           tagIds: draft.tagIds, billable: draft.billable, start: now)
        queue.enqueue(.create(tempId: temp, entry: new))
        let e = TTTimeEntry(id: temp, workspaceId: ws, projectId: draft.projectId, billable: draft.billable, start: now,
                            description: draft.description, tagIds: draft.tagIds, userId: user?.id)
        entries.insert(e, at: 0)
        queued()
        return e
    }

    func startLast() {
        guard running == nil, let l = entries.first(where: { !$0.isRunning && !$0.isDeleted }) else { return }
        continueEntry(l)
    }

    func continueEntry(_ e: TTTimeEntry) {
        startTimer(EntryDraft(description: e.description, projectId: e.projectId, tagIds: e.tagIds, billable: e.billable))
    }

    func startFavorite(_ f: TTFavorite) {
        startTimer(EntryDraft(description: f.description ?? "", projectId: f.projectId, tagIds: f.tagIds ?? [], billable: f.billable ?? false))
    }

    func stopTimer(at: Date? = nil) {
        guard let r = running else { return }
        let when = at ?? clock()
        stopLocally(r, at: when)
        queue.enqueue(.stop(id: r.id, workspaceId: r.workspaceId, at: when))
        queued()
    }

    private func stopLocally(_ r: TTTimeEntry, at: Date) {
        guard let i = entries.firstIndex(where: { $0.id == r.id }) else { return }
        entries[i] = EntryPatch(stop: max(at, r.start.addingTimeInterval(1))).apply(to: entries[i])
    }

    func createEntry(_ new: NewEntry) {
        guard let ws = workspaceId else { return }
        let temp = queue.allocateTempId()
        var n = new; n.workspaceId = ws
        queue.enqueue(.create(tempId: temp, entry: n))
        entries.insert(TTTimeEntry(id: temp, workspaceId: ws, projectId: n.projectId, billable: n.billable, start: n.start,
                                   stop: n.stop, description: n.description, tagIds: n.tagIds, userId: user?.id), at: 0)
        entries.sort { $0.start > $1.start }
        queued()
    }

    func updateEntry(_ e: TTTimeEntry, patch: EntryPatch) {
        guard !patch.isEmpty, let i = entries.firstIndex(where: { $0.id == e.id }) else { return }
        // `_base` = what the server had for the fields we change, so a newer remote edit of another field survives.
        let withBase = e.isLocalOnly ? patch : patch.recordingBase(from: entries[i])
        entries[i] = patch.apply(to: entries[i])
        entries.sort { $0.start > $1.start }
        queue.enqueue(.update(id: e.id, workspaceId: e.workspaceId, patch: withBase))
        queued()
    }

    func deleteEntry(_ e: TTTimeEntry) {
        entries.removeAll { $0.id == e.id }
        queue.enqueue(.delete(id: e.id, workspaceId: e.workspaceId))
        queued()
    }

    // MARK: favourites

    func toggleFavorite(for e: TTTimeEntry) async {
        guard let client, let ws = workspaceId else { return }
        do {
            if let f = favorite(matching: e) { try await client.removeFavorite(id: f.favoriteId) }
            else { try await client.addFavorite(workspaceId: ws, from: e) }
            favorites = try await client.favorites()
            saveCache()
        } catch { message = (error as? LocalizedError)?.errorDescription ?? "Couldn't update favourites while offline." }
    }

    func favorite(matching e: TTTimeEntry) -> TTFavorite? {
        favorites.first { $0.description == e.description && $0.projectId == e.projectId }
    }

    // MARK: preferences (reminders live on the server so the Mac app shares them)

    func savePreferences(_ changes: PreferencesDict) async {
        guard let client else { return }
        for (k, v) in changes { prefs[k] = v }
        do { prefs = try await client.savePreferences(changes) } catch { message = "Couldn't save settings: \(error.localizedDescription)" }
        publishDerived()
    }

    // MARK: derived state: widgets, Live Activity, notifications, cache

    func publishDerived() {
        entries.sort { $0.start > $1.start }
        let now = clock()
        var snap = SharedStore.load(defaults: defaults)
        snap.connected = client != nil
        let day = Calendar.current.startOfDay(for: now)
        snap.dayStart = day
        snap.completedToday = EntryGrouping.total(on: now, entries: entries.filter { !$0.isRunning }, now: now)
        if let r = running {
            let p = project(r.projectId)
            snap.running = .init(id: r.id, workspaceId: r.workspaceId, description: r.description,
                                 projectName: p?.name, projectColor: p?.color, start: r.start)
        } else { snap.running = nil }
        if let l = entries.first(where: { !$0.isRunning && !$0.isDeleted }) ?? running {
            let p = project(l.projectId)
            snap.last = .init(workspaceId: l.workspaceId, description: l.description, projectId: l.projectId,
                              projectName: p?.name, projectColor: p?.color, tagIds: l.tagIds, billable: l.billable)
        }
        snap.updatedAt = now
        if client == nil { snap = TimerSnapshot() }
        if snap != SharedStore.load(defaults: defaults) {
            SharedStore.save(snap, defaults: defaults)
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
        guard let cacheURL else { return }
        let c = CachedState(user: user, workspaceId: workspaceId,
                            entries: Array(entries.filter { !$0.isLocalOnly }.prefix(600)), projects: projects,
                            clients: clients, tags: tags, favorites: favorites, prefs: prefs, webBaseURL: webBaseURL)
        if let data = try? JSONEncoder().encode(c) { try? data.write(to: cacheURL, options: .atomic) }
    }

    private func loadCache() {
        guard let cacheURL, let data = try? Data(contentsOf: cacheURL),
              let c = try? JSONDecoder().decode(CachedState.self, from: data) else { return }
        user = c.user; workspaceId = c.workspaceId; entries = c.entries; projects = c.projects
        clients = c.clients; tags = c.tags; favorites = c.favorites; prefs = c.prefs; webBaseURL = c.webBaseURL
        // Re-apply unsent local changes (new entries) to the cached list.
        for item in queue.pending {
            if case .create(let temp, let n) = item.op {
                entries.append(TTTimeEntry(id: temp, workspaceId: n.workspaceId, projectId: n.projectId, billable: n.billable,
                                           start: n.start, stop: n.stop, description: n.description, tagIds: n.tagIds))
            }
        }
    }
}
