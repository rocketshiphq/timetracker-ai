import Foundation
import TimeTrackerCore

/// Turns what a person pastes (or what the `timetracker://connect` link carries) into credentials.
enum ConnectInput {
    enum Failure: Error, Equatable, LocalizedError {
        case badURL, missingToken
        var errorDescription: String? {
            switch self {
            case .badURL: return "Enter the server address, for example https://timetracker.example.com"
            case .missingToken: return "Paste your API token."
            }
        }
    }

    /// The organization's API server and web app, from Info.plist (`TTAPIBaseURL`, `TTWebBaseURL`); nil when not configured.
    static let defaultServer: URL? = configuredURL("TTAPIBaseURL")
    static let webBase: URL? = configuredURL("TTWebBaseURL")

    private static func configuredURL(_ key: String) -> URL? {
        guard let text = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
        return normalizedServer(text)
    }

    static func normalizedServer(_ s: String) -> URL? {
        var t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return nil }
        if !t.contains("://") { t = "https://" + t }
        while t.hasSuffix("/") { t.removeLast() }
        guard let u = URL(string: t), let scheme = u.scheme?.lowercased(), ["http", "https"].contains(scheme), u.host != nil else { return nil }
        return u
    }

    static func manual(server: String, token: String) -> Result<(URL, String), Failure> {
        guard let url = normalizedServer(server) else { return .failure(.badURL) }
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return .failure(.missingToken) }
        return .success((url, t))
    }

    /// `timetracker://connect?token=…&base=…`; a missing `base` falls back to `fallback` (the current or default server).
    static func link(_ url: URL, fallback: URL? = nil) -> (URL, String)? {
        guard let link = ConnectLink(url: url) else { return nil }
        guard let base = link.base ?? fallback ?? defaultServer else { return nil }
        return (base, link.token)
    }
}
