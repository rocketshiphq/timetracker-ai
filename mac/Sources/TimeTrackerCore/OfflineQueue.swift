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
    public init(id: UUID = UUID(), op: QueuedOperation, createdAt: Date = Date(), attempts: Int = 0, lastError: String? = nil) {
        self.id = id; self.op = op; self.createdAt = createdAt; self.attempts = attempts; self.lastError = lastError
    }
}

/// What replay needs from the network layer (implemented by `APIClient` via `APIQueueExecutor`).
public protocol QueueExecutor: Sendable {
    func create(_ entry: NewEntry) async throws -> TTTimeEntry
    func stop(workspaceId: Int, id: Int, at: Date) async throws -> TTTimeEntry
    func update(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry
    func delete(workspaceId: Int, id: Int) async throws
}

public struct APIQueueExecutor: QueueExecutor {
    public let client: APIClient
    public init(client: APIClient) { self.client = client }
    public func create(_ entry: NewEntry) async throws -> TTTimeEntry { try await client.createEntry(entry) }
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

    /// Append an operation, coalescing where that is lossless:
    ///  - delete of a still-unsent temp entry removes its create/updates/stop entirely;
    ///  - consecutive updates (or an update after create) of the same unsent entry merge.
    public func enqueue(_ op: QueuedOperation, now: Date = Date()) {
        lock.lock(); defer { lock.unlock() }
        defer { save() }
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
        items.append(QueueItem(op: op, createdAt: now))
    }

    private func unsentCreateIndex(_ id: Int) -> Int? {
        items.firstIndex { item in
            guard item.id != inFlight, case .create(let tempId, _) = item.op else { return false }
            return tempId == id
        }
    }

    /// Discard the first (blocking) item, e.g. after a permanent failure the user chose to drop.
    public func dropFirst() {
        lock.lock(); defer { lock.unlock() }
        if !items.isEmpty { items.removeFirst() }
        inFlight = nil
        save()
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
    public func replay(using executor: QueueExecutor, onCreated: (@Sendable (Int, TTTimeEntry) -> Void)? = nil) async -> ReplayOutcome {
        var sent = 0
        if isEmpty { return .empty }
        while true {
            guard let op = firstRemapped() else { setInFlight(nil); return .synced(sent: sent) }
            do {
                switch op {
                case .create(let temp, let entry):
                    // A prior replay may have saved the server ID just before the app quit.
                    if resolve(temp) == temp {
                        let created = try await executor.create(entry)
                        recordCreated(temp: temp, id: created.id)
                        onCreated?(temp, created)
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
            dropFirst()
            sent += 1
        }
    }

    private func firstRemapped() -> QueuedOperation? {
        lock.lock(); defer { lock.unlock() }
        inFlight = items.first?.id
        return items.first.map { remap($0.op) }
    }

    private func setInFlight(_ id: UUID?) { lock.lock(); inFlight = id; lock.unlock() }

    private func recordCreated(temp: Int, id: Int) {
        lock.lock(); defer { lock.unlock() }
        idMap[temp] = id; save()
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

    private func save() {
        guard let fileURL else { return }
        let p = Persisted(items: items, idMap: idMap, nextTempId: nextTempId)
        do {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
            try enc.encode(p).write(to: fileURL, options: .atomic)
        } catch { /* best effort */ }
    }

    private func load() {
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return }
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .secondsSince1970
        if let p = try? dec.decode(Persisted.self, from: data) {
            items = p.items; idMap = p.idMap; nextTempId = min(p.nextTempId, -1)
        }
    }
}
