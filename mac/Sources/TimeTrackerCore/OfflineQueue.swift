import Foundation

/// A mutation recorded while offline (or before it could be sent). Entries created locally use
/// negative temporary ids that are remapped to server ids during replay.
public enum QueuedOperation: Codable, Equatable, Sendable {
    /// Create an entry (running when `entry.stop == nil`, which is how "start" is recorded).
    case create(tempId: Int, entry: NewEntry)
    case stop(id: Int, workspaceId: Int, at: Date)
    case update(id: Int, workspaceId: Int, patch: EntryPatch)
    case delete(id: Int, workspaceId: Int)

    public var targetId: Int {
        switch self {
        case .create(let t, _): return t
        case .stop(let id, _, _), .update(let id, _, _), .delete(let id, _): return id
        }
    }
    public var workspaceId: Int {
        switch self {
        case .create(_, let entry): return entry.workspaceId
        case .stop(_, let workspace, _), .update(_, let workspace, _), .delete(_, let workspace): return workspace
        }
    }
    public var summary: String {
        switch self {
        case .create(_, let e): return e.stop == nil ? "start \(e.description)" : "create \(e.description)"
        case .stop: return "stop"
        case .update: return "update"
        case .delete: return "delete"
        }
    }
}

public struct QueueItem: Codable, Equatable, Identifiable, Sendable {
    public var id: UUID
    public var op: QueuedOperation
    public var createdAt: Date
    public var attempts: Int
    public var lastError: String?
    public var createSubmitted: Bool?
    public init(id: UUID = UUID(), op: QueuedOperation, createdAt: Date = Date(), attempts: Int = 0, lastError: String? = nil) {
        self.id = id; self.op = op; self.createdAt = createdAt; self.attempts = attempts; self.lastError = lastError
    }
}

/// What replay needs from the network layer (implemented by `APIClient` via `APIQueueExecutor`).
public protocol QueueExecutor: Sendable {
    var usesCreateReceipts: Bool { get }
    func create(_ entry: NewEntry) async throws -> TTTimeEntry
    func create(_ entry: NewEntry, operation: UUID) async throws -> TTTimeEntry
    func stop(workspaceId: Int, id: Int, at: Date) async throws -> TTTimeEntry
    func update(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry
    func delete(workspaceId: Int, id: Int) async throws
}

public extension QueueExecutor {
    var usesCreateReceipts: Bool { false }
    func create(_ entry: NewEntry, operation: UUID) async throws -> TTTimeEntry { try await create(entry) }
}

public struct APIQueueExecutor: QueueExecutor {
    public let client: APIClient
    private let replayUserId: Int?
    public var usesCreateReceipts: Bool { replayUserId != nil }
    public init(client: APIClient, replayUserId: Int? = nil) {
        self.client = client
        self.replayUserId = replayUserId
    }
    public func create(_ entry: NewEntry) async throws -> TTTimeEntry { try await client.createEntry(entry) }
    public func create(_ entry: NewEntry, operation: UUID) async throws -> TTTimeEntry {
        guard let replayUserId else { return try await create(entry) }
        return try await client.replayCreate(entry, operation: operation, userId: replayUserId)
    }
    public func stop(workspaceId: Int, id: Int, at: Date) async throws -> TTTimeEntry { try await client.stopEntry(workspaceId: workspaceId, id: id, at: at) }
    public func update(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry { try await client.updateEntry(workspaceId: workspaceId, id: id, patch: patch) }
    public func delete(workspaceId: Int, id: Int) async throws { try await client.deleteEntry(workspaceId: workspaceId, id: id) }
}

public enum ReplayOutcome: Equatable, Sendable {
    case empty
    case synced(sent: Int)
    /// Stopped on a transient error (offline, 5xx); remaining items stay queued.
    case offline(remaining: Int)
    /// Stopped on a permanent error for the first remaining item (needs retry or discard).
    case failed(message: String, remaining: Int)
}

/// Ordered, persisted queue of pending mutations with temp-id remapping.
public final class OfflineQueue: @unchecked Sendable {
    private struct Persisted: Codable { var items: [QueueItem]; var idMap: [Int: Int]; var nextTempId: Int }

    private let lock = NSLock()
    private var items: [QueueItem] = []
    /// temp id -> server id, for ops that were queued against a temp id before it synced.
    private var idMap: [Int: Int] = [:]
    private var nextTempId = -1
    /// Item currently being sent by `replay`; never merged into by `enqueue`.
    private var inFlight: UUID?
    public private(set) var unreadable = false
    public let fileURL: URL?

    public init(fileURL: URL? = nil) {
        self.fileURL = fileURL
        load()
    }

    public var pending: [QueueItem] { lock.lock(); defer { lock.unlock() }; return items }
    public var count: Int { lock.lock(); defer { lock.unlock() }; return items.count }
    public var isEmpty: Bool { count == 0 }
    public var lastError: String? { lock.lock(); defer { lock.unlock() }; return items.first?.lastError }
    public var idMapping: [Int: Int] { lock.lock(); defer { lock.unlock() }; return idMap }

