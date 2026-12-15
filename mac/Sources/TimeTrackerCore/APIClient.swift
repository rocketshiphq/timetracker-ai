import Foundation

public enum APIError: Error, Equatable, LocalizedError {
    case network(String)
    case http(status: Int, message: String)
    case unauthorized
    case decoding(String)
    case notConfigured

    /// Worth retrying later (offline, timeouts, 5xx, rate limit).
    public var isTransient: Bool {
        switch self {
        case .network, .notConfigured: return true
        case .http(let status, _): return status >= 500 || status == 429 || status == 408
        case .unauthorized, .decoding: return false
        }
    }
    public var errorDescription: String? {
        switch self {
        case .network(let m): return "Network error: \(m)"
        case .http(let s, let m): return "Server error \(s): \(m)"
        case .unauthorized: return "The API token was rejected. Reconnect in Settings."
        case .decoding(let m): return "Unexpected server response: \(m)"
        case .notConfigured: return "Not connected to a Time Tracker server."
        }
    }
}

public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    public let session: URLSession
    public init(session: URLSession = URLSessionTransport.makeSession()) { self.session = session }
    public static func makeSession() -> URLSession {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 15
        c.timeoutIntervalForResource = 30
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }
    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, resp) = try await session.data(for: request)
            guard let http = resp as? HTTPURLResponse else { throw APIError.network("No HTTP response") }
            return (data, http)
        } catch let e as APIError { throw e }
        catch { throw APIError.network(error.localizedDescription) }
    }
}

/// Toggl v9 compatible client plus the `/tt/v1` extensions. See docs/API.md.
public struct APIClient: Sendable {
    public let baseURL: URL
    public let token: String
    public let transport: HTTPTransport
    public static let createdWith = "Time Tracker for Mac"

    public init(baseURL: URL, token: String, transport: HTTPTransport = URLSessionTransport()) {
        self.baseURL = baseURL; self.token = token; self.transport = transport
    }

    // MARK: plumbing

    public static func basicAuth(token: String) -> String {
        "Basic " + Data("\(token):api_token".utf8).base64EncodedString()
    }

    func url(_ path: String, query: [(String, String)] = []) -> URL {
        var s = baseURL.absoluteString
        while s.hasSuffix("/") { s.removeLast() }
        var comps = URLComponents(string: s + path) ?? URLComponents()
        if !query.isEmpty { comps.queryItems = query.map { URLQueryItem(name: $0.0, value: $0.1) } }
        return comps.url ?? baseURL
    }

