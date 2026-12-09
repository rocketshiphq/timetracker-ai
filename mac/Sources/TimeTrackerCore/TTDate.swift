import Foundation

/// RFC 3339 parsing/formatting tolerant of the shapes the API returns
/// (`2026-09-15T14:55:00+00:00`, `...Z`, with or without fractional seconds).
public enum TTDate {
    private static let lock = NSLock()
    nonisolated(unsafe) private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f
    }()
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()

    public static func parse(_ s: String) -> Date? {
        lock.lock(); defer { lock.unlock() }
        return plain.date(from: s) ?? fractional.date(from: s)
    }

    /// UTC, whole seconds: `2026-09-15T14:55:00Z`.
    public static func format(_ d: Date) -> String {
        lock.lock(); defer { lock.unlock() }
        return plain.string(from: Date(timeIntervalSince1970: d.timeIntervalSince1970.rounded(.down)))
    }
}
