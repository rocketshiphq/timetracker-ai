import Foundation
import TimeTrackerCore
@testable import TimeTracker

func date(_ s: String) -> Date { TTDate.parse(s)! }

func gregorian(_ tz: String = "UTC", firstWeekday: Int = 2) -> Calendar {
    var c = Calendar(identifier: .gregorian); c.timeZone = TimeZone(identifier: tz)!; c.firstWeekday = firstWeekday; return c
}

func entry(_ id: Int, _ start: String, _ stop: String? = nil, desc: String = "Work", project: Int? = 7, tags: [Int] = [], billable: Bool = false) -> TTTimeEntry {
    TTTimeEntry(id: id, workspaceId: 100, projectId: project, billable: billable, start: date(start), stop: stop.map(date), description: desc, tagIds: tags)
}

/// Simulates the Time Tracker server for AppModel tests.
final class FakeServer: HTTPTransport, @unchecked Sendable {
    struct Call: Equatable { var method: String; var path: String; var body: String }
    private let lock = NSLock()
    private(set) var calls: [Call] = []
    var online = true
    var projectWorkspaceId = 100
    var entries: [[String: Any]] = []
    var nextId = 5000
    var rejectToken = false
    var offlineReplayAvailable = true
    var loseNextCreateResponse = false
    private var createReceipts: [String: (id: Int, body: String)] = [:]
    var reminder: [String: Any] = ["state": "ok"]

    func callsMatching(_ method: String, _ prefix: String) -> [Call] {
        lock.lock(); defer { lock.unlock() }
        return calls.filter { $0.method == method && $0.path.hasPrefix(prefix) }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url!.path
        let method = request.httpMethod ?? "GET"
        let bodyText = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        lock.lock(); calls.append(Call(method: method, path: path, body: bodyText)); lock.unlock()
        if !online { throw APIError.network("offline") }
        func reply(_ status: Int, _ obj: Any) -> (Data, HTTPURLResponse) {
            let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.fragmentsAllowed])) ?? Data()
            return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
        if rejectToken { return reply(403, "Incorrect username and/or password") }
        let body = (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
        switch (method, path) {
        case ("GET", "/tt/v1/session"):
            return reply(200, ["user": ["id": 1, "email": "demo@example.com", "fullname": "Demo Member", "default_workspace_id": 100, "beginning_of_week": 1],
                               "workspaces": [["id": 100, "name": "Demo"]], "web_base_url": "https://web.example.com"])
        case ("GET", "/api/v9/me/projects"):
            return reply(200, [["id": 7, "workspace_id": projectWorkspaceId, "name": "Website", "color": "#1A9E9E", "client_id": 1, "active": true]])
        case ("GET", "/api/v9/me/clients"): return reply(200, [["id": 1, "name": "Acme"]])
        case ("GET", "/api/v9/me/tags"): return reply(200, [["id": 3, "name": "deep work"]])
        case ("GET", "/api/v9/me/favorites"): return reply(200, [])
        case ("GET", "/api/v9/me/preferences"): return reply(200, [String: Any]())
        case ("GET", "/tt/v1/reminders/status"): return reply(200, reminder)
        case ("GET", "/api/v9/me/time_entries/current"):
            return reply(200, entries.first { $0["stop"] == nil || $0["stop"] is NSNull } ?? NSNull())
        case ("GET", "/api/v9/me/time_entries"): return reply(200, entries)
        case ("POST", _) where path.hasSuffix("/time_entries") || path.hasSuffix("/offline-replay/v1"):
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let offlineId = query.first(where: { $0.name == "offline_id" })?.value
            if path.hasSuffix("/offline-replay/v1") {
                guard offlineReplayAvailable else { return reply(404, "Not Found") }
                guard query.contains(URLQueryItem(name: "expected_user_id", value: "1")),
                      query.contains(URLQueryItem(name: "operation", value: "create")),
                      let offlineId else { return reply(400, "A scoped create needs its account and operation ID.") }
                if let receipt = createReceipts[offlineId], let existing = entries.first(where: { ($0["id"] as? Int) == receipt.id }) {
                    guard bodyText == receipt.body else { return reply(409, "A retry changed its offline create body.") }
                    return reply(200, existing)
                }
            }
            guard let projectId = body["project_id"] as? Int, projectId > 0 else {
                return reply(400, TimerActions.projectRequiredMessage)
            }
            nextId += 1
            // Starting a timer stops the running one at the new start.
            for i in entries.indices where entries[i]["stop"] == nil { entries[i]["stop"] = body["start"]; entries[i]["duration"] = 1 }
            var e = body; e["id"] = nextId; e["workspace_id"] = 100; e["user_id"] = 1
            if body["stop"] == nil { e.removeValue(forKey: "stop") }
            entries.append(e)
            if let offlineId { createReceipts[offlineId] = (nextId, bodyText) }
            if loseNextCreateResponse {
                loseNextCreateResponse = false
                throw APIError.network("Response was lost")
            }
            return reply(200, e)
        case ("PUT", _) where path.contains("/time_entries/"):
            let id = Int(path.split(separator: "/").last!)!
            guard let i = entries.firstIndex(where: { ($0["id"] as? Int) == id }) else { return reply(404, "Not found") }
            for (k, v) in body where k != "_base" { entries[i][k] = v }
            return reply(200, entries[i])
        case ("DELETE", _) where path.contains("/time_entries/"):
            let id = Int(path.split(separator: "/").last!)!
            entries.removeAll { ($0["id"] as? Int) == id }
            return reply(200, "")
        default: return reply(404, "unhandled \(method) \(path)")
        }
    }

    func seed(id: Int, start: String, stop: String?, desc: String, project: Int? = 7) {
        var e: [String: Any] = ["id": id, "workspace_id": 100, "start": start, "description": desc, "duration": 3600, "billable": false, "tag_ids": [Int]()]
        if let stop { e["stop"] = stop }
        if let project { e["project_id"] = project }
        entries.append(e)
    }
}

@MainActor
func makeModel(server: FakeServer, signedIn: Bool = true, now: @escaping () -> Date = { Date() },
               notifier: NotificationScheduling? = nil) -> AppModel {
    let defaults = UserDefaults(suiteName: "tt.tests.\(UUID().uuidString)")!
    let creds = InMemoryCredentialStore(signedIn ? Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok") : nil)
    return AppModel(credentials: creds, transport: server, queue: OfflineQueue(), defaults: defaults, notifier: notifier, clock: now)
}