    /// Reserve a fresh negative temp id.
    public func allocateTempId() -> Int {
        lock.lock(); defer { lock.unlock() }
        let id = nextTempId; nextTempId -= 1; save()
        return id
    }

    public func resolve(_ id: Int) -> Int {
        lock.lock(); defer { lock.unlock() }
        return idMap[id] ?? id
    }

    /// Rebuilds the visible offline state if the app quit before refreshing its cache.
    public func projectedEntries(over cached: [TTTimeEntry], userId: Int?) -> [TTTimeEntry] {
        lock.lock(); defer { lock.unlock() }
        var result: [Int: TTTimeEntry] = [:]
        for var entry in cached where !entry.isDeleted {
            let id = idMap[entry.id] ?? entry.id
            guard id > 0 else { continue }
            if entry.id == id || result[id] == nil {
                entry.id = id
                result[id] = entry
            }
        }
        for item in items {
            let op = remap(item.op)
            switch op {
            case .create(let temp, let entry):
                let id = idMap[temp] ?? temp
                if result[id] == nil {
                    result[id] = TTTimeEntry(id: id, workspaceId: entry.workspaceId, projectId: entry.projectId,
                                             taskId: entry.taskId, billable: entry.billable, start: entry.start,
                                             stop: entry.stop, description: entry.description, tagIds: entry.tagIds,
                                             tags: entry.tags, userId: userId)
                }
            case .stop(let id, let workspace, let at):
                if let entry = result[id], entry.workspaceId == workspace, entry.isRunning {
                    result[id] = EntryPatch(stop: max(at, entry.start)).apply(to: entry)
                }
            case .update(let id, let workspace, let patch):
                if let entry = result[id], entry.workspaceId == workspace { result[id] = patch.apply(to: entry) }
            case .delete(let id, let workspace):
                if result[id]?.workspaceId == workspace { result[id] = nil }
            }
        }
        return result.values.sorted { $0.start > $1.start }
    }

    /// Append an operation, coalescing where that is lossless:
    ///  - delete of a still-unsent temp entry removes its create/updates/stop entirely;
    ///  - consecutive updates (or an update after create) of the same unsent entry merge.
    @discardableResult
    public func enqueue(_ op: QueuedOperation, now: Date = Date()) -> Bool {
        lock.lock(); defer { lock.unlock() }
        let previous = items
        append(op, now: now)
        guard save() else { items = previous; return false }
        return true
    }

    private func append(_ op: QueuedOperation, now: Date) {
        switch op {
        case .delete(let id, _) where id < 0 && idMap[id] == nil:
            if unsentCreateIndex(id) != nil {
                items.removeAll { $0.op.targetId == id }
                return
            }
        case .update(let id, let ws, let patch) where id < 0 && idMap[id] == nil:
            if let i = unsentCreateIndex(id),
               case .create(let t, var e) = items[i].op {
                if let v = patch.description { e.description = v }
                if patch.clearProject { e.projectId = nil } else if let v = patch.projectId { e.projectId = v }
                if let v = patch.tagIds { e.tagIds = v }
                if let v = patch.billable { e.billable = v }
                if let v = patch.start { e.start = v }
                if let v = patch.stop { e.stop = v }
                items[i].op = .create(tempId: t, entry: e)
                _ = ws
                return
            }
        case .stop(let id, _, let at) where id < 0 && idMap[id] == nil:
            if let i = unsentCreateIndex(id),
               case .create(let t, var e) = items[i].op {
                e.stop = at
                items[i].op = .create(tempId: t, entry: e)
                return
            }
        case .update(let id, let ws, let patch):
            // Consecutive unsent edits of the same entry become one update. The earliest `_base` is kept, so a later
            // edit that reverts a field is still seen as a change against what the server had.
            if let last = items.lastIndex(where: { $0.op.targetId == id }), items[last].id != inFlight,
               case .update(_, _, let earlier) = items[last].op {
                items[last].op = .update(id: id, workspaceId: ws, patch: earlier.merged(with: patch))
                return
            }
        default: break
        }
        var item = QueueItem(op: op, createdAt: now)
        if case .create = op { item.createSubmitted = false }
        items.append(item)
    }

    private func unsentCreateIndex(_ id: Int) -> Int? {
        items.firstIndex { item in
            guard item.id != inFlight, item.createSubmitted != true,
                  case .create(let tempId, _) = item.op else { return false }
            return tempId == id
        }
    }

    /// Discard the first (blocking) item, e.g. after a permanent failure the user chose to drop.
    @discardableResult
    public func dropFirst(expectedId: UUID? = nil, discardDependent: Bool = false) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard inFlight == nil, !items.isEmpty, expectedId == nil || items[0].id == expectedId else { return false }
        let previous = items
        let first = items.removeFirst()
        if discardDependent, case .create(let temp, _) = first.op, idMap[temp] == nil {
            items.removeAll { $0.op.targetId == temp }
        }
        guard save() else { items = previous; return false }
        return true
    }

    public func clear() {
        lock.lock(); defer { lock.unlock() }
        items.removeAll(); idMap.removeAll(); save()
    }

