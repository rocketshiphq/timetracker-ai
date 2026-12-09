import AppKit
import Foundation
import Sparkle

/// Sparkle 2 auto-updates. Only starts when running from a real .app bundle.
@MainActor
final class Updater: NSObject, SPUUpdaterDelegate, ObservableObject {
    private var controller: SPUStandardUpdaterController?
    private let settings: AppSettings

    init(settings: AppSettings) {
        self.settings = settings
        super.init()
        guard Bundle.main.bundleURL.pathExtension == "app", Self.updatesConfigured else { return }
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
        controller?.updater.automaticallyChecksForUpdates = settings.data.autoCheckUpdates
    }

    var available: Bool { controller != nil }

    /// Updates need a feed URL and a Sparkle public key in Info.plist (set from the organization config at build time).
    private static var updatesConfigured: Bool {
        ["SUFeedURL", "SUPublicEDKey"].allSatisfy { !((Bundle.main.infoDictionary?[$0] as? String) ?? "").isEmpty }
    }

    func checkForUpdates() {
        if let controller { controller.checkForUpdates(nil) }
        else {
            let a = NSAlert()
            if Bundle.main.bundleURL.pathExtension == "app" && !Self.updatesConfigured {
                a.messageText = "Automatic updates are not configured"
                a.informativeText = "This build has no update feed. Install new versions from your organization's download page."
            } else {
                a.messageText = "Updates are available in the installed app"
                a.informativeText = "Run the app from /Applications to check for updates."
            }
            a.runModal()
        }
    }

    func applySettings() {
        controller?.updater.automaticallyChecksForUpdates = settings.data.autoCheckUpdates
    }

    nonisolated func allowedChannels(for updater: SPUUpdater) -> Set<String> {
        // Read synchronously: UserDefaults is thread-safe and this avoids hopping to the main actor.
        if let d = UserDefaults.standard.data(forKey: AppSettings.defaultsKey), SettingsData.decode(from: d).betaChannel { return ["beta"] }
        return []
    }
}
