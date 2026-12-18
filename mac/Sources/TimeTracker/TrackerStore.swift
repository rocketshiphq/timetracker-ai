import AppKit
import CryptoKit
import Darwin
import Foundation
import SwiftUI
import TimeTrackerCore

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

struct DraftEntry {
    var description = ""
    var projectId: Int?
    var tagIds: [Int] = []
}

@MainActor
final class TrackerStore: ObservableObject {
    static let projectRequiredMessage = "Not recorded. Choose a project and try again."
    @Published var timerDraft = DraftEntry()
    @Published var timerProjectRequired = false
    var showTimerDraft: (() -> Void)?
    @Published private(set) var user: TTUser?
    @Published private(set) var workspaceId: Int?
    @Published private(set) var entries: [TTTimeEntry] = []
    private var historyEntries: [TTTimeEntry] { Totals.withoutImportMirrors(entries) }
    @Published private(set) var projects: [TTProject] = []
    @Published private(set) var clients: [TTClient] = []
    @Published private(set) var tags: [TTTag] = []
    @Published private(set) var favorites: [TTFavorite] = []
    @Published private(set) var syncState: SyncState = .notConnected
    @Published private(set) var pendingCount = 0
    @Published private(set) var reminderStatus: ReminderStatus?
    @Published private(set) var invitations: [EntryInvitation] = []
    @Published private(set) var goals: [Goal] = []
    /// Set by the app shell while the menu bar window is visible (enables the live stream).
    var popoverOpen = false { didSet { updateStream() } }
    private var streamTask: Task<Void, Never>?
    /// Entries as the server last reported them (for `_base` on offline edits).
    private var serverSeen: [Int: TTTimeEntry] = [:]
    private func noteServer(_ list: [TTTimeEntry]) { for e in list { serverSeen[e.id] = e.isDeleted ? nil : e } }
    @Published private(set) var webBaseURL: URL?
    @Published private(set) var isReachable = true
    /// Shown when the token was rejected.
    @Published private(set) var needsReconnect = false
    @Published private(set) var hasLegacyOfflineChanges = false

    let settings: AppSettings
    private let desktopLease: Int32?
    private var queue = OfflineQueue()
    private var accountDirectory: URL?
    private var workspaceIDs = Set<Int>()
    @Published private(set) var accountGeneration = UUID()
    private var client: APIClient?
    private var pollTask: Task<Void, Never>?
    private var flushing = false
    private var stopping = Set<Int>()
    private var lastSince: Int?
    private var lastWindow: DateInterval?
    private var localCalendar: Calendar { .autoupdatingCurrent }
    private let reachability = Reachability()
    private var prefPushTask: Task<Void, Never>?
    private var pendingPrefPush: PreferencesDict = [:]
    var onEntriesChanged: (() -> Void)?