    private func remap(_ op: QueuedOperation) -> QueuedOperation {
        switch op {
        case .create: return op
        case .stop(let id, let ws, let at): return .stop(id: idMap[id] ?? id, workspaceId: ws, at: at)
        case .update(let id, let ws, let p): return .update(id: idMap[id] ?? id, workspaceId: ws, patch: p)
        case .delete(let id, let ws): return .delete(id: idMap[id] ?? id, workspaceId: ws)
        }
    }

    /// Replays pending items in order. Stops at the first failure. Calls `onCreated(tempId, entry)` when a
    /// temp id is resolved so the caller can swap it in local state.
    public func replay(using executor: QueueExecutor, workspaces: Set<Int>? = nil,
                       onCreated: (@Sendable (Int, TTTimeEntry) -> Void)? = nil) async -> ReplayOutcome {
        var sent = 0
        if isEmpty { return .empty }
        while true {
            guard let item = first() else { return .synced(sent: sent) }
            let op = item.op
            var acknowledgement: (temp: Int, entry: TTTimeEntry)?
            do {
                if let workspaces, !workspaces.contains(op.workspaceId) {
                    throw APIError.http(status: 403, message: "A saved time change belongs to a workspace you can no longer access.")
                }
                switch op {
                case .create(let temp, let entry):
                    // A prior replay may have saved the server ID just before the app quit.
                    if resolve(temp) == temp {
                        if executor.usesCreateReceipts && !markCreateSubmitted(item.id) {
                            setInFlight(nil)
                            return .failed(message: "Could not save offline sync progress on this Mac.", remaining: count)
                        }
                        let created = try await executor.create(entry, operation: item.id)
                        acknowledgement = (temp, created)
                    }
                case .stop(let id, let ws, let at):
                    if id < 0 { throw APIError.http(status: 400, message: "Unresolved temporary id") }
                    _ = try await executor.stop(workspaceId: ws, id: id, at: at)
                case .update(let id, let ws, let patch):
                    if id < 0 { throw APIError.http(status: 400, message: "Unresolved temporary id") }
                    _ = try await executor.update(workspaceId: ws, id: id, patch: patch)
                case .delete(let id, let ws):
                    if id >= 0 { try await executor.delete(workspaceId: ws, id: id) }
                }
            } catch let e as APIError {
                // A delete of something already gone counts as done.
                if case .delete = op, case .http(let status, _) = e, status == 404 {
                    // fall through to success
                } else {
                    return noteFailure(e, sent: sent)
                }
            } catch {
                return noteFailure(.network(error.localizedDescription), sent: sent)
            }
            guard complete(item.id, acknowledgement: acknowledgement) else {
                return .failed(message: "Could not save offline sync progress on this Mac.", remaining: count)
            }
            if let acknowledgement { onCreated?(acknowledgement.temp, acknowledgement.entry) }
            sent += 1
        }
    }

    private func first() -> QueueItem? {
        lock.lock(); defer { lock.unlock() }
        guard var item = items.first else { return nil }
        inFlight = item.id
        item.op = remap(item.op)
        return item
    }

    private func setInFlight(_ id: UUID?) { lock.lock(); inFlight = id; lock.unlock() }

    private func markCreateSubmitted(_ id: UUID) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard items.first?.id == id else { return false }
        let previous = items[0].createSubmitted
        if previous == true { return true }
        items[0].createSubmitted = true
        guard save() else { items[0].createSubmitted = previous; return false }
        return true
    }

    private func complete(_ id: UUID, acknowledgement: (temp: Int, entry: TTTimeEntry)?) -> Bool {
        lock.lock(); defer { lock.unlock() }
        defer { inFlight = nil }
        guard items.first?.id == id else { return false }
        let first = items.removeFirst()
        if let acknowledgement { idMap[acknowledgement.temp] = acknowledgement.entry.id }
        guard save() else {
            items.insert(first, at: 0)
            if let acknowledgement { idMap.removeValue(forKey: acknowledgement.temp) }
            return false
        }
        return true
    }

    private func noteFailure(_ e: APIError, sent: Int) -> ReplayOutcome {
        lock.lock(); defer { lock.unlock() }
        inFlight = nil
        if !items.isEmpty { items[0].attempts += 1; items[0].lastError = e.localizedDescription }
        save()
        if e.isTransient { return .offline(remaining: items.count) }
        return .failed(message: e.localizedDescription, remaining: items.count)
    }

    // MARK: persistence

    @discardableResult
    private func save() -> Bool {
        guard !unreadable else { return false }
        guard let fileURL else { return true }
        let p = Persisted(items: items, idMap: idMap, nextTempId: nextTempId)
        do {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
            try enc.encode(p).write(to: fileURL, options: .atomic)
            return true
        } catch { return false }
    }

    private func load() {
        guard let fileURL else { return }
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .secondsSince1970
        do {
            let p = try dec.decode(Persisted.self, from: Data(contentsOf: fileURL))
            items = p.items; idMap = p.idMap; nextTempId = min(p.nextTempId, -1)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return
        } catch { unreadable = true }
    }
}
