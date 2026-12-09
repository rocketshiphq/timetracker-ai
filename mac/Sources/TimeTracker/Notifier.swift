import AppKit
import Foundation
import UserNotifications

/// Thin wrapper over UNUserNotificationCenter. Does nothing when not running from an .app bundle
/// (for example `swift run`), where the notification center cannot be used.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    enum Category { static let track = "TT_TRACK"; static let autotrack = "TT_AUTOTRACK"; static let info = "TT_INFO"; static let pomodoro = "TT_POMODORO"; static let event = "TT_EVENT" }
    enum Action { static let start = "TT_START"; static let continueLatest = "TT_CONTINUE"; static let snooze = "TT_SNOOZE"
        static let startRule = "TT_START_RULE"; static let startFocus = "TT_START_FOCUS"; static let startBreak = "TT_START_BREAK"; static let startEvent = "TT_START_EVENT" }

    static let shared = Notifier()
    static var available: Bool { Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil }
    var onAction: ((String, [AnyHashable: Any]) -> Void)?

    func setUp() {
        guard Self.available else { return }
        let c = UNUserNotificationCenter.current()
        c.delegate = self
        c.setNotificationCategories([
            UNNotificationCategory(identifier: Category.track, actions: [
                UNNotificationAction(identifier: Action.start, title: "Start timer", options: []),
                UNNotificationAction(identifier: Action.continueLatest, title: "Continue latest", options: []),
                UNNotificationAction(identifier: Action.snooze, title: "Snooze 15 min", options: []),
            ], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Category.autotrack, actions: [
                UNNotificationAction(identifier: Action.startRule, title: "Start", options: []),
            ], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Category.pomodoro, actions: [
                UNNotificationAction(identifier: Action.startBreak, title: "Start break", options: []),
                UNNotificationAction(identifier: Action.startFocus, title: "Start focus", options: []),
            ], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Category.event, actions: [
                UNNotificationAction(identifier: Action.startEvent, title: "Start", options: []),
            ], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Category.info, actions: [], intentIdentifiers: [], options: []),
        ])
    }

    func requestAuthorization() {
        guard Self.available else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func post(id: String = UUID().uuidString, title: String, body: String, category: String = Category.info,
              userInfo: [String: Any] = [:], sound: Bool = true) {
        guard Self.available else { NSLog("[notification] \(title): \(body)"); return }
        let content = UNMutableNotificationContent()
        content.title = title; content.body = body; content.categoryIdentifier = category
        content.userInfo = userInfo
        if sound { content.sound = .default }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let action = response.actionIdentifier
        let info = response.notification.request.content.userInfo
        let box = UncheckedBox(info)
        await MainActor.run { Notifier.shared.onAction?(action, box.value) }
    }
}

struct UncheckedBox<T>: @unchecked Sendable { let value: T; init(_ v: T) { value = v } }
