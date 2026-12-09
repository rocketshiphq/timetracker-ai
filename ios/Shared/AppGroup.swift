import Foundation

/// Storage shared between the app, the widget extension and App Intents.
enum AppGroup {
    /// Both come from Info.plist (`TTAppGroup`, `TTKeychainService`, derived from the organization's bundle id at project generation).
    static let id = plistString("TTAppGroup") ?? "group.com.example.timetracker"
    static let keychainService = plistString("TTKeychainService") ?? "com.example.timetracker"

    private static func plistString(_ key: String) -> String? {
        guard let value = (Bundle.main.object(forInfoDictionaryKey: key) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty, !value.hasPrefix("$(") else { return nil }
        return value
    }

    /// The App Group container, or Application Support when the group is unavailable (unit tests, unsigned builds).
    static var containerURL: URL {
        if let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id) { return url }
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("TimeTrackerShared", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static var defaults: UserDefaults { UserDefaults(suiteName: id) ?? .standard }
    static var queueURL: URL { containerURL.appendingPathComponent("offline-queue.json") }
    static var cacheURL: URL { containerURL.appendingPathComponent("cache.json") }
}
