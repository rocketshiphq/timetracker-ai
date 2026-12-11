import ApplicationServices
import SwiftUI
import TimeTrackerCore

struct SettingsView: View {
    @ObservedObject var store: TrackerStore
    @ObservedObject var settings: AppSettings
    @ObservedObject var shortcuts: ShortcutManager
    @ObservedObject var calendar: CalendarService
    let actions: SettingsActions

    var body: some View {
        TabView {
            AccountTab(store: store, settings: settings, workSignIn: actions.workSignIn, beginConnectionChange: actions.beginConnectionChange).tabItem { Label("Account", systemImage: "person.crop.circle") }
            TrackingTab(settings: settings).tabItem { Label("Idle", systemImage: "moon.zzz") }
            RemindersTab(settings: settings, store: store).tabItem { Label("Reminders", systemImage: "bell") }
            ShortcutsTab(settings: settings, shortcuts: shortcuts, actions: actions).tabItem { Label("Shortcuts", systemImage: "command") }
            PomodoroTab(settings: settings).tabItem { Label("Pomodoro", systemImage: "timer") }
            TimelineTab(settings: settings, store: store, actions: actions).tabItem { Label("Timeline", systemImage: "chart.bar.xaxis") }
            CalendarTab(settings: settings, calendar: calendar, actions: actions).tabItem { Label("Calendar", systemImage: "calendar") }
            GeneralTab(settings: settings, store: store, actions: actions).tabItem { Label("General", systemImage: "gearshape") }
        }.frame(width: 560, height: 460).padding(12)
    }
}

@MainActor
final class SettingsActions {
    var beginConnectionChange: () -> (() -> Bool) = { { true } }
    var workSignIn: () -> Void = {}
    var settingsChanged: () -> Void = {}
    var requestAccessibility: () -> Void = {}
    var enableCalendar: () -> Void = {}
    var checkForUpdates: () -> Void = {}
}

private struct AccountTab: View {
    @ObservedObject var store: TrackerStore
    @ObservedObject var settings: AppSettings
    let workSignIn: () -> Void
    let beginConnectionChange: () -> (() -> Bool)
    @State private var server = ""
    @State private var token = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Form {
            if store.isConnected {
                Section {
                    LabeledContent("Signed in as", value: store.user?.displayName ?? "…")
                    if let e = store.user?.email { LabeledContent("Email", value: e) }
                    LabeledContent("Server", value: settings.data.serverURL)
                    LabeledContent("Status", value: store.syncState.label + (store.pendingCount > 0 ? " · \(store.pendingCount) change(s) waiting" : ""))
                    if store.needsReconnect { Text("The server rejected this token. Reconnect below.").foregroundStyle(.red) }
                    Button("Disconnect", role: .destructive) { _ = beginConnectionChange(); store.disconnect() }
                } header: {
                    Text("Connected").font(TrackerTypography.sectionHeading)
                }
            }
            if !store.isConnected && DesktopSignIn.isAvailable {
                Section {
                    Button("Sign in with your \(DesktopSignIn.organizationName ?? "work") account", action: workSignIn)
                } header: {
                    Text("Work account").font(TrackerTypography.sectionHeading)
                }
            }
            Section {
                Text("Create a personal API token in Time Tracker Settings.")
                    .font(TrackerTypography.callout).foregroundStyle(.secondary)
                TextField("Server URL", text: $server, prompt: Text("https://…"))
                SecureField("API token", text: $token)
                HStack {
                    Button(busy ? "Connecting…" : "Connect") { connect() }.disabled(busy || token.isEmpty || URL(string: server)?.host == nil)
                    if let error { Text(error).foregroundStyle(.red).font(TrackerTypography.caption) }
                }
            } header: {
                Text(store.isConnected ? "Reconnect with a different token" : "Personal API token").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped).onAppear { server = settings.data.serverURL }
    }

