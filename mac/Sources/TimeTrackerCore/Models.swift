import Foundation

public struct TTUser: Codable, Equatable, Sendable {
    public var id: Int
    public var email: String?
    public var fullname: String?
    public var timezone: String?
    public var defaultWorkspaceId: Int?
    public var beginningOfWeek: Int?
    enum CodingKeys: String, CodingKey {
        case id, email, fullname, timezone
        case defaultWorkspaceId = "default_workspace_id"
        case beginningOfWeek = "beginning_of_week"
    }
    public init(id: Int, email: String? = nil, fullname: String? = nil, timezone: String? = nil,
                defaultWorkspaceId: Int? = nil, beginningOfWeek: Int? = nil) {
        self.id = id; self.email = email; self.fullname = fullname; self.timezone = timezone
        self.defaultWorkspaceId = defaultWorkspaceId; self.beginningOfWeek = beginningOfWeek
    }
    public var displayName: String { (fullname?.isEmpty == false ? fullname : nil) ?? email ?? "User \(id)" }
}

public struct TTWorkspace: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var name: String
    public var admin: Bool?
    public var reportLockedAt: String?
    enum CodingKeys: String, CodingKey { case id, name, admin; case reportLockedAt = "report_locked_at" }
}

public struct TTSession: Codable, Equatable, Sendable {
    public var user: TTUser
    public var workspaces: [TTWorkspace]
    public var apiBaseUrl: String?
    public var webBaseUrl: String?
    enum CodingKeys: String, CodingKey {
        case user, workspaces
        case apiBaseUrl = "api_base_url"
        case webBaseUrl = "web_base_url"
    }
}

public struct TTProject: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var workspaceId: Int?
    public var clientId: Int?
    public var name: String
    public var color: String?
    public var active: Bool?
    public var billable: Bool?
    public var isPrivate: Bool?
    public var clientName: String?
    enum CodingKeys: String, CodingKey {
        case id, name, color, active, billable
        case workspaceId = "workspace_id"
        case clientId = "client_id"
        case isPrivate = "is_private"
        case clientName = "client_name"
    }
    public init(id: Int, name: String, workspaceId: Int? = nil, clientId: Int? = nil, color: String? = nil,
                active: Bool? = true, billable: Bool? = nil, isPrivate: Bool? = nil, clientName: String? = nil) {
        self.id = id; self.name = name; self.workspaceId = workspaceId; self.clientId = clientId; self.color = color
        self.active = active; self.billable = billable; self.isPrivate = isPrivate; self.clientName = clientName
    }
}

public struct TTClient: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var name: String
    public var archived: Bool?
    public init(id: Int, name: String, archived: Bool? = false) { self.id = id; self.name = name; self.archived = archived }
}

public struct TTTag: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var name: String
    public var workspaceId: Int?

    enum CodingKeys: String, CodingKey {
        case id, name
        case workspaceId = "workspace_id"
    }

    public init(id: Int, name: String, workspaceId: Int? = nil) {
        self.id = id; self.name = name; self.workspaceId = workspaceId
    }
}

public struct TTFavorite: Codable, Equatable, Identifiable, Sendable {
    public var favoriteId: Int
    public var workspaceId: Int?
    public var description: String?
    public var projectId: Int?
    public var taskId: Int?
    public var tagIds: [Int]?
    public var billable: Bool?
    public var rank: Int?
    public var id: Int { favoriteId }
    enum CodingKeys: String, CodingKey {
        case favoriteId = "favorite_id", id
        case workspaceId = "workspace_id", description
        case projectId = "project_id", taskId = "task_id", tagIds = "tag_ids", billable, rank
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // Servers disagree on `favorite_id` vs `id`; accept either.
        favoriteId = try c.decodeIfPresent(Int.self, forKey: .favoriteId) ?? c.decodeIfPresent(Int.self, forKey: .id) ?? 0
        workspaceId = try c.decodeIfPresent(Int.self, forKey: .workspaceId)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        projectId = try c.decodeIfPresent(Int.self, forKey: .projectId)
        taskId = try c.decodeIfPresent(Int.self, forKey: .taskId)
        tagIds = try c.decodeIfPresent([Int].self, forKey: .tagIds)
        billable = try c.decodeIfPresent(Bool.self, forKey: .billable)
        rank = try c.decodeIfPresent(Int.self, forKey: .rank)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(favoriteId, forKey: .favoriteId)
        try c.encodeIfPresent(workspaceId, forKey: .workspaceId)
        try c.encodeIfPresent(description, forKey: .description)
        try c.encodeIfPresent(projectId, forKey: .projectId)
        try c.encodeIfPresent(taskId, forKey: .taskId)
        try c.encodeIfPresent(tagIds, forKey: .tagIds)
        try c.encodeIfPresent(billable, forKey: .billable)
        try c.encodeIfPresent(rank, forKey: .rank)
    }
}

