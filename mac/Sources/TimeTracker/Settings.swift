import AppKit
import Foundation
import SwiftUI
import TimeTrackerCore

struct KeyChord: Codable, Equatable {
    var keyCode: UInt16
    var modifiers: UInt          // NSEvent.ModifierFlags raw (control/option/shift/command only)
    var label: String

    static let toggleDefault = KeyChord(keyCode: 17, modifiers: (NSEvent.ModifierFlags.control.union(.option)).rawValue, label: "T")
    static let showDefault = KeyChord(keyCode: 17, modifiers: (NSEvent.ModifierFlags.control.union(.option).union(.shift)).rawValue, label: "T")

    var flags: NSEvent.ModifierFlags { NSEvent.ModifierFlags(rawValue: modifiers).intersection([.control, .option, .shift, .command]) }
    var display: String {
        var s = ""
        if flags.contains(.control) { s += "⌃" }
        if flags.contains(.option) { s += "⌥" }
        if flags.contains(.shift) { s += "⇧" }
        if flags.contains(.command) { s += "⌘" }
        return s + label.uppercased()
    }
    var isValid: Bool { !flags.intersection([.control, .option, .command]).isEmpty }
}

struct SettingsData: Codable, Equatable {
    // Account
    var serverURL: String = ""
    // General
    var showDescriptionInMenuBar = false
    // Earlier releases saved a default of false under showInDock. Adopt the workspace default on upgrade.
    var dockIconEnabled = true
    var autoCheckUpdates = true
    var betaChannel = false
    // Idle (synced: idle_detection / idle_minutes)
    var idleEnabled = true
    var idleMinutes = 5
    var sleepBehavior: SleepBehavior = .treatAsIdle
    // Reminders (synced: reminder_*)
    var reminderEnabled = false
    var reminderIntervalMinutes = 60
    var reminderFrom = "09:00"
    var reminderTo = "17:00"
    var reminderWeekdays: [Int] = [1, 2, 3, 4, 5]
    var leaveReminderEnabled = true
    // Shortcuts (synced: keyboard_shortcuts)
    var shortcutsEnabled = true
    var toggleShortcut = KeyChord.toggleDefault
    var showShortcut = KeyChord.showDefault
    // Pomodoro (synced: pomodoro_*)
    var pomodoroEnabled = false
    var pomodoroFocusMinutes = 25
    var pomodoroBreakMinutes = 5
    var pomodoroTrackBreaks = false
    var pomodoroAutoStartBreak = true
    var pomodoroAutoStartFocus = false
    var pomodoroSounds = true
    // Timeline / AutoTracker (synced: timeline_enabled, autotracker_rules)
    var timelineEnabled = false
    var autotrackerEnabled = false
    var autotrackerRules: [AutoTrackRule] = []
    // Calendar
    var calendarEnabled = false
    var calendarStartReminder = true
    // Idle: "set to last stop time" helper and misc
    var defaultProjectId: Int? = nil