    private func connect() {
        guard let url = URL(string: server.trimmingCharacters(in: .whitespaces)), ["http", "https"].contains(url.scheme ?? "") else { error = "Enter a valid http(s) URL."; return }
        let isCurrent = beginConnectionChange()
        busy = true; error = nil
        Task {
            defer { busy = false }
            do {
                if try await store.connect(token: token.trimmingCharacters(in: .whitespacesAndNewlines), base: url, canConnect: isCurrent) {
                    token = ""
                }
            } catch {
                if isCurrent() { self.error = (error as? APIError)?.localizedDescription ?? error.localizedDescription }
            }
        }
    }
}

private struct TrackingTab: View {
    @ObservedObject var settings: AppSettings
    var body: some View {
        Form {
            Section {
                Toggle("Detect idle time while a timer is running", isOn: $settings.data.idleEnabled)
                Stepper("Idle after \(settings.data.idleMinutes) minutes", value: $settings.data.idleMinutes, in: 1...120).disabled(!settings.data.idleEnabled)
                Text("When you come back, you can keep the idle time, discard it, discard it and continue, or split it into its own entry.")
                    .font(TrackerTypography.callout).foregroundStyle(.secondary)
            } header: {
                Text("Idle detection").font(TrackerTypography.sectionHeading)
            }
            Section {
                Picker("Sleep behavior", selection: $settings.data.sleepBehavior) {
                    Text("Treat as idle time (ask when I return)").tag(SleepBehavior.treatAsIdle)
                    Text("Ignore").tag(SleepBehavior.ignore)
                    Text("Stop the timer when the Mac goes to sleep").tag(SleepBehavior.stopAtSleep)
                }.pickerStyle(.radioGroup).labelsHidden()
            } header: {
                Text("When the Mac sleeps or the screen locks").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped)
    }
}

private struct RemindersTab: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var store: TrackerStore
    private let days = [(1, "Mon"), (2, "Tue"), (3, "Wed"), (4, "Thu"), (5, "Fri"), (6, "Sat"), (7, "Sun")]

    var body: some View {
        Form {
            Section {
                Toggle("Remind me when no timer is running", isOn: $settings.data.reminderEnabled)
                Stepper("Every \(settings.data.reminderIntervalMinutes) minutes", value: $settings.data.reminderIntervalMinutes, in: 5...240, step: 5)
                HStack {
                    TextField("From", text: $settings.data.reminderFrom).frame(width: 70)
                    Text("to"); TextField("To", text: $settings.data.reminderTo).frame(width: 70)
                    Text("(24-hour, HH:MM)").font(TrackerTypography.caption).foregroundStyle(.secondary)
                }
                HStack {
                    ForEach(days, id: \.0) { d in
                        Toggle(d.1, isOn: Binding(get: { settings.data.reminderWeekdays.contains(d.0) }, set: { on in
                            if on { settings.data.reminderWeekdays = Array(Set(settings.data.reminderWeekdays + [d.0])).sorted() }
                            else { settings.data.reminderWeekdays.removeAll { $0 == d.0 } }
                        })).toggleStyle(.checkbox)
                    }
                }
            } header: {
                Text("Don't forget to track").font(TrackerTypography.sectionHeading)
            }.disabled(false)
            Section {
                Toggle("Notify me when my time is due, and one hour before the deadline", isOn: $settings.data.leaveReminderEnabled)
                if let s = store.reminderStatus {
                    LabeledContent("Status", value: s.state.rawValue.replacingOccurrences(of: "_", with: " "))
                    if let l = s.deadlineLabel { LabeledContent("Deadline", value: l) }
                }
            } header: {
                Text("Time-logging deadline").font(TrackerTypography.sectionHeading)
            }
            Text("Reminder settings sync with the web app.").font(TrackerTypography.caption).foregroundStyle(.secondary)
        }.formStyle(.grouped)
    }
}

