import SwiftUI
import TimeTrackerCore

struct SettingsView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openURL) private var openURL
    @State private var confirmDisconnect = false
    @State private var reminderEnabled = false
    @State private var interval = 60
    @State private var from = Date()
    @State private var to = Date()

    var body: some View {
        NavigationStack {
            Form {
                Section("Account") {
                    LabeledContent("Name", value: model.user?.displayName ?? "")
                    if let email = model.user?.email { LabeledContent("Email", value: email) }
                    LabeledContent("Server", value: model.serverURL?.host ?? "")
                    Button("Disconnect", role: .destructive) { confirmDisconnect = true }
                    if model.needsReconnect { Label("Token rejected: disconnect and connect again.", systemImage: "key.slash").foregroundStyle(.red) }
                }
                Section("Sync") {
                    LabeledContent("Status", value: model.syncState.label)
                    LabeledContent("Pending changes", value: "\(model.pendingCount)")
                    Button("Sync now") { Task { await model.refresh() } }
                    if model.hasBlockedQueue { Button("Discard blocked change", role: .destructive) { model.discardBlockedChange() } }
                }
                Section {
                    Toggle("Don't forget to track", isOn: $reminderEnabled)
                    if reminderEnabled {
                        Stepper("Every \(interval) min", value: $interval, in: 15...240, step: 15)
                        DatePicker("From", selection: $from, displayedComponents: .hourAndMinute)
                        DatePicker("To", selection: $to, displayedComponents: .hourAndMinute)
                    }
                    if let s = model.reminderStatus {
                        LabeledContent("Time-logging deadline") {
                            Text(statusText(s)).foregroundStyle(s.state == .ok ? Color.secondary : Color.orange)
                        }
                    }
                } header: { Text("Reminders") } footer: {
                    Text("A reminder fires on the chosen weekdays while no timer runs. The time-logging reminder warns you before the deadline when the previous working day is under-tracked. These settings are shared with the Mac app.")
                }
                Section("About") {
                    LabeledContent("Version", value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")
                    if let web = model.webBaseURL { Button("Open web app") { openURL(web) } }
                }
            }
            .navigationTitle("Settings")
            .onAppear(perform: loadPrefs)
            .onChange(of: model.prefs) { _, _ in loadPrefs() }
            .onChange(of: reminderEnabled) { _, _ in savePrefs() }
            .onChange(of: interval) { _, _ in savePrefs() }
            .onChange(of: from) { _, _ in savePrefs() }
            .onChange(of: to) { _, _ in savePrefs() }
            .confirmationDialog("Disconnect this phone?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
                Button("Disconnect", role: .destructive) { model.disconnect() }
            } message: { Text("Time Tracker will keep you connected while this phone has unsynced changes.") }
        }
    }

    private func statusText(_ s: ReminderStatus) -> String {
        switch s.state {
        case .ok: return "All logged"
        case .due: return "Due \(s.deadlineLabel ?? "")"
        case .overdue: return "Overdue"
        case .onLeave: return "On leave"
        case .unknown: return "—"
        }
    }

    // Preferences use "HH:mm" strings and ISO weekdays, shared with the Mac app and the web app.
    private func loadPrefs() {
        let sched = TrackReminderSchedule(preferences: model.prefs)
        reminderEnabled = sched.enabled; interval = sched.intervalMinutes
        from = date(minutes: sched.fromMinutes); to = date(minutes: sched.toMinutes)
    }

    private func savePrefs() {
        let cur = TrackReminderSchedule(preferences: model.prefs)
        let new = ["reminder_enabled": JSONValue.bool(reminderEnabled),
                   "reminder_interval_minutes": .number(Double(interval)),
                   "reminder_from": .string(hhmm(from)), "reminder_to": .string(hhmm(to))]
        guard cur.enabled != reminderEnabled || cur.intervalMinutes != interval
                || hhmm(from) != hhmm(date(minutes: cur.fromMinutes)) || hhmm(to) != hhmm(date(minutes: cur.toMinutes)) else { return }
        Task { await model.savePreferences(new); await model.planTrackReminders() }
    }

    private func date(minutes: Int) -> Date {
        Calendar.current.date(bySettingHour: minutes / 60, minute: minutes % 60, second: 0, of: Date()) ?? Date()
    }

    private func hhmm(_ d: Date) -> String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: d)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }
}