/// A time entry. Running entries have `stop == nil` and a negative duration (`-start_epoch`).
public struct TTTimeEntry: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var workspaceId: Int
    public var projectId: Int?
    public var taskId: Int?
    public var billable: Bool
    public var start: Date
    public var stop: Date?
    public var duration: Int
    public var description: String
    public var tagIds: [Int]
    public var tags: [String]
    public var userId: Int?
    public var at: Date?
    public var serverDeletedAt: Date?
    public var source: String?
    public var createdWith: String?

    enum CodingKeys: String, CodingKey {
        case id, billable, start, stop, duration, description, tags, at, source
        case createdWith = "created_with"
        case workspaceId = "workspace_id", projectId = "project_id", taskId = "task_id"
        case tagIds = "tag_ids", userId = "user_id", serverDeletedAt = "server_deleted_at"
        case wid, pid, uid
    }

    public init(id: Int, workspaceId: Int, projectId: Int? = nil, taskId: Int? = nil, billable: Bool = false,
                start: Date, stop: Date? = nil, description: String = "", tagIds: [Int] = [], tags: [String] = [],
                userId: Int? = nil, at: Date? = nil, serverDeletedAt: Date? = nil,
                source: String? = nil, createdWith: String? = nil) {
        self.id = id; self.workspaceId = workspaceId; self.projectId = projectId; self.taskId = taskId
        self.billable = billable; self.start = start; self.stop = stop; self.description = description
        self.tagIds = tagIds; self.tags = tags; self.userId = userId; self.at = at; self.serverDeletedAt = serverDeletedAt
        self.source = source; self.createdWith = createdWith
        self.duration = stop.map { Int($0.timeIntervalSince(start)) } ?? -Int(start.timeIntervalSince1970)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        workspaceId = try c.decodeIfPresent(Int.self, forKey: .workspaceId) ?? c.decodeIfPresent(Int.self, forKey: .wid) ?? 0
        projectId = try c.decodeIfPresent(Int.self, forKey: .projectId) ?? c.decodeIfPresent(Int.self, forKey: .pid)
        taskId = try c.decodeIfPresent(Int.self, forKey: .taskId)
        billable = try c.decodeIfPresent(Bool.self, forKey: .billable) ?? false
        guard let s = TTDate.parse(try c.decode(String.self, forKey: .start)) else {
            throw DecodingError.dataCorruptedError(forKey: .start, in: c, debugDescription: "Bad start date")
        }
        start = s
        if let raw = try c.decodeIfPresent(String.self, forKey: .stop) { stop = TTDate.parse(raw) } else { stop = nil }
        duration = try c.decodeIfPresent(Int.self, forKey: .duration) ?? (stop.map { Int($0.timeIntervalSince(s)) } ?? -Int(s.timeIntervalSince1970))
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        tagIds = try c.decodeIfPresent([Int].self, forKey: .tagIds) ?? []
        tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
        userId = try c.decodeIfPresent(Int.self, forKey: .userId) ?? c.decodeIfPresent(Int.self, forKey: .uid)
        at = (try c.decodeIfPresent(String.self, forKey: .at)).flatMap(TTDate.parse)
        serverDeletedAt = (try c.decodeIfPresent(String.self, forKey: .serverDeletedAt)).flatMap(TTDate.parse)
        source = try c.decodeIfPresent(String.self, forKey: .source)
        createdWith = try c.decodeIfPresent(String.self, forKey: .createdWith)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(workspaceId, forKey: .workspaceId)
        try c.encodeIfPresent(projectId, forKey: .projectId)
        try c.encodeIfPresent(taskId, forKey: .taskId)
        try c.encode(billable, forKey: .billable)
        try c.encode(TTDate.format(start), forKey: .start)
        try c.encodeIfPresent(stop.map(TTDate.format), forKey: .stop)
        try c.encode(duration, forKey: .duration)
        try c.encode(description, forKey: .description)
        try c.encode(tagIds, forKey: .tagIds)
        try c.encode(tags, forKey: .tags)
        try c.encodeIfPresent(userId, forKey: .userId)
        try c.encodeIfPresent(at.map(TTDate.format), forKey: .at)
        try c.encodeIfPresent(serverDeletedAt.map(TTDate.format), forKey: .serverDeletedAt)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encodeIfPresent(createdWith, forKey: .createdWith)
    }

    public var isRunning: Bool { stop == nil }
    public var isDeleted: Bool { serverDeletedAt != nil }
    /// True while the id is a locally generated placeholder awaiting server sync.
    public var isLocalOnly: Bool { id < 0 }

    /// Elapsed seconds (running entries count up to `now`).
    public func elapsed(now: Date = Date()) -> Int {
        if let stop { return max(0, Int(stop.timeIntervalSince(start))) }
        return max(0, Int(now.timeIntervalSince(start)))
    }
}

