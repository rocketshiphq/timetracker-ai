import AppKit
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

    let settings: AppSettings
    let queue: OfflineQueue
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
        self.queue = OfflineQueue(fileURL: Self.supportDirectory.appendingPathComponent("offline-queue.json"))
        self.pendingCount = queue.count
        settings.onSyncedChange = { [weak self] changed in self?.pushPreferences(changed) }
        loadSnapshot()
        reachability.onChange = { [weak self] ok in
            guard let self else { return }
            self.isReachable = ok
            if ok { self.pollNow() } else if self.client != nil { self.syncState = .offline }
        }
        reachability.start()
        if let token = Keychain.read(), let base = URL(string: settings.data.serverURL), !settings.data.serverURL.isEmpty {
            client = APIClient(baseURL: base, token: token)
            syncState = .syncing
            startPolling()
        }
    }

    var isConnected: Bool { client != nil }
    var baseURL: URL? { client?.baseURL }
    var current: TTTimeEntry? { entries.first(where: { $0.isRunning }) }
    var activeTimers: [TTTimeEntry] { entries.filter(\.isRunning) }
    var latestStopped: TTTimeEntry? { historyEntries.first(where: { !$0.isRunning }) }

    // MARK: connection

    @discardableResult
    func connect(token: String, base: URL, canConnect: () -> Bool = { true }) async throws -> Bool {
        let c = APIClient(baseURL: base, token: token)
        let session = try await c.session()
        guard canConnect() else { return false }
        guard Keychain.write(token) else { throw APIError.network("Could not save the token in the Keychain") }
        settings.data.serverURL = base.absoluteString
        pollTask?.cancel(); pollTask = nil
        streamTask?.cancel(); streamTask = nil
        lastSince = nil; lastWindow = nil; serverSeen = [:]
        client = c
        user = session.user
        workspaceId = session.user.defaultWorkspaceId ?? session.workspaces.first?.id
        if let w = session.webBaseUrl, let u = URL(string: w), !w.isEmpty { webBaseURL = u }
        needsReconnect = false
        syncState = .syncing
        await refreshAll()
        startPolling()
        return true
    }

    func disconnect() {
        pollTask?.cancel(); pollTask = nil
        Keychain.delete()
        lastSince = nil; lastWindow = nil; serverSeen = [:]
        client = nil; user = nil; workspaceId = nil; entries = []; projects = []; clients = []; tags = []; favorites = []
        queue.clear(); pendingCount = 0; goals = []; invitations = []
        streamTask?.cancel(); streamTask = nil
        syncState = .notConnected
        try? FileManager.default.removeItem(at: Self.supportDirectory.appendingPathComponent("cache.json"))
    }

    // MARK: refresh & polling

    func refreshAll() async {
        guard let client else { return }
        do {
            if lastSince == nil || user == nil || workspaceId == nil {
                let s = try await client.session()
                user = s.user; workspaceId = s.user.defaultWorkspaceId ?? s.workspaces.first?.id
                if let w = s.webBaseUrl, !w.isEmpty { webBaseURL = URL(string: w) }
            }
            await flushQueue()
            async let p = try? client.projects()
            async let c = try? client.clients()
            async let t = try? client.tags()
            async let f = try? client.favorites()
            async let prefs = try? client.preferences()
            try await fetchEntriesWindow()
            markSynced()
            saveSnapshot()
            let (pp, cc, tt, ff, pr) = await (p, c, t, f, prefs)
            try Task.checkCancellation()
            if let pp { projects = pp }
            if let cc { clients = cc }
            if let tt { tags = tt }
            if let ff { favorites = ff }
            if let pr { settings.applyServer(pr) }
            reminderStatus = try? await client.reminderStatus()
            await refreshExtras()
            markSynced()
            saveSnapshot()
        } catch { if !Task.isCancelled { handle(error) } }
    }

    /// Goal progress and pending shared-entry invitations (best effort; older servers may lack them).
    func refreshExtras() async {
        guard let client else { return }
        if let g = try? await client.goals() { goals = g }
        if let i = try? await client.entryInvitations() { invitations = i }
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
        syncState = queue.isEmpty ? .synced : .syncing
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
        syncState = .syncing
        let outcome = await queue.replay(using: APIQueueExecutor(client: client), onCreated: { [weak self] temp, created in
            Task { @MainActor in self?.replaceTemp(temp, with: created) }
        })
        flushing = false
        pendingCount = queue.count
        switch outcome {
        case .empty: break
        case .synced:
            syncState = .synced
            try? await fetchEntriesWindow()
            saveSnapshot()
        case .offline: syncState = .offline
        case .failed(let message, _): syncState = .failed(message)
        }
    }

    /// Retry after a failure, or drop the blocking operation when `discard` is true.
    func retrySync(discardFirst: Bool = false) {
        if discardFirst { queue.dropFirst(); pendingCount = queue.count }
        Task { await flushQueue(); await pollOnce() }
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

    /// Creates an entry locally with a temp id and queues it. Returns the temp id.
    @discardableResult
    func createEntry(_ n: NewEntry) -> Int {
        let temp = queue.allocateTempId()
        let local = TTTimeEntry(id: temp, workspaceId: n.workspaceId, projectId: n.projectId, taskId: n.taskId, billable: n.billable,
                                start: n.start, stop: n.stop, description: n.description, tagIds: n.tagIds, tags: n.tags, userId: user?.id)
        entries.insert(local, at: 0)
        entries.sort { $0.start > $1.start }
        queue.enqueue(.create(tempId: temp, entry: n))
        entriesChanged()
        scheduleFlush()
        return temp
    }

    @discardableResult
    func startTimer(_ draft: DraftEntry = DraftEntry(), at start: Date = Date(), billable: Bool = true) -> Int? {
        guard let ws = workspaceId else { return nil }
        var d = draft
        if d.projectId == nil, let p = settings.data.defaultProjectId, projects.contains(where: { $0.id == p }) { d.projectId = p }
        return createEntry(NewEntry(workspaceId: ws, description: d.description, projectId: d.projectId, tagIds: d.tagIds,
                                    billable: billable, start: start))
    }

    func startFrom(_ e: TTTimeEntry) {
        startTimer(DraftEntry(description: e.description, projectId: e.projectId, tagIds: e.tagIds))
    }

    func startFrom(_ f: TTFavorite) {
        startTimer(DraftEntry(description: f.description ?? "", projectId: f.projectId, tagIds: f.tagIds ?? []))
    }

    func continueLatest() { if let e = latestStopped { startFrom(e) } }

    func activeTimer(id: Int) -> TTTimeEntry? {
        let resolved = queue.resolve(id)
        return entries.first { $0.isRunning && ($0.id == id || $0.id == resolved) }
    }

    func stopTimer(id: Int, at: Date = Date()) {
        if let entry = activeTimer(id: id) { stopLocal(entry, at: max(at, entry.start)) }
    }

    func stopCurrent(at: Date = Date()) { if let cur = current { stopTimer(id: cur.id, at: at) } }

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

    private func stopLocal(_ e: TTTimeEntry, at: Date) {
        if let i = entries.firstIndex(where: { $0.id == e.id }) {
            entries[i].stop = at
            entries[i].duration = Int(at.timeIntervalSince(e.start))
        }
        queue.enqueue(.stop(id: e.id, workspaceId: e.workspaceId, at: at))
        entriesChanged()
        scheduleFlush()
    }

    func update(_ id: Int, patch: EntryPatch) {
        guard !patch.isEmpty, let i = entries.firstIndex(where: { $0.id == id }) else { return }
        let e = entries[i]
        entries[i] = patch.apply(to: e)
        entries.sort { $0.start > $1.start }
        // Record what the server last had for the fields we send, so replay can merge per field.
        let withBase = id > 0 ? patch.recordingBase(from: serverSeen[id] ?? e) : patch
        queue.enqueue(.update(id: id, workspaceId: e.workspaceId, patch: withBase))
        entriesChanged()
        scheduleFlush()
    }

    func delete(_ id: Int) {
        guard let e = entries.first(where: { $0.id == id }) else { return }
        entries.removeAll { $0.id == id }
        queue.enqueue(.delete(id: id, workspaceId: e.workspaceId))
        entriesChanged()
        scheduleFlush()
    }

    /// Apply the result of an idle decision (see `IdleResolver`).
    func apply(plan: [PlannedOperation]) {
        for op in plan {
            switch op {
            case .stop(let id, let at): if let e = entries.first(where: { $0.id == id }) { stopLocal(e, at: at) }
            case .delete(let id): delete(id)
            case .create(let n): createEntry(n)
            }
        }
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
        if let client, queue.isEmpty, !cur.isLocalOnly {
            do {
                let done = try await client.stopEntry(workspaceId: cur.workspaceId, id: cur.id, at: at)
                guard self.client?.token == client.token, self.client?.baseURL == client.baseURL else { return nil }
                if let i = entries.firstIndex(where: { $0.id == cur.id }) { entries[i] = done }
                noteServer([done])
                entriesChanged(); markSynced(); saveSnapshot()
                return nil
            } catch let e as APIError {
                if let m = e.requiredFieldsMessage { return m }
                if !e.isTransient { handle(e); return e.localizedDescription }
                // offline: fall through to the queue
            } catch {}
        }
        stopTimer(id: id, at: at)
        return nil
    }

    /// Creates a completed entry (manual entry form). Returns a message on a server refusal, leaving the form open.
    func createChecked(_ n: NewEntry) async -> String? {
        if let client, queue.isEmpty {
            do {
                let made = try await client.createEntry(n)
                entries.insert(made, at: 0); entries.sort { $0.start > $1.start }
                entriesChanged(); markSynced(); saveSnapshot()
                return nil
            } catch let e as APIError {
                if let m = e.requiredFieldsMessage { return m }
                if !e.isTransient { handle(e); return e.localizedDescription }
            } catch {}
        }
        createEntry(n)
        return nil
    }

    func splitChecked(_ entry: TTTimeEntry, at minute: Date) async -> String? {
        let id = queue.resolve(entry.id)
        guard let client, queue.isEmpty, id > 0 else { return "Finish syncing this entry before splitting it." }
        do {
            let parts = try await client.splitEntry(workspaceId: entry.workspaceId, id: id, at: minute)
            guard self.client?.token == client.token, self.client?.baseURL == client.baseURL else {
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

    func updateChecked(_ id: Int, patch: EntryPatch, observed: TTTimeEntry? = nil) async -> String? {
        let cached = entries.first { $0.id == id }
        guard let e = cached ?? observed else { return "This entry is no longer available." }
        if let observed, let cached, cached.start != observed.start || cached.stop != observed.stop {
            return "The entry’s times changed while you were editing. Try again."
        }
        if let client, queue.isEmpty, id > 0 {
            do {
                let sent = patch.recordingBase(from: observed ?? serverSeen[id] ?? e)
                let result = try await client.updateEntryMerged(workspaceId: e.workspaceId, id: id, patch: sent)
                guard self.client?.token == client.token, self.client?.baseURL == client.baseURL else {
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
                if let m = err.requiredFieldsMessage { return m }
                if !err.isTransient { handle(err); return err.localizedDescription }
            } catch {}
        }
        guard entries.contains(where: { $0.id == id }) else {
            return "Connect and finish syncing to edit this older entry, or open the web app."
        }
        update(id, patch: patch)
        return nil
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
    }
    private var snapshotURL: URL { Self.supportDirectory.appendingPathComponent("cache.json") }

    private func saveSnapshot() {
        let s = Snapshot(user: user, workspaceId: workspaceId, entries: entries, projects: projects, clients: clients, tags: tags, favorites: favorites)
        if let d = try? JSONEncoder().encode(s) { try? d.write(to: snapshotURL, options: .atomic) }
    }

    private func loadSnapshot() {
        guard let d = try? Data(contentsOf: snapshotURL), let s = try? JSONDecoder().decode(Snapshot.self, from: d) else { return }
        user = s.user; workspaceId = s.workspaceId; projects = s.projects
        let window = entryWindow(at: Date())
        entries = queue.isEmpty ? s.entries.filter { shouldKeep($0, in: window) } : s.entries
        clients = s.clients; tags = s.tags; favorites = s.favorites
    }
}