    /// Tolerant decoding: keys missing from older versions fall back to defaults.
    static func decode(from data: Data) -> SettingsData {
        guard let defaults = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(SettingsData())) as? [String: Any],
              let stored = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let merged = try? JSONSerialization.data(withJSONObject: defaults.merging(stored) { _, new in new }),
              let value = try? JSONDecoder().decode(SettingsData.self, from: merged) else { return SettingsData() }
        return value
    }

    // MARK: server preference mapping (docs/API.md "Preferences keys")

    var syncedPreferences: PreferencesDict {
        [
            "idle_detection": .bool(idleEnabled),
            "idle_minutes": .number(Double(idleMinutes)),
            "reminder_enabled": .bool(reminderEnabled),
            "reminder_interval_minutes": .number(Double(reminderIntervalMinutes)),
            "reminder_from": .string(reminderFrom),
            "reminder_to": .string(reminderTo),
            "reminder_weekdays": .array(reminderWeekdays.map { .number(Double($0)) }),
            "pomodoro_enabled": .bool(pomodoroEnabled),
            "pomodoro_focus_minutes": .number(Double(pomodoroFocusMinutes)),
            "pomodoro_break_minutes": .number(Double(pomodoroBreakMinutes)),
            "pomodoro_track_breaks": .bool(pomodoroTrackBreaks),
            "keyboard_shortcuts": .bool(shortcutsEnabled),
            "timeline_enabled": .bool(timelineEnabled),
            "autotracker_rules": AutoTrackRule.encodeList(autotrackerRules),
        ]
    }

    mutating func apply(serverPreferences p: PreferencesDict) {
        if let v = p["idle_detection"]?.boolValue { idleEnabled = v }
        if let v = p["idle_minutes"]?.intValue, v > 0 { idleMinutes = v }
        if let v = p["reminder_enabled"]?.boolValue { reminderEnabled = v }
        if let v = p["reminder_interval_minutes"]?.intValue, v > 0 { reminderIntervalMinutes = v }
        if let v = p["reminder_from"]?.stringValue, TrackReminderSchedule.minutes(v) != nil { reminderFrom = v }
        if let v = p["reminder_to"]?.stringValue, TrackReminderSchedule.minutes(v) != nil { reminderTo = v }
        if let v = p["reminder_weekdays"]?.arrayValue { reminderWeekdays = v.compactMap(\.intValue).filter { (1...7).contains($0) } }
        if let v = p["pomodoro_enabled"]?.boolValue { pomodoroEnabled = v }
        if let v = p["pomodoro_focus_minutes"]?.intValue, v > 0 { pomodoroFocusMinutes = v }
        if let v = p["pomodoro_break_minutes"]?.intValue, v > 0 { pomodoroBreakMinutes = v }
        if let v = p["pomodoro_track_breaks"]?.boolValue { pomodoroTrackBreaks = v }
        if let v = p["keyboard_shortcuts"]?.boolValue { shortcutsEnabled = v }
        if let v = p["timeline_enabled"]?.boolValue { timelineEnabled = v }
        if p["autotracker_rules"] != nil { autotrackerRules = AutoTrackRule.decodeList(p["autotracker_rules"]) }
        if let v = p["default_project_id"]?.intValue { defaultProjectId = v }
    }
}

@MainActor
final class AppSettings: ObservableObject {
    nonisolated static let defaultsKey = "settings.v1"
    @Published var data: SettingsData { didSet { didChange(old: oldValue) } }
    /// Called with only the changed server-synced keys after a local edit.
    var onSyncedChange: ((PreferencesDict) -> Void)?
    private var applyingServer = false
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let d = defaults.data(forKey: Self.defaultsKey) { data = SettingsData.decode(from: d) } else { data = SettingsData() }
    }

    private func didChange(old: SettingsData) {
        if let d = try? JSONEncoder().encode(data) { defaults.set(d, forKey: Self.defaultsKey) }
        guard !applyingServer else { return }
        let before = old.syncedPreferences, after = data.syncedPreferences
        let changed = after.filter { before[$0.key] != $0.value }
        if !changed.isEmpty { onSyncedChange?(changed) }
    }

    func applyServer(_ prefs: PreferencesDict) {
        applyingServer = true
        var d = data
        d.apply(serverPreferences: prefs)
        if d != data { data = d }
        applyingServer = false
    }

    var scheduleFromPrefs: TrackReminderSchedule {
        TrackReminderSchedule(enabled: data.reminderEnabled, intervalMinutes: data.reminderIntervalMinutes,
                              from: data.reminderFrom, to: data.reminderTo, weekdays: Set(data.reminderWeekdays))
    }
    var pomodoroConfig: PomodoroConfig {
        PomodoroConfig(focusMinutes: data.pomodoroFocusMinutes, breakMinutes: data.pomodoroBreakMinutes,
                       autoStartBreak: data.pomodoroAutoStartBreak, autoStartFocus: data.pomodoroAutoStartFocus,
                       trackBreaks: data.pomodoroTrackBreaks)
    }
}