/// A desktop entry selected before a dialog or task can yield to a change of account.
public struct ScopedTimeEntry: Identifiable, Sendable {
    public let entry: TTTimeEntry
    public let account: UUID
    public var id: Int { entry.id }

    public init(entry: TTTimeEntry, account: UUID) {
        self.entry = entry
        self.account = account
    }

    public func belongs(to currentAccount: UUID, userId: Int?, workspaces: Set<Int>) -> Bool {
        guard let userId else { return false }
        return account == currentAccount && entry.userId == userId && workspaces.contains(entry.workspaceId)
    }
}

/// Payload to create (or start, when `stop == nil`) an entry.
public struct NewEntry: Codable, Equatable, Sendable {
    public var workspaceId: Int
    public var description: String
    public var projectId: Int?
    public var taskId: Int?
    public var tagIds: [Int]
    public var tags: [String]
    public var billable: Bool
    public var start: Date
    public var stop: Date?
    public init(workspaceId: Int, description: String = "", projectId: Int? = nil, taskId: Int? = nil,
                tagIds: [Int] = [], tags: [String] = [], billable: Bool = false, start: Date, stop: Date? = nil) {
        self.workspaceId = workspaceId; self.description = description; self.projectId = projectId; self.taskId = taskId
        self.tagIds = tagIds; self.tags = tags; self.billable = billable; self.start = start; self.stop = stop
    }
    public init(copying e: TTTimeEntry, start: Date, stop: Date? = nil) {
        self.init(workspaceId: e.workspaceId, description: e.description, projectId: e.projectId, taskId: e.taskId,
                  tagIds: e.tagIds, tags: [], billable: e.billable, start: start, stop: stop)
    }
}

