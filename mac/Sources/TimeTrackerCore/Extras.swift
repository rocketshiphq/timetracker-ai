import Foundation

/// Pending shared-entry invitation (`GET /tt/v1/me/entry_invitations`).
public struct EntryInvitation: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var status: String?
    public var senderName: String?
    public var timeEntry: TTTimeEntry?
    enum CodingKeys: String, CodingKey { case id, status; case senderName = "sender_name"; case timeEntry = "time_entry" }
}

/// Goal with progress (`GET /tt/v1/me/goals`).
public struct Goal: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var name: String
    public var targetSeconds: Int
    public var recurrence: String       // daily | weekly
    public var comparison: String?      // more_than | less_than
    public var trackedSeconds: Int
    public var progressPct: Double?
    public var met: Bool?
    enum CodingKeys: String, CodingKey {
        case id, name, recurrence, comparison, met
        case targetSeconds = "target_seconds", trackedSeconds = "tracked_seconds", progressPct = "progress_pct"
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? "Goal"
        targetSeconds = try c.decodeIfPresent(Int.self, forKey: .targetSeconds) ?? 0
        recurrence = try c.decodeIfPresent(String.self, forKey: .recurrence) ?? "daily"
        comparison = try c.decodeIfPresent(String.self, forKey: .comparison)
        trackedSeconds = try c.decodeIfPresent(Int.self, forKey: .trackedSeconds) ?? 0
        progressPct = try c.decodeIfPresent(Double.self, forKey: .progressPct)
        met = try c.decodeIfPresent(Bool.self, forKey: .met)
    }
    public var fraction: Double { targetSeconds > 0 ? min(1, Double(trackedSeconds) / Double(targetSeconds)) : 0 }
    public var isLimit: Bool { comparison == "less_than" }
}

/// Incremental server-sent-events parser. Feed it one line at a time (without the newline).
public struct SSEParser: Sendable {
    public struct Event: Equatable, Sendable { public var name: String; public var id: String?; public var data: String }
    private var name = "message", id: String?, data: [String] = []
    public private(set) var lastId: String?
    public init() {}
    public mutating func feed(line: String) -> Event? {
        if line.isEmpty {
            defer { name = "message"; data = [] ; id = nil }
            guard !data.isEmpty else { return nil }
            if let id { lastId = id }
            return Event(name: name, id: id, data: data.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil }   // comment / heartbeat
        let parts = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        let field = String(parts[0])
        var value = parts.count > 1 ? String(parts[1]) : ""
        if value.hasPrefix(" ") { value.removeFirst() }
        switch field {
        case "event": name = value
        case "data": data.append(value)
        case "id": id = value
        default: break
        }
        return nil
    }
}

/// "Start tracking <event>?" smart reminder logic for calendar events.
public enum CalendarReminder {
    public struct Candidate: Equatable, Sendable {
        public var id: String; public var title: String; public var start: Date
        public init(id: String, title: String, start: Date) { self.id = id; self.title = title; self.start = start }
    }
    /// Events that started within the last `window` seconds (or start within `lead`), not yet notified, with no timer running.
    public static func due(_ events: [Candidate], now: Date, notified: Set<String>, timerRunning: Bool,
                           window: TimeInterval = 120, lead: TimeInterval = 15) -> [Candidate] {
        guard !timerRunning else { return [] }
        return events.filter { !notified.contains($0.id) && $0.start <= now.addingTimeInterval(lead) && now.timeIntervalSince($0.start) <= window }
    }
}

public extension APIError {
    /// Workspace "required fields" validation (HTTP 400 "Fill out the required fields: ...").
    var requiredFieldsMessage: String? {
        if case .http(let status, let message) = self, status == 400, message.localizedCaseInsensitiveContains("required fields") { return message }
        return nil
    }
}

public extension EntryPatch {
    /// Returns a copy whose `base` holds `entry`'s current values for every field this patch changes
    /// (`description, project_id, tag_ids, billable, start, stop`). Existing base values are kept.
    func recordingBase(from entry: TTTimeEntry) -> EntryPatch {
        var b = base ?? [:]
        func put(_ key: String, _ value: JSONValue) { if b[key] == nil { b[key] = value } }
        if description != nil { put("description", .string(entry.description)) }
        if projectId != nil || clearProject { put("project_id", entry.projectId.map { .number(Double($0)) } ?? .null) }
        if tagIds != nil { put("tag_ids", .array(entry.tagIds.map { .number(Double($0)) })) }
        if billable != nil { put("billable", .bool(entry.billable)) }
        if start != nil { put("start", .string(TTDate.format(entry.start))) }
        if stop != nil { put("stop", entry.stop.map { .string(TTDate.format($0)) } ?? .null) }
        var r = self
        r.base = b.isEmpty ? nil : b
        return r
    }
}
