import Foundation
import TimeTrackerCore

/// Actions the SwiftUI views trigger on the app shell.
@MainActor
final class AppCommands {
    var openWorkspace: () -> Void = {}
    var openSettings: () -> Void = {}
    var openManualEntry: (TTTimeEntry?) -> Void = { _ in }
    var openCalendarEntry: (String, Date, Date) -> Void = { _, _, _ in }
    var openTimeline: () -> Void = {}
    var openWebApp: () -> Void = {}
    var checkForUpdates: () -> Void = {}
    var quit: () -> Void = {}
    var closePopover: () -> Void = {}
    var enableCalendar: () -> Void = {}
    var startPomodoro: () -> Void = {}
    /// Stops the timer; shows the server's message (and keeps the timer running) if the workspace requires more fields.
    var stopTimer: (Int) -> Void = { _ in }
}