/// Partial update for an entry; nil fields are left unchanged. `clearProject` sets project_id to null.
public struct EntryPatch: Codable, Equatable, Sendable {
    public var description: String?
    public var projectId: Int?
    public var clearProject: Bool
    public var tagIds: [Int]?
    public var billable: Bool?
    public var start: Date?
    public var stop: Date?
    /// Values the client last saw from the server for the fields it changes (sent as `_base` so the server
    /// can merge per field instead of overwriting newer remote edits). See `EntryPatch.recordingBase(from:)`.
    public var base: [String: JSONValue]?
    public init(description: String? = nil, projectId: Int? = nil, clearProject: Bool = false, tagIds: [Int]? = nil,
                billable: Bool? = nil, start: Date? = nil, stop: Date? = nil, base: [String: JSONValue]? = nil) {
        self.description = description; self.projectId = projectId; self.clearProject = clearProject
        self.tagIds = tagIds; self.billable = billable; self.start = start; self.stop = stop; self.base = base
    }
    public var isEmpty: Bool {
        description == nil && projectId == nil && !clearProject && tagIds == nil && billable == nil && start == nil && stop == nil
    }
    /// Later patches win field by field.
    public func merged(with later: EntryPatch) -> EntryPatch {
        var m = self
        if let v = later.description { m.description = v }
        if later.clearProject { m.clearProject = true; m.projectId = nil }
        else if let v = later.projectId { m.projectId = v; m.clearProject = false }
        if let v = later.tagIds { m.tagIds = v }
        if let v = later.billable { m.billable = v }
        if let v = later.start { m.start = v }
        if let v = later.stop { m.stop = v }
        // The oldest observation of a field is the one the server still has to be compared against.
        if let lb = later.base {
            var b = m.base ?? [:]
            for (k, v) in lb where b[k] == nil { b[k] = v }
            m.base = b
        }
        return m
    }
    public func apply(to e: TTTimeEntry) -> TTTimeEntry {
        var r = e
        if let v = description { r.description = v }
        if clearProject { r.projectId = nil } else if let v = projectId { r.projectId = v }
        if let v = tagIds { r.tagIds = v }
        if let v = billable { r.billable = v }
        if let v = start { r.start = v }
        if let v = stop { r.stop = v }
        r.duration = r.stop.map { Int($0.timeIntervalSince(r.start)) } ?? -Int(r.start.timeIntervalSince1970)
        return r
    }
}

public struct ReminderAlert: Codable, Equatable, Sendable {
    public var message: String?
    public init(message: String? = nil) { self.message = message }
}

/// `GET /tt/v1/reminders/status`
public struct ReminderStatus: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case ok, due, overdue, onLeave = "on_leave", unknown }
    public var date: String?
    public var hours: Double?
    public var state: State
    public var deadline: Date?
    public var deadlineLabel: String?
    public var halfDayThresholdHours: Double?
    public var consequence: String?
    public var todayHours: Double?
    enum CodingKeys: String, CodingKey {
        case date, hours, state, deadline, consequence
        case deadlineLabel = "deadline_label"
        case halfDayThresholdHours = "half_day_threshold_hours"
        case todayHours = "today_hours"
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        date = try c.decodeIfPresent(String.self, forKey: .date)
        hours = try c.decodeIfPresent(Double.self, forKey: .hours)
        state = (try? c.decodeIfPresent(State.self, forKey: .state)) ?? .unknown
        deadline = (try c.decodeIfPresent(String.self, forKey: .deadline)).flatMap(TTDate.parse)
        deadlineLabel = try c.decodeIfPresent(String.self, forKey: .deadlineLabel)
        halfDayThresholdHours = try c.decodeIfPresent(Double.self, forKey: .halfDayThresholdHours)
        consequence = try c.decodeIfPresent(String.self, forKey: .consequence)
        todayHours = try c.decodeIfPresent(Double.self, forKey: .todayHours)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(date, forKey: .date)
        try c.encodeIfPresent(hours, forKey: .hours)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(deadline.map(TTDate.format), forKey: .deadline)
        try c.encodeIfPresent(deadlineLabel, forKey: .deadlineLabel)
        try c.encodeIfPresent(halfDayThresholdHours, forKey: .halfDayThresholdHours)
        try c.encodeIfPresent(consequence, forKey: .consequence)
        try c.encodeIfPresent(todayHours, forKey: .todayHours)
    }
    public init(state: State, deadline: Date?, deadlineLabel: String?) {
        self.state = state; self.deadline = deadline; self.deadlineLabel = deadlineLabel
    }
}

/// Parsed `timetracker://connect?token=...&base=...`
public struct ConnectLink: Equatable, Sendable {
    public var token: String
    public var base: URL?
    public init?(url: URL) {
        guard url.scheme?.lowercased() == "timetracker", url.host?.lowercased() == "connect",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let token = items.first(where: { $0.name == "token" })?.value, !token.isEmpty else { return nil }
        self.token = token
        if let b = items.first(where: { $0.name == "base" })?.value, let u = URL(string: b), ["http", "https"].contains(u.scheme?.lowercased() ?? "") {
            base = u
        } else { base = nil }
    }
}