    func request(_ method: String, _ path: String, query: [(String, String)] = [], body: Any? = nil) throws -> URLRequest {
        var r = URLRequest(url: url(path, query: query))
        r.httpMethod = method
        r.setValue(Self.basicAuth(token: token), forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            r.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return r
    }

    func perform(_ req: URLRequest) async throws -> Data { try await performFull(req).0 }

    func performFull(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, http) = try await transport.send(req)
        switch http.statusCode {
        case 200..<300: return (data, http)
        default:
            var msg = String(data: data, encoding: .utf8) ?? ""
            if let s = try? JSONDecoder().decode(String.self, from: data) { msg = s }
            // Toggl-style: 403 "Incorrect username and/or password"
            if http.statusCode == 401 || (http.statusCode == 403 && msg.localizedCaseInsensitiveContains("incorrect username")) {
                throw APIError.unauthorized
            }
            throw APIError.http(status: http.statusCode, message: msg)
        }
    }

    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw APIError.decoding("\(error)") }
    }

    // MARK: account

    public func session() async throws -> TTSession {
        let data = try await perform(request("GET", "/tt/v1/session"))
        return try decode(TTSession.self, from: data)
    }

    public func me() async throws -> TTUser {
        try decode(TTUser.self, from: try await perform(request("GET", "/api/v9/me")))
    }

    public func workspaces() async throws -> [TTWorkspace] {
        try decode([TTWorkspace].self, from: try await perform(request("GET", "/api/v9/me/workspaces")))
    }
    public func projects() async throws -> [TTProject] {
        try decode([TTProject].self, from: try await perform(request("GET", "/api/v9/me/projects"))).filter { $0.active != false }
    }
    public func clients() async throws -> [TTClient] {
        try decode([TTClient].self, from: try await perform(request("GET", "/api/v9/me/clients")))
    }
    public func tags() async throws -> [TTTag] {
        try decode([TTTag].self, from: try await perform(request("GET", "/api/v9/me/tags")))
    }

    public func createTag(workspaceId: Int, name: String) async throws -> TTTag {
        let response = try await perform(request("POST", "/api/v9/workspaces/\(workspaceId)/tags", body: ["name": name]))
        return try decode(TTTag.self, from: response)
    }

    // MARK: entries

    /// Running entry or nil.
    public func currentEntry() async throws -> TTTimeEntry? {
        let data = try await perform(request("GET", "/api/v9/me/time_entries/current"))
        if data.isEmpty || String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) == "null" { return nil }
        return try decode(TTTimeEntry.self, from: data)
    }

    public func runningEntries() async throws -> [TTTimeEntry] {
        do {
            let data = try await perform(request("GET", "/api/v9/me/time_entries/running"))
            return try decode([TTTimeEntry].self, from: data)
        } catch APIError.http(let status, let message)
                    where status == 404 || (status == 422 && message.contains("te_id")) {
            // Older Time Tracker servers may match the numeric entry route instead.
            return try await currentEntry().map { [$0] } ?? []
        }
    }

    public func entry(id: Int) async throws -> TTTimeEntry {
        let data = try await perform(request("GET", "/api/v9/me/time_entries/\(id)"))
        return try decode(TTTimeEntry.self, from: data)
    }

    public func entries(from: Date, to: Date) async throws -> [TTTimeEntry] {
        let data = try await perform(request("GET", "/api/v9/me/time_entries",
                                             query: [("start_date", TTDate.format(from)), ("end_date", TTDate.format(to)),
                                                     ("meta", "true"), ("include_overlaps", "true")]))
        return try decode([TTTimeEntry].self, from: data)
    }

    /// Changes since `epoch`, including deletions (`server_deleted_at` set).
    public func entriesChanged(since epoch: Int) async throws -> [TTTimeEntry] {
        try decode([TTTimeEntry].self, from: try await perform(request("GET", "/api/v9/me/time_entries", query: [("since", String(epoch)), ("meta", "true")])))
    }

    public func createEntry(_ n: NewEntry) async throws -> TTTimeEntry {
        let data = try await perform(request("POST", "/api/v9/workspaces/\(n.workspaceId)/time_entries", body: entryCreateBody(n)))
        return try decode(TTTimeEntry.self, from: data)
    }

    public func replayCreate(_ entry: NewEntry, operation: UUID, userId: Int) async throws -> TTTimeEntry {
        let id = "tmp-" + operation.uuidString.lowercased().filter { $0 != "-" }
        let query = [("expected_user_id", String(userId)), ("operation", "create"), ("offline_id", id)]
        do {
            let path = "/api/v9/workspaces/\(entry.workspaceId)/offline-replay/v1"
            let data = try await perform(request("POST", path, query: query, body: entryCreateBody(entry)))
            guard let created = try? decode(TTTimeEntry.self, from: data), created.id > 0,
                  created.workspaceId == entry.workspaceId, created.userId == userId else {
                throw APIError.http(status: 503, message: "The server did not acknowledge the time entry.")
            }
            return created
        } catch APIError.http(let status, let message)
            where status == 405 || status == 404 && (message == "Not Found" || message == #"{"detail":"Not Found"}"#) {
            throw APIError.http(status: 503, message: "The server does not support offline sync yet.")
        }
    }

    private func entryCreateBody(_ n: NewEntry) -> [String: Any] {
        var body: [String: Any] = [
            "workspace_id": n.workspaceId,
            "description": n.description,
            "billable": n.billable,
            "start": TTDate.format(n.start),
            "created_with": Self.createdWith,
        ]
        if let stop = n.stop {
            body["stop"] = TTDate.format(stop)
            body["duration"] = Int(stop.timeIntervalSince(n.start))
        } else {
            body["duration"] = -1
        }
        if let p = n.projectId { body["project_id"] = p }
        if let t = n.taskId { body["task_id"] = t }
        if !n.tagIds.isEmpty { body["tag_ids"] = n.tagIds }
        if !n.tags.isEmpty { body["tags"] = n.tags }
        return body
    }

    /// Stops a running entry at `at` (defaults to now on the server) by updating its stop time.
    public func stopEntry(workspaceId: Int, id: Int, at: Date? = nil) async throws -> TTTimeEntry {
        if let at {
            return try await updateEntry(workspaceId: workspaceId, id: id, patch: EntryPatch(stop: at))
        }
        let data = try await perform(request("PATCH", "/api/v9/workspaces/\(workspaceId)/time_entries/\(id)/stop"))
        return try decode(TTTimeEntry.self, from: data)
    }

    /// Which fields the server applied or kept from a newer server value (`X-TT-Merge-*` response headers).
    public struct MergeInfo: Equatable, Sendable {
        public var applied: [String] = []
        public var keptServer: [String] = []
        public init(applied: [String] = [], keptServer: [String] = []) { self.applied = applied; self.keptServer = keptServer }
    }

    public func updateEntry(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry {
        try await updateEntryMerged(workspaceId: workspaceId, id: id, patch: patch).entry
    }

    /// PUT with `_base` (when the patch has one) so the server merges per field; returns the merge outcome.
    public func updateEntryMerged(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> (entry: TTTimeEntry, merge: MergeInfo) {
        var body: [String: Any] = [:]
        if let v = patch.description { body["description"] = v }
        if patch.clearProject { body["project_id"] = NSNull() } else if let v = patch.projectId { body["project_id"] = v }
        if let v = patch.tagIds { body["tag_ids"] = v }
        if let v = patch.billable {
            body["billable"] = v
        } else if patch.projectId != nil || patch.clearProject {
            body["_keep_billable"] = true
        }
        if let v = patch.start { body["start"] = TTDate.format(v) }
        if let v = patch.stop {
            body["stop"] = TTDate.format(v)
        }
        body["workspace_id"] = workspaceId
        if let base = patch.base, !base.isEmpty {
            body["_base"] = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(base))
        }
        let (data, http) = try await performFull(request("PUT", "/api/v9/workspaces/\(workspaceId)/time_entries/\(id)", body: body))
        func list(_ h: String) -> [String] {
            (http.value(forHTTPHeaderField: h) ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        }
        return (try decode(TTTimeEntry.self, from: data), MergeInfo(applied: list("X-TT-Merge-Applied"), keptServer: list("X-TT-Merge-Kept-Server")))
    }

    public func splitEntry(workspaceId: Int, id: Int, at: Date) async throws -> [TTTimeEntry] {
        let data = try await perform(request("POST", "/tt/v1/workspaces/\(workspaceId)/time_entries/\(id)/split",
                                             body: ["at": TTDate.format(at)]))
        return try decode([TTTimeEntry].self, from: data)
    }

    public func deleteEntry(workspaceId: Int, id: Int) async throws {
        _ = try await perform(request("DELETE", "/api/v9/workspaces/\(workspaceId)/time_entries/\(id)"))
    }

    // MARK: favourites, preferences, reminders

    public func favorites() async throws -> [TTFavorite] {
        try decode([TTFavorite].self, from: try await perform(request("GET", "/api/v9/me/favorites")))
    }

    public func preferences() async throws -> PreferencesDict {
        let data = try await perform(request("GET", "/api/v9/me/preferences"))
        return (try? JSONDecoder().decode(PreferencesDict.self, from: data)) ?? [:]
    }

    @discardableResult
    public func savePreferences(_ prefs: PreferencesDict) async throws -> PreferencesDict {
        let obj = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(prefs))
        let data = try await perform(request("POST", "/api/v9/me/preferences", body: obj))
        return (try? JSONDecoder().decode(PreferencesDict.self, from: data)) ?? prefs
    }

    public func reminderStatus() async throws -> ReminderStatus {
        try decode(ReminderStatus.self, from: try await perform(request("GET", "/tt/v1/reminders/status")))
    }

    // MARK: sharing, goals, live stream

    public func entryInvitations() async throws -> [EntryInvitation] {
        try decode([EntryInvitation].self, from: try await perform(request("GET", "/tt/v1/me/entry_invitations")))
    }

    public func respondToInvitation(id: Int, accept: Bool) async throws {
        _ = try await perform(request("POST", "/tt/v1/me/entry_invitations/\(id)/\(accept ? "accept" : "decline")"))
    }

    public func goals() async throws -> [Goal] {
        try decode([Goal].self, from: try await perform(request("GET", "/tt/v1/me/goals")))
    }

    /// Server-sent events with changed entries (incl. deletions). Finishes when the server ends the stream
    /// (about every 10 minutes); callers reconnect with the cursor they last saw.
    public func streamEntries(since epoch: Int) -> AsyncThrowingStream<[TTTimeEntry], Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var req = try self.request("GET", "/tt/v1/stream", query: [("since", String(epoch))])
                    req.timeoutInterval = 700
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    let (bytes, resp) = try await URLSession.shared.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse else { throw APIError.network("No HTTP response") }
                    guard http.statusCode == 200 else {
                        throw http.statusCode == 401 || http.statusCode == 403 ? APIError.unauthorized : APIError.http(status: http.statusCode, message: "stream")
                    }
                    var parser = SSEParser()
                    var line = [UInt8]()
                    for try await byte in bytes {
                        if byte == 10 {
                            let text = String(decoding: line, as: UTF8.self).trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
                            line.removeAll(keepingCapacity: true)
                            if let ev = parser.feed(line: text), ev.name == "time_entries",
                               let list = try? JSONDecoder().decode([TTTimeEntry].self, from: Data(ev.data.utf8)) {
                                continuation.yield(list)
                            }
                        } else { line.append(byte) }
                    }
                    continuation.finish()
                } catch is CancellationError { continuation.finish() }
                catch let e as APIError { continuation.finish(throwing: e) }
                catch { continuation.finish(throwing: APIError.network(error.localizedDescription)) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