    static var supportDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("Time Tracker", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    init(settings: AppSettings) {
        self.settings = settings
        desktopLease = Self.acquireDesktopLease()
        guard desktopLease != nil else {
            syncState = .failed("Time Tracker is already open, or its local folder could not be locked.")
            return
        }
        let legacy = OfflineQueue(fileURL: Self.supportDirectory.appendingPathComponent("offline-queue.json"))
        hasLegacyOfflineChanges = !legacy.isEmpty || legacy.unreadable
        settings.onSyncedChange = { [weak self] changed in self?.pushPreferences(changed) }
        reachability.onChange = { [weak self] ok in
            guard let self else { return }
            self.isReachable = ok
            if ok { self.pollNow() } else if self.client != nil { self.syncState = .offline }
        }
        reachability.start()
        if let token = Keychain.read(), let base = URL(string: settings.data.serverURL), !settings.data.serverURL.isEmpty {
            let saved = APIClient(baseURL: base, token: token)
            client = saved
            if let data = try? Data(contentsOf: Self.bindingURL(saved)),
               let id = try? JSONDecoder().decode(Int.self, from: data), id > 0 {
                selectAccount(saved, userId: id)
            }
            syncState = .syncing
            startPolling()
        }
    }

    deinit {
        if let desktopLease { close(desktopLease) }
    }

    private static func acquireDesktopLease() -> Int32? {
        let path = supportDirectory.appendingPathComponent("desktop.lock").path
        let file = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard file >= 0 else { return nil }
        guard flock(file, LOCK_EX | LOCK_NB) == 0 else { close(file); return nil }
        return file
    }

    var isConnected: Bool { client != nil }
    var baseURL: URL? { client?.baseURL }
    var current: TTTimeEntry? { entries.first(where: { $0.isRunning }) }
    var activeTimers: [TTTimeEntry] { entries.filter(\.isRunning) }
    var latestStopped: TTTimeEntry? { historyEntries.first(where: { !$0.isRunning }) }

    // MARK: connection

    @discardableResult
    func connect(token: String, base: URL, canConnect: () -> Bool = { true }) async throws -> Bool {
        guard desktopLease != nil else { throw APIError.network("Open the existing Time Tracker app to connect.") }
        let c = APIClient(baseURL: base, token: token)
        let session = try await c.session()
        guard canConnect() else { return false }
        guard !flushing else { throw APIError.network("Wait for the current offline sync before reconnecting.") }
        guard Keychain.write(token) else { throw APIError.network("Could not save the token in the Keychain") }
        settings.data.serverURL = base.absoluteString
        pollTask?.cancel(); pollTask = nil
        streamTask?.cancel(); streamTask = nil
        client = c
        acceptSession(session, client: c)
        if let w = session.webBaseUrl, let u = URL(string: w), !w.isEmpty { webBaseURL = u }
        needsReconnect = false
        syncState = .syncing
        await refreshAll()
        startPolling()
        return true
    }

    func disconnect() {
        guard desktopLease != nil else { return }
        guard !flushing else { syncState = .failed("Wait for the current offline sync before disconnecting."); return }
        pollTask?.cancel(); pollTask = nil
        Keychain.delete()
        lastSince = nil; lastWindow = nil; serverSeen = [:]
        client = nil
        resetAccount()
        streamTask?.cancel(); streamTask = nil
        syncState = .notConnected
    }

    // MARK: refresh & polling

    func refreshAll() async {
        guard let client else { return }
        do {
            if lastSince == nil || user == nil || workspaceId == nil {
                let s = try await client.session()
                guard matches(client), !Task.isCancelled else { return }
                acceptSession(s, client: client)
                if let w = s.webBaseUrl, !w.isEmpty { webBaseURL = URL(string: w) }
            }
            await flushQueue()
            guard matches(client), !Task.isCancelled else { return }
            async let p = try? client.projects()
            async let c = try? client.clients()
            async let t = try? client.tags()
            async let f = try? client.favorites()
            async let prefs = try? client.preferences()
            try await fetchEntriesWindow()
            guard matches(client), !Task.isCancelled else { return }
            markSynced()
            saveSnapshot()
            let (pp, cc, tt, ff, pr) = await (p, c, t, f, prefs)
            try Task.checkCancellation()
            guard matches(client) else { return }
            if let pp { projects = pp }
            if let cc { clients = cc }
            if let tt { tags = tt }
            if let ff { favorites = ff }
            if let pr { settings.applyServer(pr) }
            let reminder = try? await client.reminderStatus()
            guard matches(client) else { return }
            reminderStatus = reminder
            await refreshExtras()
            guard matches(client), !Task.isCancelled else { return }
            markSynced()
            saveSnapshot()
        } catch { if matches(client), !Task.isCancelled { handle(error) } }
    }

    /// Goal progress and pending shared-entry invitations (best effort; older servers may lack them).
    func refreshExtras() async {
        guard let client else { return }
        if let g = try? await client.goals(), matches(client) { goals = g }
        if let i = try? await client.entryInvitations(), matches(client) { invitations = i }
    }

    private func matches(_ client: APIClient) -> Bool {
        self.client?.token == client.token && self.client?.baseURL == client.baseURL
    }

    func respond(to invitation: EntryInvitation, accept: Bool) {
        guard let client else { return }
        invitations.removeAll { $0.id == invitation.id }
        Task {
            do { try await client.respondToInvitation(id: invitation.id, accept: accept); try? await fetchEntriesWindow(); await refreshExtras() }
            catch { handle(error); await refreshExtras() }
        }
    }

    /// Keep eight prior calendar days, today, and tomorrow for already scheduled entries.
    private func entryWindow(at now: Date) -> DateInterval {
        let calendar = localCalendar
        let today = calendar.startOfDay(for: now)
        let start = calendar.date(byAdding: .day, value: -8, to: today)!
        let end = calendar.date(byAdding: .day, value: 2, to: today)!
        return DateInterval(start: start, end: end)
    }

    private func fetchEntriesWindow() async throws {
        guard let client else { return }
        let now = Date()
        let started = Int(now.timeIntervalSince1970) - 5
        let window = entryWindow(at: now)
        async let list = client.entries(from: window.start, to: window.end)
        async let active = client.runningEntries()
        let (rows, running) = try await (list, active)
        try Task.checkCancellation()
        guard queue.isEmpty, self.client?.token == client.token, self.client?.baseURL == client.baseURL else { return }
        let completed = rows.filter { !$0.isRunning }
        let all = Totals.merge([], with: completed + running)
        serverSeen = [:]
        noteServer(all)
        entries = all
        lastSince = started
        lastWindow = window
        entriesChanged()
    }

    // MARK: live stream (SSE) while the window is open or a timer runs; polling stays as the fallback

    func updateStream() {
        let wanted = lastSince != nil && client != nil && (popoverOpen || current != nil)
        if wanted, streamTask == nil {
            streamTask = Task { [weak self] in
                var backoff: UInt64 = 2
                while !Task.isCancelled {
                    guard let self, let client = self.client, let since = self.lastSince else { return }
                    do {
                        for try await changed in client.streamEntries(since: since) {
                            backoff = 2
                            guard !Task.isCancelled else { return }
                            self.applyStreamed(changed)
                        }
                    } catch { /* fall back to polling and retry */ }
                    if Task.isCancelled { return }
                    try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                    backoff = min(backoff * 2, 60)
                }
            }
        } else if !wanted, let t = streamTask { t.cancel(); streamTask = nil }
    }

    private func applyStreamed(_ changed: [TTTimeEntry]) {
        let window = entryWindow(at: Date())
        let changed = changed.filter { shouldKeep($0, in: window) || serverSeen[$0.id] != nil }
        noteServer(changed)
        guard queue.isEmpty else { return }
        let merged = Totals.merge(entries, with: changed).filter { shouldKeep($0, in: window) }
        if merged != entries { entries = merged; entriesChanged(); saveSnapshot() }
        markSynced()
    }

    func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.pollOnce()
                let interval: UInt64 = self.current != nil ? 15 : 60
                try? await Task.sleep(nanoseconds: interval * 1_000_000_000)
            }
        }
    }

    /// Immediate poll (wake, reachability change, popover open); restarts the cadence.
    func pollNow() { if client != nil { startPolling() } }

    func pollOnce() async {
        guard let client else { return }
        if !queue.isEmpty { await flushQueue(); if !queue.isEmpty { return } }
        guard let since = lastSince else {
            await refreshAll()
            return
        }
        let now = Date()
        let window = entryWindow(at: now)
        let started = Int(now.timeIntervalSince1970) - 5
        do {
            if lastWindow != window {
                try await fetchEntriesWindow()
                markSynced()
                saveSnapshot()
                return
            }
            let running = try await client.runningEntries()
            let changes = try await client.entriesChanged(since: since)
            var updates = running + changes.filter { shouldKeep($0, in: window) || serverSeen[$0.id] != nil }
            let reportedIds = Set(updates.map(\.id))
            let missing = activeTimers.filter { !$0.isLocalOnly && !reportedIds.contains($0.id) }
            var removed = Set<Int>()
            for entry in missing {
                // Recover the actual stop time when the incremental response omitted a formerly running entry.
                do { updates.append(try await client.entry(id: entry.id)) }
                catch APIError.http(404, _) { removed.insert(entry.id) }
            }
            try Task.checkCancellation()
            guard queue.isEmpty, self.client?.token == client.token, self.client?.baseURL == client.baseURL else { return }
            noteServer(updates)
            for id in removed { serverSeen[id] = nil }
            let merged = Totals.merge(entries, with: updates).filter { !removed.contains($0.id) && shouldKeep($0, in: window) }
            if merged != entries { entries = merged; entriesChanged() }
            lastSince = started
            markSynced()
            saveSnapshot()
            if pollCounter % 10 == 0 { reminderStatus = try? await client.reminderStatus() }
            if pollCounter % 4 == 0 { await refreshExtras() }
            pollCounter += 1
        } catch { if !Task.isCancelled { handle(error) } }
    }

    private func shouldKeep(_ entry: TTTimeEntry, in window: DateInterval) -> Bool {
        entry.isRunning || (entry.start < window.end && (entry.stop ?? .distantFuture) > window.start)
    }

    private var pollCounter = 0

    private func markSynced() {
        needsReconnect = false
        if queue.unreadable { syncState = .failed("The offline queue could not be read. Its file is still saved on this Mac.") }
        else if queue.isEmpty { syncState = .synced }
        else if queue.lastError == nil { syncState = .syncing }
        pendingCount = queue.count
    }

    private func handle(_ error: Error) {
        let e = (error as? APIError) ?? .network(error.localizedDescription)
        switch e {
        case .unauthorized: needsReconnect = true; syncState = .failed(e.localizedDescription)
        case .network, .notConfigured: syncState = .offline
        default: syncState = e.isTransient ? .offline : .failed(e.localizedDescription)
        }
    }

    // MARK: queue

    func flushQueue() async {
        guard let client, !flushing, !queue.isEmpty else { return }
        flushing = true
        defer { flushing = false }
        syncState = .syncing
        let session: TTSession
        do {
            session = try await client.session()
            guard matches(client) else { return }
            acceptSession(session, client: client)
        } catch {
            if matches(client) { handle(error) }
            return
        }
        let currentQueue = queue
        let executor = APIQueueExecutor(client: client, replayUserId: session.user.id)
        let outcome = await queue.replay(using: executor, workspaces: workspaceIDs,
                                         onCreated: { [weak self] temp, created in
            Task { @MainActor in
                guard let self, self.queue === currentQueue else { return }
                self.replaceTemp(temp, with: created)
            }
        })
        guard matches(client), queue === currentQueue else { return }
        restorePendingEntries()
        pendingCount = queue.count
        switch outcome {
        case .empty: break
        case .synced:
            syncState = .synced
            try? await fetchEntriesWindow()
            saveSnapshot()
        case .offline: syncState = .offline
        case .failed(let message, _):
            needsReconnect = message == APIError.unauthorized.localizedDescription
            syncState = .failed(message)
        }
        saveSnapshot()
    }

    /// Retry after a failure, or drop the blocking operation when `discard` is true.
    func retrySync(discarding operation: UUID? = nil) {
        if let operation {
            guard !flushing, queue.dropFirst(expectedId: operation, discardDependent: true) else { return }
            restorePendingEntries(from: Array(serverSeen.values))
            pendingCount = queue.count
            entriesChanged()
            saveSnapshot()
        }
        Task { await flushQueue(); await pollOnce() }
    }

    var pendingSyncMessage: String? { queue.lastError }
    var blockedOperation: UUID? {
        guard case .failed = syncState, queue.lastError != nil, !needsReconnect else { return nil }
        return queue.pending.first?.id
    }

    private func scheduleFlush() {
        pendingCount = queue.count
        saveSnapshot()
        Task { await flushQueue() }
    }

    private func replaceTemp(_ temp: Int, with created: TTTimeEntry) {
        noteServer([created])
        if let i = entries.firstIndex(where: { $0.id == temp }), !entries.contains(where: { $0.id == created.id }) {
            // A stop or edit can already be queued for this timer while its create is in flight.
            entries[i].id = created.id
        } else {
            entries.removeAll { $0.id == temp }
        }
    }

    // MARK: actions (optimistic local change + queued remote change)

    func canRecord(in project: TTProject, workspaceId: Int?) -> Bool {
        project.active != false && (project.workspaceId == nil || project.workspaceId == workspaceId)
    }

    private func acceptsProject(_ id: Int?, workspaceId: Int) -> Bool {
        guard let id, id > 0, let project = project(id) else { return false }
        return canRecord(in: project, workspaceId: workspaceId)
    }

    /// Creates an entry locally with a temp id and queues it. Returns the temp id.
    @discardableResult
    func createEntry(_ n: NewEntry, sync: Bool = true) -> Int? {
        guard accountDirectory != nil, workspaceIDs.contains(n.workspaceId) else {
            syncState = .failed("Connect once to confirm your workspace before recording offline.")
            return nil
        }
        guard acceptsProject(n.projectId, workspaceId: n.workspaceId) else { return nil }
        let temp = queue.allocateTempId()
        guard saveChange(.create(tempId: temp, entry: n)) else { return nil }
        let local = TTTimeEntry(id: temp, workspaceId: n.workspaceId, projectId: n.projectId, taskId: n.taskId, billable: n.billable,
                                start: n.start, stop: n.stop, description: n.description, tagIds: n.tagIds, tags: n.tags, userId: user?.id)
        entries.insert(local, at: 0)
        entries.sort { $0.start > $1.start }
        entriesChanged()
        if sync { scheduleFlush() }
        else { pendingCount = queue.count; saveSnapshot() }
        return temp
    }

    @discardableResult
    func startTimer(_ draft: DraftEntry = DraftEntry(), at start: Date = Date(), billable: Bool = true) -> Int? {
        guard let ws = workspaceId else {
            syncState = .failed("Connect once to confirm your workspace before recording offline.")
            return nil
        }
        var d = draft
        if d.projectId == nil, let p = settings.data.defaultProjectId, projects.contains(where: { $0.id == p }) { d.projectId = p }
        guard acceptsProject(d.projectId, workspaceId: ws) else {
            timerDraft = d
            timerProjectRequired = true
            showTimerDraft?()
            return nil
        }
        timerProjectRequired = false
        return createEntry(NewEntry(workspaceId: ws, description: d.description, projectId: d.projectId, tagIds: d.tagIds,
                                    billable: billable, start: start))
    }

    @discardableResult
    func startFrom(_ e: TTTimeEntry) -> Int? {
        startTimer(DraftEntry(description: e.description, projectId: e.projectId, tagIds: e.tagIds))
    }

    func startFrom(_ f: TTFavorite) {
        startTimer(DraftEntry(description: f.description ?? "", projectId: f.projectId, tagIds: f.tagIds ?? []))
    }

    @discardableResult
    func continueLatest() -> Int? { latestStopped.flatMap { startFrom($0) } }

    func activeTimer(id: Int) -> TTTimeEntry? {
        let resolved = queue.resolve(id)
        return entries.first { $0.isRunning && ($0.id == id || $0.id == resolved) }
    }

    func stopTimer(id: Int, at: Date = Date()) {
        if let entry = activeTimer(id: id) { stopLocal(entry, at: max(at, entry.start)) }
    }

    func stopCurrent(at: Date = Date()) -> Bool {
        guard let entry = current else { return false }
        return stopLocal(entry, at: max(at, entry.start))
    }

    func createTag(name: String, workspaceId: Int?) async throws -> TTTag {
        guard let client, let workspaceId = workspaceId ?? self.workspaceId else { throw APIError.notConfigured }
        let tag = try await client.createTag(workspaceId: workspaceId, name: name)
        guard self.client?.token == client.token, self.client?.baseURL == client.baseURL else {
            throw APIError.notConfigured
        }
        if !tags.contains(where: { $0.id == tag.id }) {
            tags.append(tag)
            tags.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            saveSnapshot()
        }
        return tag
    }

    func refreshTags() async {
        guard let client, let fetched = try? await client.tags(), !Task.isCancelled,
              self.client?.token == client.token, self.client?.baseURL == client.baseURL else { return }
        tags = fetched
    }

    @discardableResult
    private func stopLocal(_ e: TTTimeEntry, at: Date) -> Bool {
        guard saveChange(.stop(id: e.id, workspaceId: e.workspaceId, at: at)) else { return false }
        if let i = entries.firstIndex(where: { $0.id == e.id }) {
            entries[i].stop = at
            entries[i].duration = Int(at.timeIntervalSince(e.start))
        }
        entriesChanged()
        scheduleFlush()
        return true
    }

    @discardableResult
    func update(_ id: Int, patch: EntryPatch) -> Bool {
        if patch.isEmpty { return true }
        guard let i = entries.firstIndex(where: { $0.id == id }) else { return false }
        let e = entries[i]
        guard e.projectId == nil || !patch.clearProject else { return false }
        // Record what the server last had for the fields we send, so replay can merge per field.
        let withBase = id > 0 ? patch.recordingBase(from: serverSeen[id] ?? e) : patch
        guard saveChange(.update(id: id, workspaceId: e.workspaceId, patch: withBase)) else { return false }
        entries[i] = patch.apply(to: e)
        entries.sort { $0.start > $1.start }
        entriesChanged()
        scheduleFlush()
        return true
    }

    func delete(_ id: Int) {
        guard let e = entries.first(where: { $0.id == id }) else { return }
        guard saveChange(.delete(id: id, workspaceId: e.workspaceId)) else { return }
        entries.removeAll { $0.id == id }
        entriesChanged()
        scheduleFlush()
    }

    private func saveChange(_ operation: QueuedOperation) -> Bool {
        guard workspaceIDs.contains(operation.workspaceId) else {
            syncState = .failed("You can't record time in this workspace.")
            return false
        }
        guard accountDirectory != nil, queue.enqueue(operation) else {
            syncState = .failed("The time change was not saved on this Mac.")
            return false
        }
        return true
    }

    /// Apply the result of an idle decision (see `IdleResolver`).
    func apply(plan: [PlannedOperation]) {
        guard !plan.isEmpty, accountDirectory != nil else { return }
        var changes: [QueuedOperation] = []
        for op in plan {
            switch op {
            case .create(let entry):
                guard workspaceIDs.contains(entry.workspaceId),
                      acceptsProject(entry.projectId, workspaceId: entry.workspaceId) else {
                    Notifier.shared.post(title: "Timer still running", body: "Assign an active project before changing idle time.")
                    return
                }
                changes.append(.create(tempId: queue.allocateTempId(), entry: entry))
            case .stop(let id, let at):
                guard let entry = activeTimer(id: id), workspaceIDs.contains(entry.workspaceId) else { return }
                changes.append(.stop(id: entry.id, workspaceId: entry.workspaceId, at: at))
            case .delete(let id):
                guard let entry = activeTimer(id: id), workspaceIDs.contains(entry.workspaceId) else { return }
                changes.append(.delete(id: entry.id, workspaceId: entry.workspaceId))
            }
        }
        guard queue.enqueue(changes) else {
            syncState = .failed("The idle time changes were not saved on this Mac.")
            return
        }
        restorePendingEntries()
        entriesChanged()
        scheduleFlush()
    }

    // MARK: queries for the UI

    func project(_ id: Int?) -> TTProject? { id.flatMap { id in projects.first { $0.id == id } } }
    func clientName(_ p: TTProject) -> String? { p.clientName ?? p.clientId.flatMap { cid in clients.first { $0.id == cid }?.name } }

    func hasCachedHistory(on day: Date) -> Bool {
        let span = localCalendar.dateInterval(of: .day, for: day)!
        return span.start >= entryWindow(at: Date()).start && span.end <= entryWindow(at: Date()).end
    }

    func fetchHistory(on day: Date) async throws -> RecentEntryDay {
        let span = localCalendar.dateInterval(of: .day, for: day)!
        guard let client else { throw APIError.network("Connect Time Tracker to load past entries.") }
        let fetched = try await client.entries(from: span.start, to: span.end)
        try Task.checkCancellation()
        guard self.client?.token == client.token, self.client?.baseURL == client.baseURL else { throw CancellationError() }
        let local = entries.filter { $0.isLocalOnly }
        let rows = Totals.withoutImportMirrors(Totals.merge(fetched, with: local))
        return RecentEntryDay(day: span.start,
                              entries: Totals.overlapping(rows, from: span.start, to: span.end).sorted { $0.start > $1.start },
                              seconds: Totals.seconds(of: rows, from: span.start, to: span.end))
    }

    func entries(on day: Date) -> [TTTimeEntry] {
        let span = localCalendar.dateInterval(of: .day, for: day)!
        return Totals.overlapping(historyEntries, from: span.start, to: span.end).sorted { $0.start > $1.start }
    }

    func daySeconds(on day: Date, now: Date = Date()) -> Int {
        let span = localCalendar.dateInterval(of: .day, for: day)!
        return Totals.seconds(of: historyEntries, from: span.start, to: span.end, now: now)
    }

    func todaySeconds(now: Date = Date()) -> Int { daySeconds(on: now, now: now) }

    func weekSeconds(now: Date = Date()) -> Int {
        let span = Totals.week(containing: now, beginningOfWeek: user?.beginningOfWeek, calendar: localCalendar)
        return Totals.seconds(of: historyEntries, from: span.start, to: span.end, now: now)
    }

    func recentEntryDays(now: Date = Date(), days: Int = 7) -> [RecentEntryDay] {
        Totals.recentDays(of: historyEntries, now: now, days: days, calendar: localCalendar)
    }

    /// Most recent stop time before `date` (for "set to last stop time").
    func lastStopTime(before date: Date, excluding id: Int? = nil) -> Date? {
        entries.filter { $0.id != id }.compactMap { $0.stop }.filter { $0 <= date }.max()
    }

    func descriptionSuggestions(matching text: String, limit: Int = 6) -> [TTTimeEntry] {
        let q = text.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return [] }
        var seen = Set<String>(); var out: [TTTimeEntry] = []
        for e in historyEntries where !e.description.isEmpty && e.description.lowercased().contains(q) && e.description.lowercased() != q {
            let key = "\(e.description)|\(e.projectId ?? 0)"
            if seen.insert(key).inserted { out.append(e); if out.count == limit { break } }
        }
        return out
    }

    var webURL: URL? { webBaseURL ?? client?.baseURL }

    private func entriesChanged() { onEntriesChanged?(); updateStream() }

    // MARK: validated actions (workspace "required fields": keep the timer running / form open on a 400)

    /// Stops the running timer. Returns a message when the server refuses (for example required fields
    /// missing), in which case nothing changes locally.
    func stopTimerChecked(id: Int, at: Date = Date()) async -> String? {
        guard let cur = activeTimer(id: id), stopping.insert(cur.id).inserted else { return nil }
        defer { stopping.remove(cur.id) }
        let at = max(at, cur.start)
        let activeQueue = queue
        if let client, queue.isEmpty, !cur.isLocalOnly {
            do {
                let done = try await client.stopEntry(workspaceId: cur.workspaceId, id: cur.id, at: at)
                guard matches(client), queue === activeQueue else { return "The connected account changed. Reload your entries." }
                if let i = entries.firstIndex(where: { $0.id == cur.id }) { entries[i] = done }
                noteServer([done])
                entriesChanged(); markSynced(); saveSnapshot()
                return nil
            } catch let e as APIError {
                guard matches(client), queue === activeQueue else { return "The connected account changed. Reload your entries." }
                if let m = e.requiredFieldsMessage { return m }
                if !e.isTransient { handle(e); return e.localizedDescription }
                // offline: fall through to the queue
            } catch {
                guard matches(client), queue === activeQueue else { return "The connected account changed. Reload your entries." }
            }
        }
        return stopLocal(cur, at: at) ? nil : "The timer stop was not saved on this Mac."
    }

    /// Creates a completed entry (manual entry form). Returns a message on a server refusal, leaving the form open.
    func createChecked(_ n: NewEntry) async -> String? {
        guard acceptsProject(n.projectId, workspaceId: n.workspaceId) else { return Self.projectRequiredMessage }
        if case .failed(let reason) = syncState, queue.lastError != nil {
            return "Resolve the pending change before recording this entry. \(reason)"
        }
        let currentQueue = queue
        guard let temp = createEntry(n, sync: false) else { return "The time entry was not saved on this Mac." }
        await flushQueue()
        guard queue === currentQueue else { return "The connected account changed. Reload your entries." }
        if case .failed(let reason) = syncState, queue.pending.first?.op.targetId == temp {
            return "This entry is saved on this Mac. Retry or discard the pending change from the sync status before recording it again. \(reason)"
        }
        return nil
    }

    func owns(_ entry: TTTimeEntry) -> Bool {
        canChange(ScopedTimeEntry(entry: entry, account: accountGeneration))
    }

    private func canChange(_ selection: ScopedTimeEntry) -> Bool {
        selection.belongs(to: accountGeneration, userId: user?.id, workspaces: workspaceIDs)
    }

    func splitChecked(_ selection: ScopedTimeEntry, at minute: Date) async -> String? {
        guard canChange(selection) else { return "The connected account changed. Reload your entries." }
        let entry = selection.entry
        let id = queue.resolve(entry.id)
        guard let client, queue.isEmpty, id > 0 else { return "Finish syncing this entry before splitting it." }
        do {
            let parts = try await client.splitEntry(workspaceId: entry.workspaceId, id: id, at: minute)
            guard matches(client), canChange(selection) else {
                return "The connected account changed. Reload your entries."
            }
            let window = entryWindow(at: Date())
            entries.removeAll { row in parts.contains { $0.id == row.id } }
            entries.append(contentsOf: parts.filter { shouldKeep($0, in: window) })
            entries.sort { $0.start > $1.start }
            noteServer(parts)
            entriesChanged(); markSynced(); saveSnapshot()
            return nil
        } catch { return error.localizedDescription }
    }

    func updateChecked(_ id: Int, patch: EntryPatch, account: UUID, observed: TTTimeEntry? = nil) async -> String? {
        guard account == accountGeneration else { return "The connected account changed. Reload your entries." }
        let activeQueue = queue
        let cached = entries.first { $0.id == id }
        guard let e = cached ?? observed else { return "This entry is no longer available." }
        guard canChange(ScopedTimeEntry(entry: e, account: account)), observed.map(owns) ?? true else {
            return "This entry is not in the connected account."
        }
        guard e.projectId == nil || !patch.clearProject else { return Self.projectRequiredMessage }
        if let observed, let cached, cached.start != observed.start || cached.stop != observed.stop {
            return "The entry’s times changed while you were editing. Try again."
        }
        if let client, queue.isEmpty, id > 0 {
            do {
                let sent = patch.recordingBase(from: observed ?? serverSeen[id] ?? e)
                let result = try await client.updateEntryMerged(workspaceId: e.workspaceId, id: id, patch: sent)
                guard matches(client), queue === activeQueue else {
                    return "The connected account changed. Reload the calendar."
                }
                var done = result.entry
                done.source = done.source ?? e.source
                done.createdWith = done.createdWith ?? e.createdWith
                if let i = entries.firstIndex(where: { $0.id == id }) {
                    entries[i] = done
                    noteServer([done])
                } else if shouldKeep(done, in: entryWindow(at: Date())) {
                    entries.append(done)
                    noteServer([done])
                }
                entries.sort { $0.start > $1.start }
                entriesChanged(); markSynced(); saveSnapshot()
                return result.merge.keptServer.isEmpty ? nil : "Some times changed on the server. The latest times are shown."
            } catch let err as APIError {
                guard matches(client), queue === activeQueue else { return "The connected account changed. Reload your entries." }
                if let m = err.requiredFieldsMessage { return m }
                if !err.isTransient { handle(err); return err.localizedDescription }
            } catch {
                guard matches(client), queue === activeQueue else { return "The connected account changed. Reload your entries." }
            }
        }
        guard entries.contains(where: { $0.id == id }) else {
            return "Connect and finish syncing to edit this older entry, or open the web app."
        }
        return update(id, patch: patch) ? nil : "The time entry change was not saved on this Mac."
    }

    // MARK: preferences

    private func pushPreferences(_ changed: PreferencesDict) {
        guard client != nil else { return }
        pendingPrefPush.merge(changed) { _, new in new }
        prefPushTask?.cancel()
        prefPushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled, let self, let client = self.client else { return }
            let batch = self.pendingPrefPush
            self.pendingPrefPush = [:]
            do { try await client.savePreferences(batch) } catch { self.pendingPrefPush.merge(batch) { cur, _ in cur } }
        }
    }

    func refreshReminderStatus() async {
        guard let client else { return }
        if let s = try? await client.reminderStatus() { reminderStatus = s }
    }

    // MARK: offline snapshot

    private struct Snapshot: Codable {
        var user: TTUser?; var workspaceId: Int?
        var entries: [TTTimeEntry]; var projects: [TTProject]; var clients: [TTClient]; var tags: [TTTag]; var favorites: [TTFavorite]
        var serverEntries: [TTTimeEntry]
        var workspaceIDs: Set<Int>
    }

    private static func serverKey(_ client: APIClient) -> String {
        let server = client.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return SHA256.hash(data: Data(server.utf8)).description
    }

    private static func bindingURL(_ client: APIClient) -> URL {
        let key = SHA256.hash(data: Data((serverKey(client) + "\u{0}" + client.token).utf8)).description
        return supportDirectory.appendingPathComponent("account-\(key).json")
    }

    private func acceptSession(_ session: TTSession, client: APIClient) {
        selectAccount(client, userId: session.user.id)
        user = session.user
        workspaceIDs = Set(session.workspaces.map(\.id))
        let defaultWorkspaceId = session.user.defaultWorkspaceId
        workspaceId = session.workspaces.first { $0.id == defaultWorkspaceId }?.id ?? session.workspaces.first?.id
        serverSeen = serverSeen.filter { workspaceIDs.contains($0.value.workspaceId) }
        restorePendingEntries()
        if let data = try? JSONEncoder().encode(session.user.id) {
            try? data.write(to: Self.bindingURL(client), options: .atomic)
        }
        saveSnapshot()
    }

    private func selectAccount(_ client: APIClient, userId: Int) {
        let directory = Self.supportDirectory.appendingPathComponent("accounts", isDirectory: true)
            .appendingPathComponent(Self.serverKey(client), isDirectory: true)
            .appendingPathComponent(String(userId), isDirectory: true)
        guard accountDirectory != directory else { return }
        resetAccount()
        accountDirectory = directory
        queue = OfflineQueue(fileURL: directory.appendingPathComponent("offline-queue.json"))
        pendingCount = queue.count
        loadSnapshot()
    }

    private func resetAccount() {
        accountDirectory = nil
        accountGeneration = UUID()
        timerDraft = DraftEntry()
        timerProjectRequired = false
        workspaceIDs = []
        queue = OfflineQueue(); pendingCount = 0
        lastSince = nil; lastWindow = nil; serverSeen = [:]
        user = nil; workspaceId = nil; entries = []; projects = []; clients = []; tags = []; favorites = []
        goals = []; invitations = []; reminderStatus = nil; webBaseURL = nil
        streamTask?.cancel(); streamTask = nil
        prefPushTask?.cancel(); pendingPrefPush = [:]
    }

    private var snapshotURL: URL? { accountDirectory?.appendingPathComponent("cache.json") }

    private func saveSnapshot() {
        guard let accountDirectory, let snapshotURL else { return }
        let s = Snapshot(user: user, workspaceId: workspaceId, entries: entries, projects: projects, clients: clients,
                         tags: tags, favorites: favorites, serverEntries: Array(serverSeen.values), workspaceIDs: workspaceIDs)
        try? FileManager.default.createDirectory(at: accountDirectory, withIntermediateDirectories: true)
        if let d = try? JSONEncoder().encode(s) { try? d.write(to: snapshotURL, options: .atomic) }
    }

    private func loadSnapshot() {
        if let snapshotURL, let data = try? Data(contentsOf: snapshotURL),
           let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) {
            user = snapshot.user; workspaceId = snapshot.workspaceId; projects = snapshot.projects
            clients = snapshot.clients; tags = snapshot.tags; favorites = snapshot.favorites
            workspaceIDs = snapshot.workspaceIDs
            noteServer(snapshot.serverEntries)
            entries = snapshot.entries
        }
        restorePendingEntries()
    }

    private func restorePendingEntries(from base: [TTTimeEntry]? = nil) {
        let projected = queue.projectedEntries(over: base ?? entries, userId: user?.id)
            .filter { workspaceIDs.contains($0.workspaceId) }
        let window = entryWindow(at: Date())
        entries = queue.isEmpty ? projected.filter { shouldKeep($0, in: window) } : projected
    }
}