private struct ShortcutsTab: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var shortcuts: ShortcutManager
    let actions: SettingsActions
    var body: some View {
        Form {
            Section {
                Toggle("Enable keyboard shortcuts", isOn: $settings.data.shortcutsEnabled)
                ChordRecorder(title: "Start / stop timer", chord: $settings.data.toggleShortcut, defaultChord: .toggleDefault)
                ChordRecorder(title: "Show Time Tracker", chord: $settings.data.showShortcut, defaultChord: .showDefault)
            } header: {
                Text("Global shortcuts").font(TrackerTypography.sectionHeading)
            }
            if settings.data.shortcutsEnabled && shortcuts.needsAccessibility {
                Section {
                    Text("macOS needs your permission for shortcuts to work while other apps are in front. Allow Time Tracker under System Settings → Privacy & Security → Accessibility. Until then they work only when Time Tracker is active.")
                        .font(TrackerTypography.callout)
                    Button("Open Accessibility settings") { actions.requestAccessibility() }
                } header: {
                    Text("Accessibility needed").font(TrackerTypography.sectionHeading)
                }
            } else if settings.data.shortcutsEnabled {
                Label("Shortcuts are active everywhere.", systemImage: "checkmark.circle").foregroundStyle(.green)
            }
        }.formStyle(.grouped)
    }
}

private struct ChordRecorder: View {
    let title: String
    @Binding var chord: KeyChord
    let defaultChord: KeyChord
    @State private var recording = false
    @State private var monitor: Any?

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            Button(recording ? "Press keys… (Esc to cancel)" : chord.display) { toggle() }.frame(minWidth: 150)
            Button("Reset") { chord = defaultChord }.disabled(chord == defaultChord)
        }
        .onDisappear { stop() }
    }

    private func toggle() { recording ? stop() : begin() }
    private func begin() {
        recording = true
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 53 { stop(); return nil }
            if let c = KeyChordRecorder.chord(from: event) { chord = c; stop() }
            return nil
        }
    }
    private func stop() {
        recording = false
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}

