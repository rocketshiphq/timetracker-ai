import AppIntents
import SwiftUI
import TimeTrackerCore
import UserNotifications

@main
struct TimeTrackerApp: App {
    @StateObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    private let notificationDelegate = NotificationDelegate()

    init() {
        let testing = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        _model = StateObject(wrappedValue: testing
            ? AppModel(credentials: InMemoryCredentialStore(), queue: OfflineQueue(), defaults: UserDefaults(suiteName: "tt.tests") ?? .standard)
            : AppModel(credentials: KeychainCredentialStore(), notifier: NotificationScheduler(), activities: LiveActivityManager(),
                       cacheURL: AppGroup.cacheURL, monitorNetwork: true))
        UNUserNotificationCenter.current().delegate = notificationDelegate
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .onOpenURL { url in
                    guard let (base, token) = ConnectInput.link(url, fallback: model.serverURL) else { return }
                    Task { try? await model.connect(baseURL: base, token: token) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                model.reloadQueueFromDisk()
                Task { await model.refresh() }
                model.startStreaming()
            default:
                model.stopStreaming()
            }
        }
    }
}

struct TimeTrackerShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: StartTimerIntent(), phrases: ["Start a timer in \(.applicationName)"],
                    shortTitle: "Start Timer", systemImageName: "play.fill")
        AppShortcut(intent: StopTimerIntent(), phrases: ["Stop the timer in \(.applicationName)"],
                    shortTitle: "Stop Timer", systemImageName: "stop.fill")
    }
}
