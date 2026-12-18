import SwiftUI
import TimeTrackerCore

/// Back-dated / manual entry editor plus the last 7 days of entries (edit and delete).
struct ManualEntryView: View {
    @ObservedObject var store: TrackerStore
    @ObservedObject var model: ManualEntryModel
    @State private var displayedAccount: UUID?

    var body: some View {
        HSplitView {
            form.frame(minWidth: 330, idealWidth: 340)
            list.frame(minWidth: 320)
        }.frame(minWidth: 700, minHeight: 440)
            .onAppear { displayedAccount = store.accountGeneration }
            .onChange(of: store.accountGeneration) { _, account in
                model.reset()
                displayedAccount = account
            }
    }

    // MARK: form

    private var form: some View {
        Form {
            Section {
                TextField("Description", text: $model.description)
                HStack {
                    Button { model.showProjects.toggle() } label: { ProjectLabel(store: store, projectId: model.projectId) }
                        .popover(isPresented: $model.showProjects) {
                            ProjectPicker(store: store, selected: model.projectId, workspaceId: store.entries.first(where: { $0.id == model.editingId })?.workspaceId) { model.projectId = $0; model.showProjects = false }
                        }
                    Button { model.showTags.toggle() } label: { Label(model.tagIds.isEmpty ? "Tags" : "\(model.tagIds.count) tags", systemImage: "tag") }
                        .popover(isPresented: $model.showTags) {
                            TagPicker(store: store, selected: $model.tagIds,
                                      workspaceId: store.entries.first(where: { $0.id == model.editingId })?.workspaceId)
                        }
                }
                DatePicker("Date", selection: $model.day, displayedComponents: .date)
                Picker("Enter", selection: $model.useDuration) {
                    Text("Start and end").tag(false)
                    Text("Start and duration").tag(true)
                }.pickerStyle(.segmented)
                DatePicker("Start", selection: $model.start, displayedComponents: .hourAndMinute)
                if model.useDuration {
                    TextField("Duration (1:30, 1h 30m, 45m)", text: $model.durationText)
                } else {
                    DatePicker("End", selection: $model.end, displayedComponents: .hourAndMinute)
                }
                HStack {
                    Button("Set start to last stop time") { model.setStartToLastStop(store: store) }
                    Spacer()
                    if let summary = model.summary {
                        Text(summary)
                            .foregroundStyle(model.error == nil ? Color.secondary : Color.red)
                            .font(model.resolved == nil ? TrackerTypography.caption : TrackerTypography.mono(11, relativeTo: .caption))
                    }
                }
                if let e = model.error { Text(e).foregroundStyle(.red).font(TrackerTypography.caption) }
                HStack {
                    if model.editingId != nil { Button("Cancel") { model.reset() } }
                    Spacer()
                    Button(model.editingId == nil ? "Add entry" : "Save changes") {
                        guard let account = displayedAccount else { return }
                        Task { await model.save(store: store, account: account) }
                    }
                        .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                }
            } header: {
                Text(model.editingId == nil ? "New entry" : "Edit entry").font(TrackerTypography.sectionHeading)
            }
        }.formStyle(.grouped)
    }

    // MARK: list

    private var days: [Date] {
        let cal = Calendar.current
        return (0..<8).compactMap { cal.date(byAdding: .day, value: -$0, to: cal.startOfDay(for: Date())) }
    }

    private var list: some View {
        List {
            ForEach(days, id: \.self) { day in
                let items = store.entries(on: day)
                if !items.isEmpty || Calendar.current.isDateInToday(day) {
                    Section {
                        ForEach(items) { e in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(e.description.isEmpty ? "(no description)" : e.description).lineLimit(1)
                                    HStack(spacing: 4) {
                                        ProjectLabel(store: store, projectId: e.projectId)
                                        Text("·")
                                        Text("\(timeText(e.start))–\(e.stop.map(timeText) ?? "running")")
                                            .font(TrackerTypography.mono(11, relativeTo: .caption))
                                    }
                                        .font(TrackerTypography.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(DurationFormat.hms(e.elapsed())).font(TrackerTypography.mono())
                                Button { model.load(e, store: store) } label: { Image(systemName: "pencil") }.buttonStyle(.borderless).help("Edit")
                                Button(role: .destructive) { model.confirmDelete(e, store: store) } label: { Image(systemName: "trash") }.buttonStyle(.borderless).help("Delete")
                            }
                        }
                        if items.isEmpty { Text("No entries").foregroundStyle(.secondary) }
                    } header: {
                        HStack {
                            Text(day, format: .dateTime.weekday(.wide).day().month()).font(TrackerTypography.sectionHeading)
                            Spacer()
                            Text(DurationFormat.hm(store.daySeconds(on: day))).font(TrackerTypography.mono())
                        }
                    }
                }
            }
        }
    }
}

