import Foundation

/// Rule from the `autotracker_rules` preference: when the frontmost window matches `keyword`, suggest
/// tracking `projectId` with `description`.
public struct AutoTrackRule: Codable, Equatable, Identifiable, Sendable {
    public var keyword: String
    public var projectId: Int?
    public var description: String
    public var id: String { keyword.lowercased() }
    enum CodingKeys: String, CodingKey { case keyword, description; case projectId = "project_id" }
    public init(keyword: String, projectId: Int? = nil, description: String = "") {
        self.keyword = keyword; self.projectId = projectId; self.description = description
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        keyword = try c.decode(String.self, forKey: .keyword)
        projectId = try c.decodeIfPresent(Int.self, forKey: .projectId)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
    }

    public static func decodeList(_ value: JSONValue?) -> [AutoTrackRule] {
        guard let arr = value?.arrayValue else { return [] }
        return arr.compactMap { v in
            guard let d = try? JSONEncoder().encode(v) else { return nil }
            return try? JSONDecoder().decode(AutoTrackRule.self, from: d)
        }
    }
    public static func encodeList(_ rules: [AutoTrackRule]) -> JSONValue {
        let data = (try? JSONEncoder().encode(rules)) ?? Data("[]".utf8)
        return (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .array([])
    }
}

public enum AutoTracker {
    /// First rule whose keyword occurs (case/diacritic-insensitive) in the app name or window title.
    public static func match(appName: String, windowTitle: String?, rules: [AutoTrackRule]) -> AutoTrackRule? {
        let haystack = [appName, windowTitle ?? ""].joined(separator: "\n")
        return rules.first { r in
            let k = r.keyword.trimmingCharacters(in: .whitespaces)
            return !k.isEmpty && haystack.range(of: k, options: [.caseInsensitive, .diacriticInsensitive]) != nil
        }
    }
}

/// Avoids nagging: one suggestion per rule per cooldown window, and none while a timer runs.
public struct AutoTrackGate: Sendable {
    public var cooldown: TimeInterval
    private var lastSuggested: [String: Date] = [:]
    public init(cooldown: TimeInterval = 30 * 60) { self.cooldown = cooldown }

    public mutating func shouldSuggest(_ rule: AutoTrackRule, now: Date, timerRunning: Bool) -> Bool {
        guard !timerRunning else { return false }
        if let last = lastSuggested[rule.id], now.timeIntervalSince(last) < cooldown { return false }
        lastSuggested[rule.id] = now
        return true
    }
}
