import Darwin
import CryptoKit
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
    private static let projectRequired = APIError.http(status: 400, message: "Not recorded. Choose a project and try again.")
    private static let requiredFieldsPrefix = APIError.http(status: 400, message: "Fill out the required fields: ").localizedDescription
    private static let requiredFieldNames: Set<String> = ["Project", "Description", "Tags", "Task"]

    public private(set) var unreadable = false
    private struct Persisted: Codable {
        var items: [QueueItem]
        var idMap: [Int: Int]
        var nextTempId: Int
        var sendingCreate: UUID?
        var owner: String?
    }

    private let lock = NSLock()
    private let shared: Bool
    private let accountScoped: Bool
    private var owner: String?
    private var expectedOwner: String?
    private var items: [QueueItem] = []
    /// temp id -> server id, for ops that were queued against a temp id before it synced.
    private var idMap: [Int: Int] = [:]
    private var nextTempId = -1
    /// Item currently being sent by `replay`; never merged into by `enqueue`.
    private var inFlight: UUID?
    private var sendingCreate: UUID?
    private var acceptedCreate: (operation: UUID, entry: TTTimeEntry)?
    public let fileURL: URL?

    public init(fileURL: URL? = nil, shared: Bool = false, accountScoped: Bool = false) {
        self.fileURL = fileURL
        self.shared = shared && fileURL != nil
        self.accountScoped = accountScoped && self.shared
        reload()
    }

    public var pending: [QueueItem] { readState { ownershipVerified ? items : [] } }
    public var count: Int { readState { ownershipVerified ? items.count : 0 } }
    public var isEmpty: Bool { count == 0 }
    public var lastError: String? { readState { ownershipVerified ? items.first?.lastError : nil } }
    public var idMapping: [Int: Int] { readState { ownershipVerified ? idMap : [:] } }

    public static let heldMessage = "Time Tracker could not verify the offline queue's account. Existing changes are preserved."
    public static let recoveryMessage = "Previous offline changes were saved for recovery. Ask your workspace admin for help restoring them."

    public var hasHeldChanges: Bool {
        guard let fileURL, accountScoped else { return false }
        let names = try? FileManager.default.contentsOfDirectory(atPath: fileURL.deletingLastPathComponent().path)
        return names?.contains(where: { $0.hasPrefix(fileURL.lastPathComponent + ".held-") }) ?? false
    }

    public static func accountID(baseURL: URL, token: String) -> String {
        let value = baseURL.absoluteString + "\u{0}" + token
        return SHA256.hash(data: Data(value.utf8)).description
    }

    private var ownershipVerified: Bool { !unreadable && (!accountScoped || (expectedOwner != nil && owner == expectedOwner)) }

    /// Leaves unattributed or mismatched pending work on disk without exposing or replaying it.
    public func authorize(owner account: String) -> Bool {
        guard accountScoped else { return true }
        return updateState(allowHeld: true) {
            expectedOwner = account
            if owner == account { return true }
            if !items.isEmpty {
                guard owner == nil, protectedOperation() == nil, archiveUnattributedQueue() else { return false }
            }
            let previousOwner = owner
            let previousMap = idMap
            owner = account
            idMap.removeAll()
            if persist() { return true }
            owner = previousOwner
            idMap = previousMap
            return false
        } ?? false
    }

    private func archiveUnattributedQueue() -> Bool {
        guard let fileURL else { return false }
        do {
            let archive = fileURL.appendingPathExtension("held-" + UUID().uuidString)
            try FileManager.default.moveItem(at: fileURL, to: archive)
            items.removeAll()
            idMap.removeAll()
            sendingCreate = nil
            acceptedCreate = nil
            return true
        } catch { return false }
    }

    public func reload() {
        lock.lock(); defer { lock.unlock() }
        _ = load()
    }

    /// Serializes the snapshot check, save, and replay for a widget or shortcut action.
    public func withTimerCommand<Result>(_ action: () async -> Result) async -> Result? {
        guard shared else { return await action() }
        guard let lease = acquireFileLock("command", nonblocking: true) else { return nil }
        defer { close(lease) }
        return await action()
    }

    /// App buttons must share the widget lock without yielding between the snapshot and save.
    public func withLocalTimerCommand<Result>(_ action: () -> Result) -> Result? {
        guard shared else { return action() }
        guard let lease = acquireFileLock("command", nonblocking: true) else { return nil }
        defer { close(lease) }
        return action()
    }

    /// Reserve a fresh negative temp id.
    public func allocateTempId() -> Int {
        precondition(!shared, "Shared queues must use reserveTempId()")
        lock.lock(); defer { lock.unlock() }
        let id = nextTempId; nextTempId -= 1; save()
        return id
    }

    /// Reserves an ID across the widget and the app before either publishes a new timer.
    public func reserveTempId() -> Int? {
        updateState {
            let id = nextTempId
            nextTempId -= 1
            guard persist() else {
                nextTempId = id
                return nil
            }
            return id
        } ?? nil
    }

    public func resolve(_ id: Int) -> Int {
        if id >= 0 { return id }
        return readState { ownershipVerified ? (idMap[id] ?? id) : id }
    }

    /// Rebuilds the visible offline state if the app quit before refreshing its cache.
    public func projectedEntries(over cached: [TTTimeEntry], userId: Int?) -> [TTTimeEntry] {
        readState { ownershipVerified ? project(cached, userId: userId) : [] }
    }

    private func project(_ cached: [TTTimeEntry], userId: Int?) -> [TTTimeEntry] {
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
        enqueue([op], now: now)
    }

    /// A shortcut that replaces a timer must save the stop and start together.
    @discardableResult
    public func enqueue(_ operations: [QueuedOperation], now: Date = Date()) -> Bool {
        saveOperations(operations, now: now)
    }

    public func saveOperations(_ operations: [QueuedOperation], now: Date = Date(),
                               when permitted: () -> Bool = { true }) -> Bool {
        updateState {
            guard permitted() else { return false }
            let before = items
            let old = inFlight
            inFlight = protectedOperation() ?? sendingCreate
            defer { inFlight = old }
            for operation in operations { append(operation, now: now) }
            guard persist() else {
                items = before
                return false
            }
            return true
        } ?? false
    }

    private func append(_ op: QueuedOperation, now: Date) {
        switch op {
        case .delete(let id, let workspace) where id < 0 && idMap[id] == nil:
            if unsentCreateIndex(id, workspace: workspace) != nil {
                items.removeAll { $0.op.targetId == id && $0.op.workspaceId == workspace }
                return
            }
        case .update(let id, let ws, let patch) where id < 0 && idMap[id] == nil:
            if let i = unsentCreateIndex(id, workspace: ws),
               case .create(let t, var e) = items[i].op {
                apply(patch, to: &e)
                items[i].op = .create(tempId: t, entry: e)
                return
            }
        case .stop(let id, let workspace, let at) where id < 0 && idMap[id] == nil:
            if let i = unsentCreateIndex(id, workspace: workspace),
               case .create(let t, var e) = items[i].op {
                e.stop = at
                items[i].op = .create(tempId: t, entry: e)
                return
            }
        case .update(let id, let ws, let patch):
            // Consecutive unsent edits of the same entry become one update. The earliest `_base` is kept, so a later
            // edit that reverts a field is still seen as a change against what the server had.
            if let last = items.lastIndex(where: { $0.op.targetId == id && $0.op.workspaceId == ws }), items[last].id != inFlight,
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

    private func apply(_ patch: EntryPatch, to entry: inout NewEntry) {
        if let description = patch.description { entry.description = description }
        if patch.clearProject { entry.projectId = nil } else if let project = patch.projectId { entry.projectId = project }
        if let tagIds = patch.tagIds { entry.tagIds = tagIds }
        if let billable = patch.billable { entry.billable = billable }
        if let start = patch.start { entry.start = start }
        if let stop = patch.stop { entry.stop = stop }
    }

    private func unsentCreateIndex(_ id: Int, workspace: Int) -> Int? {
        items.firstIndex { item in
            guard item.id != inFlight, item.createSubmitted != true,
                  case .create(let tempId, _) = item.op else { return false }
            return tempId == id && item.op.workspaceId == workspace
        }
    }

    /// Discard the first (blocking) item, e.g. after a permanent failure the user chose to drop.
    @discardableResult
    public func dropFirst(expectedId: UUID? = nil, discardDependent: Bool = false) -> Bool {
        updateState {
            guard protectedOperation() == nil, !items.isEmpty, expectedId == nil || items[0].id == expectedId else { return false }
            let previous = items
            let first = items.removeFirst()
            if discardDependent, case .create(let temp, _) = first.op, idMap[temp] == nil {
                items.removeAll { $0.op.targetId == temp }
            }
            let previousSending = sendingCreate
            sendingCreate = nil
            guard persist() else { items = previous; sendingCreate = previousSending; return false }
            acceptedCreate = nil
            return true
        } ?? false
    }

    public func clear() {
        _ = updateState {
            guard protectedOperation() == nil else { return }
            items.removeAll()
            idMap.removeAll()
            sendingCreate = nil
            acceptedCreate = nil
            save()
        }
    }

    /// Keeps a credential change and the old account's queue out of concurrent replay.
    public func changeConnection(keepingQueue: Bool, owner newOwner: String? = nil, committing change: () -> Bool) -> Bool {
        let commandLease = shared ? acquireFileLock("command", nonblocking: true) : nil
        if shared && commandLease == nil { return false }
        defer { if let commandLease { close(commandLease) } }
        let replayLease = shared ? acquireFileLock("replay", nonblocking: true) : nil
        if shared && replayLease == nil { return false }
        defer { if let replayLease { close(replayLease) } }
        return updateState(allowHeld: true) {
            if accountScoped && newOwner != nil && owner == nil && !items.isEmpty,
               !archiveUnattributedQueue() { return false }
            guard inFlight == nil, items.isEmpty || (keepingQueue && ownershipVerified) else { return false }
            let previousOwner = owner
            let previousMap = idMap
            if accountScoped { owner = newOwner }
            if !keepingQueue { idMap.removeAll() }
            if persist(), change() {
                expectedOwner = newOwner
                return true
            }
            owner = previousOwner
            idMap = previousMap
            save()
            return false
        } ?? false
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
    public func replay(using executor: QueueExecutor, workspaces: Set<Int>? = nil, when permitted: () -> Bool = { true },
                       onCreated: (@Sendable (Int, TTTimeEntry) -> Void)? = nil) async -> ReplayOutcome {
        let replayLease = shared ? acquireFileLock("replay", nonblocking: true) : nil
        if shared && replayLease == nil { return .offline(remaining: count) }
        defer { if let replayLease { clearInFlight(); close(replayLease) } }
        var sent = 0
        while true {
            guard permitted() else { return .offline(remaining: count) }
            let item: QueueItem
            switch nextOperation(retryWithReceipt: executor.usesCreateReceipts) {
            case .unavailable:
                return .failed(message: "Could not read or save the offline queue on this device.", remaining: count)
            case .uncertainCreate:
                return .failed(message: "Check whether the previous timer was recorded before clearing the pending change.", remaining: count)
            case .empty: return sent == 0 ? .empty : .synced(sent: sent)
            case .operation(let next): item = next
            }
            let op = item.op
            var created: (Int, TTTimeEntry)?
            do {
                if let workspaces, !workspaces.contains(op.workspaceId) {
                    throw APIError.http(status: 403, message: "A saved time change belongs to a workspace you can no longer access.")
                }
                switch op {
                case .create(let temp, let entry):
                    // A prior replay may have saved the server ID just before the app quit.
                    if resolve(temp) == temp {
                        if let accepted = readState({ acceptedCreate }), accepted.operation == item.id {
                            created = (temp, accepted.entry)
                        } else {
                            let response = try await executor.create(entry, operation: item.id)
                            cacheAcknowledgement(item.id, entry: response)
                            created = (temp, response)
                        }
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
                    if let outcome = noteFailure(e) { return outcome }
                    continue
                }
            } catch {
                if let outcome = noteFailure(.network(error.localizedDescription)) { return outcome }
                continue
            }
            guard finishOperation(created: created) else {
                return .failed(message: "Could not save offline sync progress on this device.", remaining: count)
            }
            if let (temp, entry) = created { onCreated?(temp, entry) }
            sent += 1
        }
    }

    private enum NextOperation {
        case empty, unavailable, uncertainCreate
        case operation(QueueItem)
    }

    private func clearInFlight() {
        lock.lock(); defer { lock.unlock() }
        inFlight = nil
    }

    private func cacheAcknowledgement(_ operation: UUID, entry: TTTimeEntry) {
        lock.lock(); defer { lock.unlock() }
        acceptedCreate = (operation, entry)
    }

    private func nextOperation(retryWithReceipt: Bool) -> NextOperation {
        updateState {
            guard var item = items.first else { return .empty }
            let previous = item
            if case .create(let temp, _) = item.op, idMap[temp] == nil {
                if shared && retryWithReceipt && item.createSubmitted == nil { return .uncertainCreate }
                // A second process must never resubmit a create after an uncertain earlier delivery.
                if sendingCreate == item.id && !retryWithReceipt && acceptedCreate?.operation != item.id { return .uncertainCreate }
                if shared { sendingCreate = item.id }
                repairRejectedCreate()
                if retryWithReceipt { items[0].createSubmitted = true }
                item = items[0]
                if (shared || previous != item) && !persist() { items[0] = previous; return .unavailable }
            }
            inFlight = item.id
            item.op = remap(item.op)
            return .operation(item)
        } ?? .unavailable
    }

    private func finishOperation(created: (Int, TTTimeEntry)?) -> Bool {
        updateState {
            defer { inFlight = nil }
            guard let first = items.first, first.id == inFlight else { return false }
            let previousSending = sendingCreate
            let previousServerID = created.flatMap { idMap[$0.0] }
            if let (temp, entry) = created { idMap[temp] = entry.id }
            if sendingCreate == first.id { sendingCreate = nil }
            items.removeFirst()
            guard persist() else {
                items.insert(first, at: 0)
                if let (temp, _) = created { idMap[temp] = previousServerID }
                sendingCreate = previousSending
                return false
            }
            if acceptedCreate?.operation == first.id { acceptedCreate = nil }
            return true
        } ?? false
    }

    private static func isCreateValidationRejection(_ error: String) -> Bool {
        if error == projectRequired.localizedDescription { return true }
        guard error.hasPrefix(requiredFieldsPrefix) else { return false }
        let fields = error.dropFirst(requiredFieldsPrefix.count).components(separatedBy: ", ")
        return fields.allSatisfy { requiredFieldNames.contains($0) }
    }

    @discardableResult
    private func repairRejectedCreate() -> Bool {
        guard let item = items.first, let error = item.lastError, Self.isCreateValidationRejection(error),
              case .create(let temp, let original) = item.op, idMap[temp] == nil else { return false }
        var entry = original
        for item in items.dropFirst() where item.op.targetId == temp && item.op.workspaceId == original.workspaceId {
            if case .delete = item.op { break }
            if case .update(_, _, let patch) = item.op { apply(patch, to: &entry) }
        }
        guard (entry.projectId ?? 0) > 0, entry != original else { return false }

        // The server checks receipts before validation. Its rejection proves this create was not recorded.
        items[0].op = .create(tempId: temp, entry: entry)
        items[0].lastError = nil
        return true
    }

    private func noteFailure(_ error: APIError) -> ReplayOutcome? {
        let repaired = updateState {
            defer { inFlight = nil }
            guard let previous = items.first, previous.id == inFlight else { return false }
            items[0].attempts += 1
            items[0].lastError = error.localizedDescription
            let fixed = repairRejectedCreate()
            if !persist() { items[0] = previous; return false }
            return fixed
        }
        if repaired == true { return nil }
        if error.isTransient { return .offline(remaining: count) }
        return .failed(message: error.localizedDescription, remaining: count)
    }

    private func readState<T>(_ read: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        if shared { _ = load() }
        return read()
    }

    private func updateState<T>(allowHeld: Bool = false, _ update: () -> T) -> T? {
        lock.lock(); defer { lock.unlock() }
        guard shared else { return update() }
        guard let lease = acquireFileLock("state") else { return nil }
        defer { close(lease) }
        guard load(), allowHeld || ownershipVerified else { return nil }
        return update()
    }

    private func protectedOperation() -> UUID? {
        if let inFlight { return inFlight }
        guard shared else { return nil }
        guard let probe = acquireFileLock("replay", nonblocking: true) else { return items.first?.id }
        close(probe)
        return nil
    }

    private func acquireFileLock(_ name: String, nonblocking: Bool = false) -> Int32? {
        guard let fileURL else { return nil }
        let lockURL = fileURL.appendingPathExtension(name + "-lock")
        do {
            try FileManager.default.createDirectory(at: lockURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        } catch { return nil }
        let fd = open(lockURL.path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return nil }
        if flock(fd, LOCK_EX | (nonblocking ? LOCK_NB : 0)) == 0 { return fd }
        close(fd)
        return nil
    }

    private func save() { _ = persist() }

    private func persist() -> Bool {
        guard !unreadable else { return false }
        guard let fileURL else { return true }
        let p = Persisted(items: items, idMap: idMap, nextTempId: nextTempId, sendingCreate: sendingCreate, owner: owner)
        do {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
            try enc.encode(p).write(to: fileURL, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    private func load() -> Bool {
        guard let fileURL else { return true }
        unreadable = false
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .secondsSince1970
        do {
            let p = try dec.decode(Persisted.self, from: Data(contentsOf: fileURL))
            items = p.items; idMap = p.idMap; nextTempId = min(p.nextTempId, -1)
            sendingCreate = p.sendingCreate
            owner = p.owner
            return true
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            if shared {
                items = []; idMap = [:]; nextTempId = -1
                owner = nil; sendingCreate = nil
            }
            return true
        } catch {
            unreadable = true
            return false
        }
    }
}