private struct PomodoroTab: View {
    @ObservedObject var settings: AppSettings
    var body: some View {
        Form {
            Section {
                Toggle("Show Pomodoro controls", isOn: $settings.data.pomodoroEnabled)
                Stepper("Focus: \(settings.data.pomodoroFocusMinutes) minutes", value: $settings.data.pomodoroFocusMinutes, in: 1...120)
                Stepper("Break: \(settings.data.pomodoroBreakMinutes) minutes", value: $settings.data.pomodoroBreakMinutes, in: 1...60)
                Toggle("Start the break automatically", isOn: $settings.data.pomodoroAutoStartBreak)
                Toggle("Start the next focus session automatically", isOn: $settings.data.pomodoroAutoStartFocus)
                Toggle("Track breaks as time entries", isOn: $settings.data.pomodoroTrackBreaks)
                Toggle("Play a system sound when a session ends", isOn: $settings.data.pomodoroSounds)
            } header: {
                Text("Pomodoro").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped)
    }
}

private struct TimelineTab: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var store: TrackerStore
    let actions: SettingsActions
    var body: some View {
        Form {
            Section {
                Toggle("Record the frontmost app every 30 seconds", isOn: $settings.data.timelineEnabled)
                Text("Samples stay in Application Support on this Mac and are deleted after 14 days. Window titles need Accessibility access; without it only app names are recorded.")
                    .font(TrackerTypography.callout).foregroundStyle(.secondary)
                if !AXIsProcessTrusted() { Button("Allow window titles…") { actions.requestAccessibility() } }
            } header: {
                Text("Timeline (private, on this Mac only)").font(TrackerTypography.sectionHeading)
            }
            Section {
                Toggle("Suggest a timer when a window matches a rule (and no timer is running)", isOn: $settings.data.autotrackerEnabled)
                ForEach(settings.data.autotrackerRules.indices, id: \.self) { i in
                    HStack {
                        TextField("Keyword", text: $settings.data.autotrackerRules[i].keyword).frame(width: 110)
                        Picker("", selection: $settings.data.autotrackerRules[i].projectId) {
                            Text("No project").tag(Int?.none)
                            ForEach(store.projects) { p in Text(p.name).tag(Int?.some(p.id)) }
                        }.frame(width: 140).labelsHidden()
                        TextField("Description", text: $settings.data.autotrackerRules[i].description)
                        Button { settings.data.autotrackerRules.remove(at: i) } label: { Image(systemName: "minus.circle") }.buttonStyle(.borderless)
                    }
                }
                Button("Add rule") { settings.data.autotrackerRules.append(AutoTrackRule(keyword: "", projectId: nil, description: "")) }
                Text("Rules match the app name or window title (case-insensitive) and sync with the web app.").font(TrackerTypography.caption).foregroundStyle(.secondary)
            } header: {
                Text("AutoTracker").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped).onChange(of: settings.data.timelineEnabled) { _ in actions.settingsChanged() }
            .onChange(of: settings.data.autotrackerEnabled) { _ in actions.settingsChanged() }
    }
}

private struct CalendarTab: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var calendar: CalendarService
    let actions: SettingsActions
    var body: some View {
        Form {
            Section {
                Toggle("Show today's calendar events in the menu", isOn: $settings.data.calendarEnabled)
                    .onChange(of: settings.data.calendarEnabled) { on in if on { actions.enableCalendar() } else { actions.settingsChanged() } }
                Toggle("Notify me when an event starts and no timer is running", isOn: $settings.data.calendarStartReminder).disabled(!settings.data.calendarEnabled)
                Text("Events come from the calendars on this Mac and are never uploaded. You can start a timer from an event or create an entry for its time.")
                    .font(TrackerTypography.callout).foregroundStyle(.secondary)
                if settings.data.calendarEnabled && !calendar.authorized {
                    Text("Calendar access has not been granted. Allow it in System Settings → Privacy & Security → Calendars.").foregroundStyle(.orange)
                }
            } header: {
                Text("Calendar").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped)
    }
}

private struct GeneralTab: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var store: TrackerStore
    let actions: SettingsActions
    @State private var launchAtLogin = LoginItem.isEnabled
    @State private var loginError: String?

    var body: some View {
        Form {
            Section {
                Toggle("Start at login", isOn: Binding(get: { launchAtLogin }, set: { on in
                    do { try LoginItem.set(on); loginError = nil } catch { loginError = error.localizedDescription }
                    launchAtLogin = LoginItem.isEnabled
                }))
                if let loginError { Text(loginError).font(TrackerTypography.caption).foregroundStyle(.red) }
                Toggle("Show in Dock", isOn: $settings.data.dockIconEnabled).onChange(of: settings.data.dockIconEnabled) { _ in actions.settingsChanged() }
                Toggle("Show the description next to the timer in the menu bar", isOn: $settings.data.showDescriptionInMenuBar)
                    .onChange(of: settings.data.showDescriptionInMenuBar) { _ in actions.settingsChanged() }
                Picker("Default project for new timers", selection: $settings.data.defaultProjectId) {
                    Text("None").tag(Int?.none)
                    ForEach(store.projects) { p in Text(p.name).tag(Int?.some(p.id)) }
                }
            } header: {
                Text("General").font(TrackerTypography.sectionHeading)
            }
            Section {
                Toggle("Check for updates automatically", isOn: $settings.data.autoCheckUpdates).onChange(of: settings.data.autoCheckUpdates) { _ in actions.settingsChanged() }
                Toggle("Include beta versions", isOn: $settings.data.betaChannel)
                HStack {
                    Button("Check for Updates…") { actions.checkForUpdates() }
                    Spacer()
                    Text("Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev")").foregroundStyle(.secondary)
                }
            } header: {
                Text("Updates").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped)
    }
}