@MainActor
final class ManualEntryModel: ObservableObject {
    @Published var editingId: Int?
    private var editingAccount: UUID?
    @Published var description = ""
    @Published var projectId: Int?
    @Published var tagIds: [Int] = []
    @Published var day = Date()
    @Published var start = Date()
    @Published var end = Date()
    @Published var useDuration = false
    @Published var durationText = ""
    @Published var showProjects = false
    @Published var showTags = false
    @Published var error: String?

    init() { reset() }

    func loadDraft(_ title: String, start: Date, end: Date) {
        reset()
        description = title
        day = start
        self.start = start
        self.end = end
    }

    func reset() {
        editingId = nil; editingAccount = nil; description = ""; projectId = nil; tagIds = []
        let now = Date()
        day = now; end = now; start = now.addingTimeInterval(-3600)
        useDuration = false; durationText = ""; error = nil; showProjects = false; showTags = false
    }

    func load(_ e: TTTimeEntry, store: TrackerStore) {
        guard store.owns(e) else { return }
        editingAccount = store.accountGeneration
        editingId = e.id; description = e.description; projectId = e.projectId; tagIds = e.tagIds
        day = e.start; start = e.start; end = e.stop ?? Date(); useDuration = false; durationText = ""; error = nil
    }

    /// Combine the chosen calendar day with the time-of-day of `time`.
    private func combine(_ time: Date) -> Date {
        let cal = Calendar.current
        let t = cal.dateComponents([.hour, .minute], from: time)
        return cal.date(bySettingHour: t.hour ?? 0, minute: t.minute ?? 0, second: 0, of: day) ?? time
    }

    var resolved: (start: Date, end: Date)? {
        let s = combine(start)
        if useDuration {
            guard let secs = DurationFormat.parse(durationText), secs > 0 else { return nil }
            return (s, s.addingTimeInterval(TimeInterval(secs)))
        }
        var e = combine(end)
        if e <= s, let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: e) { e = tomorrow }   // an end earlier than the start means past midnight
        return (s, e)
    }

    var summary: String? {
        guard let r = resolved else { return useDuration ? "Enter a duration" : nil }
        return DurationFormat.compact(Int(r.end.timeIntervalSince(r.start)))
    }

    func setStartToLastStop(store: TrackerStore) {
        let upTo = combine(end)
        if let last = store.lastStopTime(before: max(upTo, combine(start)), excluding: editingId) {
            day = last; start = last
            if useDuration == false, end <= last { end = last.addingTimeInterval(3600) }
            error = nil
        } else { error = "No earlier entry found." }
    }

    func save(store: TrackerStore, account: UUID) async {
        guard account == store.accountGeneration, editingId == nil || editingAccount == account else {
            error = "The connected account changed. Reload your entries."
            return
        }
        guard let ws = store.workspaceId else { error = "Not connected."; return }
        guard let r = resolved else { error = "Enter a valid duration."; return }
        if r.end > Date().addingTimeInterval(60) { error = "The end time is in the future."; return }
        error = nil
        let message: String?
        if let id = editingId {
            let running = store.entries.first { $0.id == id }?.isRunning ?? false
            let patch = EntryPatch(description: description, projectId: projectId,
                                   tagIds: tagIds, start: r.start, stop: running ? nil : r.end)
            message = await store.updateChecked(id, patch: patch, account: account)
        } else {
            message = await store.createChecked(NewEntry(workspaceId: ws, description: description, projectId: projectId, tagIds: tagIds, billable: true, start: r.start, stop: r.end))
        }
        guard account == store.accountGeneration else { return }
        if let message { error = message; return }   // keep the form open so the missing fields can be filled in
        reset()
    }

    func confirmDelete(_ e: TTTimeEntry, store: TrackerStore) {
        guard store.owns(e) else { return }
        let account = store.accountGeneration
        let a = NSAlert()
        a.messageText = "Delete this entry?"
        a.informativeText = "“\(e.description.isEmpty ? "(no description)" : e.description)” (\(DurationFormat.compact(e.elapsed()))) will be removed."
        a.addButton(withTitle: "Delete"); a.addButton(withTitle: "Cancel")
        a.alertStyle = .warning
        if a.runModal() == .alertFirstButtonReturn, account == store.accountGeneration {
            store.delete(e.id)
            if editingId == e.id { reset() }
        }
    }
}
