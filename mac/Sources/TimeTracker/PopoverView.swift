import AppKit
import SwiftUI
import TimeTrackerCore

struct PopoverView: View {
    @ObservedObject var store: TrackerStore
    @ObservedObject var settings: AppSettings
    @ObservedObject var pomodoro: PomodoroController
    @ObservedObject var calendar: CalendarService
    let commands: AppCommands
    var workspace = false

    @State private var composingTimer = false
    @State private var runningText = ""
    @State private var descriptionDirty = false
    @State private var editingTimerID: Int?
    @State private var editorAccount: UUID?
    @State private var splitEntry: ScopedTimeEntry?
    @State private var discardOperation: UUID?
    @State private var showDiscard = false
    @State private var showProjects = false
    @State private var showTags = false
    @FocusState private var descFocused: Bool
    @State private var historyView = HistoryView.list
    @State private var selectedDate = Date()
    @State private var calendarEventsOpen = false

    private enum HistoryView: String, CaseIterable {
        case list = "List"
        case calendar = "Calendar"
    }

    @Environment(\.colorScheme) private var colorScheme

    private var workspaceAccent: Color { colorScheme == .dark ? Color(hex: "#83D3AC") : Color(hex: "#244879") }
    private var workspaceBackground: Color { colorScheme == .dark ? Color(hex: "#0A1022") : Color(hex: "#EEF1F5") }
    private var workspaceSurface: Color { colorScheme == .dark ? Color(hex: "#151E33") : .white }
    private var workspaceRule: Color { colorScheme == .dark ? Color(hex: "#34436B") : Color(hex: "#D8DEE7") }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if store.hasLegacyOfflineChanges {
                Text("Previous offline changes are saved for recovery. Ask your workspace admin for help restoring them.")
                    .font(TrackerTypography.caption).foregroundStyle(.secondary)
                    .padding(8)
            }
            if !store.isConnected {
                notConnected
            } else if workspace {
                workspaceHistory
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        timerCard
                        if !store.invitations.isEmpty { invitationsSection }
                        if settings.data.pomodoroEnabled { pomodoroRow }
                        if !store.favorites.isEmpty { favoritesRow }
                        todaySection
                        if !store.goals.isEmpty { goalsSection }
                        if settings.data.calendarEnabled { calendarSection }
                    }.padding(12)
                }.frame(maxHeight: 520)
            }
            if !workspace {
                Divider()
                footer
            }
        }
        .frame(width: workspace ? nil : 380)
        .frame(maxWidth: workspace ? .infinity : nil, maxHeight: workspace ? .infinity : nil,
               alignment: .topLeading)
        .background(workspace ? workspaceBackground : .clear)
        .onAppear {
            if editorAccount == store.accountGeneration { syncRunningText() }
            else { resetEditor() }
        }
        .onChange(of: store.accountGeneration) { resetEditor() }
        .onChange(of: store.current?.id) { _ in
            guard editorAccount == store.accountGeneration else { return }
            if let editingTimerID, descFocused, store.activeTimer(id: editingTimerID)?.id == store.current?.id { return }
            commitRunning()
            syncRunningText()
        }
        .onChange(of: store.current?.description) { _ in if !descFocused { syncRunningText() } }
        .sheet(item: $splitEntry) { SplitEntrySheet(store: store, selection: $0) }
        .alert("Discard pending time change?", isPresented: $showDiscard) {
            Button("Discard", role: .destructive) { store.retrySync(discarding: discardOperation) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This removes the device’s pending change and any edits that depend on it. Check whether it was already recorded on the server first.")
        }
    }

    // MARK: header / footer

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "stopwatch.fill")
                .foregroundStyle(workspace ? workspaceAccent : Color.accentColor)
                .padding(workspace ? 6 : 0)
                .background(workspace ? workspaceAccent.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 7))
            VStack(alignment: .leading, spacing: 2) {
                Text(workspace ? "Time Tracker" : (store.user?.displayName ?? "Time Tracker"))
                    .font(workspace ? TrackerTypography.title : TrackerTypography.heading)
                if workspace, let name = store.user?.displayName {
                    Text(name).font(TrackerTypography.caption).foregroundStyle(.secondary)
                }
            }.lineLimit(1)
            Spacer()
            syncBadge
            if workspace {
                Button(action: commands.openWebApp) { Label("Web app", systemImage: "arrow.up.right") }
                Menu {
                    Button("Timeline", action: commands.openTimeline)
                    Button("Settings…", action: commands.openSettings)
                    Button("Check for Updates…", action: commands.checkForUpdates)
                } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("More options") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            }
        }
        .padding(.horizontal, workspace ? 20 : 12)
        .padding(.vertical, workspace ? 10 : 9)
        .background(workspace ? workspaceSurface : .clear)
    }

    private var syncBadge: some View {
        Button {
            if store.needsReconnect { commands.openSettings() } else { store.retrySync() }
        } label: {
            HStack(spacing: 4) {
                Circle().fill(syncColor).frame(width: 7, height: 7)
                Text(store.syncState.label + (store.pendingCount > 0 ? " (\(store.pendingCount))" : "")).font(TrackerTypography.caption)
                if case .failed = store.syncState { Text("Retry").font(TrackerTypography.caption).underline() }
                else if store.syncState == .offline { Text("Retry").font(TrackerTypography.caption).underline() }
            }
        }.buttonStyle(.plain).help(syncHelp)
            .contextMenu {
                if let operation = store.blockedOperation {
                    Button("Discard blocked change…", role: .destructive) {
                        discardOperation = operation
                        showDiscard = true
                    }
                }
            }
    }

    private var syncColor: Color {
        switch store.syncState {
        case .synced: return .green
        case .syncing: return .blue
        case .offline: return .orange
        case .failed: return .red
        case .notConnected: return .gray
        }
    }
    private var syncHelp: String {
        if case .failed(let m) = store.syncState { return m }
        if store.syncState == .offline {
            return store.pendingSyncMessage ?? "Changes are saved on this Mac and will sync when the server is reachable."
        }
        return "Click to sync now"
    }

    private var footer: some View {
        HStack(spacing: 2) {
            footerButton("Open Time Tracker", "macwindow", commands.openWorkspace)
            footerButton("Open web app", "safari") { commands.openWebApp() }
            footerButton("Manual entry", "square.and.pencil") { commands.openManualEntry(nil) }
            footerButton("Timeline", "chart.bar.xaxis") { commands.openTimeline() }
            Spacer()
            Menu {
                Button("Settings…") { commands.openSettings() }
                Button("Check for Updates…") { commands.checkForUpdates() }
                Divider()
                Button("Quit Time Tracker") { commands.quit() }
            } label: { Image(systemName: "ellipsis.circle") }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        }.padding(.horizontal, 8).padding(.vertical, 6)
    }

    private func footerButton(_ title: String, _ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: icon) }.buttonStyle(.borderless).help(title).padding(.horizontal, 6)
    }

    private var notConnected: some View {
        VStack(spacing: 10) {
            Image(systemName: "link.badge.plus").font(.largeTitle).foregroundStyle(.secondary)
            Text("Connect to your Time Tracker").font(TrackerTypography.heading)
            Text(DesktopSignIn.isAvailable ? "Open Settings to sign in with your work account or connect using a personal API token."
                                           : "Open Settings to connect using your server URL and a personal API token.")
                .font(TrackerTypography.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
            HStack {
                Button("Open Settings") { commands.openSettings() }.buttonStyle(.borderedProminent)
                if store.webURL != nil { Button("Open web app") { commands.openWebApp() } }
            }
        }.padding(24).frame(maxWidth: .infinity)
    }

    // MARK: timer card

    private var running: TTTimeEntry? { composingTimer || store.timerProjectRequired ? nil : store.current }

    private var timerCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            if store.needsReconnect {
                Label("The token was rejected. Reconnect in Settings.", systemImage: "exclamationmark.triangle.fill").font(TrackerTypography.caption).foregroundStyle(.red)
            }
            if store.timerProjectRequired {
                Text(TrackerStore.projectRequiredMessage).font(TrackerTypography.caption).foregroundStyle(.red)
            }
            if workspace {
                HStack(spacing: 12) {
                    descriptionField
                    elapsedClock
                    startStopButton
                }
            } else {
                HStack {
                    elapsedClock
                    Spacer()
                    continueButton
                }
                descriptionField
            }
            suggestions
            HStack(spacing: 8) {
                Button { showProjects.toggle() } label: { ProjectLabel(store: store, projectId: running?.projectId ?? store.timerDraft.projectId) }
                    .buttonStyle(.bordered).controlSize(.small)
                    .popover(isPresented: $showProjects) {
                        ProjectPicker(store: store, selected: running?.projectId ?? store.timerDraft.projectId, workspaceId: running?.workspaceId) { id in
                            showProjects = false
                            if let r = running { store.update(r.id, patch: EntryPatch(projectId: id)) }
                            else {
                                store.timerDraft.projectId = id
                                if store.timerProjectRequired { composingTimer = true; store.timerProjectRequired = false }
                            }
                        }
                    }
                let tagIds = running?.tagIds ?? store.timerDraft.tagIds
                Button { showTags.toggle() } label: { Label(tagIds.isEmpty ? "Tags" : "\(tagIds.count)", systemImage: "tag") }
                    .buttonStyle(.bordered).controlSize(.small)
                    .popover(isPresented: $showTags) {
                        let timerID = running?.id
                        TagPicker(store: store, selected: Binding(get: {
                            if let timerID { return store.activeTimer(id: timerID)?.tagIds ?? [] }
                            return store.timerDraft.tagIds
                        }, set: { new in
                            if let timerID {
                                if let entry = store.activeTimer(id: timerID) { store.update(entry.id, patch: EntryPatch(tagIds: new)) }
                            } else { store.timerDraft.tagIds = new }
                        }), workspaceId: running?.workspaceId)
                    }
                Spacer()
                if store.current != nil {
                    if composingTimer {
                        Button("Cancel") { composingTimer = false; descFocused = false; syncRunningText() }
                            .controlSize(.small)
                    } else {
                        Button {
                            commitRunning()
                            composingTimer = true
                            descFocused = true
                        } label: { Label("New parallel timer", systemImage: "plus") }
                            .controlSize(.small)
                    }
                }
                if workspace { continueButton } else { startStopButton }
            }
            otherRunningTimers
        }
    }

    @ViewBuilder private var otherRunningTimers: some View {
        let entries = store.activeTimers.filter { $0.id != running?.id }
        if !entries.isEmpty {
            Divider()
            Text(running == nil ? "Running timers" : "Other running timers")
                .font(TrackerTypography.captionSemibold).foregroundStyle(.secondary)
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(entries) { entry in entryRow(entry) }
                }
            }.frame(maxHeight: 140)
        }
    }

    private var descriptionField: some View {
        TextField(running == nil ? "What are you working on?" : "Description", text: running == nil ? $store.timerDraft.description : Binding(
            get: { runningText },
            set: { runningText = $0; descriptionDirty = true }
        ))
            .textFieldStyle(.roundedBorder)
            .controlSize(workspace ? .large : .regular)
            .focused($descFocused)
            .onSubmit { running == nil ? start() : commitRunning() }
            .onChange(of: descFocused) { focused in if !focused, running != nil { commitRunning() } }
    }

    private var elapsedClock: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(running.map { DurationFormat.hms($0.elapsed(now: context.date)) } ?? "0:00:00")
                .font(TrackerTypography.mono(workspace ? 23 : 30, relativeTo: .title))
                .foregroundStyle(running == nil ? .secondary : .primary)
                .fixedSize()
        }
    }

    @ViewBuilder private var continueButton: some View {
        if running == nil, store.latestStopped != nil {
            Button { if store.continueLatest() != nil { composingTimer = false } } label: { Label("Continue latest", systemImage: "arrow.counterclockwise") }
                .controlSize(.small)
        }
    }

    private var startStopButton: some View {
        Button(action: { if let running { commitRunning(); commands.stopTimer(running.id) } else { start() } }) {
            Label(running == nil ? "Start" : "Stop", systemImage: running == nil ? "play.fill" : "stop.fill")
                .foregroundStyle(workspace && colorScheme == .dark && running == nil ? Color(hex: "#0D1B3E") : .white)
                .fixedSize()
        }
        .buttonStyle(.borderedProminent)
        .tint(running == nil ? (workspace ? workspaceAccent : .green) : .red)
        .keyboardShortcut(descFocused ? nil : KeyboardShortcut.defaultAction)
    }

    @ViewBuilder private var suggestions: some View {
        let text = running == nil ? store.timerDraft.description : runningText
        let items = descFocused ? store.descriptionSuggestions(matching: text) : []
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(items) { e in
                    Button {
                        if running == nil {
                            store.timerDraft = DraftEntry(description: e.description, projectId: e.projectId, tagIds: e.tagIds)
                        } else { runningText = e.description; store.update(running!.id, patch: EntryPatch(description: e.description, projectId: e.projectId)) }
                    } label: {
                        HStack { Text(e.description).lineLimit(1); Spacer(); ProjectLabel(store: store, projectId: e.projectId).font(TrackerTypography.caption).foregroundStyle(.secondary) }
                            .padding(.vertical, 4).padding(.horizontal, 6).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }.background(RoundedRectangle(cornerRadius: 6).fill(.quaternary))
        }
    }

    private func start() {
        guard editorAccount == store.accountGeneration, store.startTimer(store.timerDraft) != nil else { return }
        store.timerDraft = DraftEntry()
        composingTimer = false
        syncRunningText()
        descFocused = true
    }

    private func commitRunning() {
        guard editorAccount == store.accountGeneration, descriptionDirty, !composingTimer, let editingTimerID,
              let r = store.activeTimer(id: editingTimerID) else { return }
        descriptionDirty = false
        guard runningText != r.description else { return }
        store.update(r.id, patch: EntryPatch(description: runningText))
    }

    private func syncRunningText() {
        descriptionDirty = false
        editingTimerID = store.current?.id
        runningText = store.current?.description ?? ""
    }

    private func resetEditor() {
        editorAccount = store.accountGeneration
        composingTimer = false
        splitEntry = nil
        discardOperation = nil
        showDiscard = false
        syncRunningText()
        descFocused = false
    }

    // MARK: pomodoro / favorites / today / calendar

    private var pomodoroRow: some View {
        HStack {
            Image(systemName: "timer")
            switch pomodoro.phase {
            case .idle: Text("Pomodoro \(settings.data.pomodoroFocusMinutes)/\(settings.data.pomodoroBreakMinutes)")
            case .focus: Text("Focus  \(Text(mmss(pomodoro.remaining)).font(TrackerTypography.mono(12, relativeTo: .callout)))")
            case .onBreak: Text("Break  \(Text(mmss(pomodoro.remaining)).font(TrackerTypography.mono(12, relativeTo: .callout)))")
            case .awaitingBreak: Text("Focus done")
            case .awaitingFocus: Text("Break done")
            }
            Spacer()
            switch pomodoro.phase {
            case .idle: Button("Start") { commands.startPomodoro() }.controlSize(.small)
            case .awaitingBreak: Button("Start break") { pomodoro.advance() }.controlSize(.small)
            case .awaitingFocus: Button("Start focus") { pomodoro.advance() }.controlSize(.small)
            default: Button("Skip") { pomodoro.advance() }.controlSize(.small); Button("Stop") { pomodoro.stop() }.controlSize(.small)
            }
        }.font(TrackerTypography.callout).padding(8).background(RoundedRectangle(cornerRadius: 8).fill(.quaternary.opacity(0.6)))
    }

    private func mmss(_ s: TimeInterval) -> String { String(format: "%d:%02d", Int(s) / 60, Int(s) % 60) }

    private var favoritesRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Favorites").font(TrackerTypography.caption).foregroundStyle(.secondary)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach(store.favorites) { f in
                        Button { store.startFrom(f) } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "star.fill").foregroundStyle(.yellow).font(.caption)
                                ProjectDot(project: store.project(f.projectId))
                                Text((f.description ?? "").isEmpty ? (store.project(f.projectId)?.name ?? "Favorite") : f.description!).lineLimit(1)
                            }
                        }.buttonStyle(.bordered).controlSize(.small)
                    }
                }
            }
        }
    }

    private var workspaceHistory: some View {
        VStack(alignment: .leading, spacing: 0) {
            timerCard
                .padding(14)
                .background(workspaceSurface, in: RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(workspaceRule).allowsHitTesting(false))
                .padding(16)

            HStack(spacing: 12) {
                Picker("History view", selection: $historyView) {
                    ForEach(HistoryView.allCases, id: \.self) { view in Text(view.rawValue).tag(view) }
                }
                .labelsHidden().pickerStyle(.segmented).fixedSize()
                Spacer()
                if historyView == .calendar, Calendar.autoupdatingCurrent.isDateInToday(selectedDate), settings.data.calendarEnabled {
                    Button { calendarEventsOpen.toggle() } label: {
                        Label("Calendar events", systemImage: "calendar.badge.clock")
                    }
                    .popover(isPresented: $calendarEventsOpen) {
                        calendarSection.padding(12).frame(minWidth: 285)
                    }
                }
                Button { commands.openManualEntry(nil) } label: {
                    Label("Manual entry", systemImage: "plus")
                }
            }.padding(.horizontal, 20)

            TimelineView(.periodic(from: .now, by: 5)) { context in
                HStack(spacing: 16) {
                    historyTotal("Today", seconds: store.todaySeconds(now: context.date))
                    Divider().frame(height: 20)
                    historyTotal("This week", seconds: store.weekSeconds(now: context.date))
                    Spacer()
                }
            }.padding(.horizontal, 20).padding(.vertical, 12)
            Divider()

            if historyView == .calendar {
                WorkspaceCalendar(store: store, commands: commands, accent: workspaceAccent, surface: workspaceSurface, rule: workspaceRule, selectedDate: $selectedDate)
                    .padding(16)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 15) {
                        if !store.invitations.isEmpty { invitationsSection }
                        if settings.data.pomodoroEnabled { pomodoroRow }
                        if !store.favorites.isEmpty { favoritesRow }
                        let days = store.recentEntryDays()
                        if days.isEmpty {
                            Text("No entries in the last seven days.").foregroundStyle(.secondary)
                        }
                        ForEach(days) { day in historyDay(day.day, entries: day.entries, seconds: day.seconds) }
                    }.padding(20)
                }
            }
        }
        .tint(workspaceAccent)
    }

    private func historyTotal(_ label: String, seconds: Int) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(TrackerTypography.caption).foregroundStyle(.secondary)
            Text(DurationFormat.hms(seconds)).font(TrackerTypography.mono(14, relativeTo: .headline))
        }
    }

    private func historyDay(_ day: Date, entries: [TTTimeEntry], seconds: Int, allowsEditing: Bool = true) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(day.formatted(.dateTime.weekday(.wide).month(.abbreviated).day())).font(TrackerTypography.heading)
                Spacer()
                Text(DurationFormat.hms(seconds)).font(TrackerTypography.mono(12, relativeTo: .callout))
            }.padding(10)
            .background(workspaceAccent.opacity(0.10))

            if entries.isEmpty {
                Text("No time tracked on this date.").foregroundStyle(.secondary).padding(10)
            }
            ForEach(entries) { entry in
                Divider()
                entryRow(entry, allowsEditing: allowsEditing).padding(.horizontal, 10).padding(.vertical, 5)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(workspaceSurface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(workspaceRule).allowsHitTesting(false))
    }

    private var todaySection: some View {
        VStack(alignment: .leading, spacing: 6) {
            TimelineView(.periodic(from: .now, by: 5)) { ctx in
                HStack {
                    Text("Today").font(TrackerTypography.heading)
                    Text(DurationFormat.hm(store.todaySeconds(now: ctx.date))).font(TrackerTypography.mono(14, relativeTo: .headline))
                    Spacer()
                    Text("This week").font(TrackerTypography.caption).foregroundStyle(.secondary)
                    Text(DurationFormat.hm(store.weekSeconds(now: ctx.date))).font(TrackerTypography.mono(12, relativeTo: .callout))
                }
            }
            let today = store.entries(on: Date())
            if today.isEmpty { Text("Nothing tracked yet today.").font(TrackerTypography.callout).foregroundStyle(.secondary) }
            ForEach(today) { e in entryRow(e) }
        }
    }

    private func entryRow(_ e: TTTimeEntry, allowsEditing: Bool = true) -> some View {
        let account = store.accountGeneration
        func selectSplit() {
            guard account == store.accountGeneration, store.owns(e) else { return }
            splitEntry = ScopedTimeEntry(entry: e, account: account)
        }
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(e.description.isEmpty ? "(no description)" : e.description).lineLimit(1)
                    .foregroundStyle(e.description.isEmpty ? .secondary : .primary)
                HStack(spacing: 4) {
                    ProjectLabel(store: store, projectId: e.projectId)
                    if e.isLocalOnly { Image(systemName: "icloud.slash").help("Saved on this Mac, waiting to sync") }
                }.font(TrackerTypography.caption).foregroundStyle(.secondary)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
                TimelineView(.periodic(from: .now, by: e.isRunning ? 1 : 3600)) { ctx in
                    Text(DurationFormat.hms(e.elapsed(now: ctx.date))).font(TrackerTypography.mono(12, relativeTo: .callout))
                }
                Text("\(timeText(e.start))–\(e.stop.map(timeText) ?? "now")").font(TrackerTypography.mono(10, relativeTo: .caption2)).foregroundStyle(.secondary)
            }
            if workspace, allowsEditing {
                Menu {
                    Button("Edit…") { if account == store.accountGeneration { commands.openManualEntry(e) } }
                    Button("Split at time…", action: selectSplit)
                    if !e.isRunning { Button("Continue") { if account == store.accountGeneration { store.startFrom(e) } } }
                } label: { Image(systemName: "ellipsis").accessibilityLabel("Entry actions") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            }
            if e.isRunning {
                Button { if account == store.accountGeneration { commands.stopTimer(e.id) } } label: { Image(systemName: "stop.circle.fill").font(.title3) }
                    .buttonStyle(.borderless).foregroundStyle(.red).accessibilityLabel("Stop timer").help("Stop timer")
            } else {
                Button { if account == store.accountGeneration { store.startFrom(e) } } label: { Image(systemName: "play.circle.fill").font(.title3) }
                    .buttonStyle(.borderless).accessibilityLabel("Continue entry").help("Continue")
            }
        }
        .padding(.vertical, 3)
        .contextMenu {
            Button("Split at time…", action: selectSplit)
            if allowsEditing { Button("Edit…") { if account == store.accountGeneration { commands.openManualEntry(e) } } }
            if !e.isRunning { Button("Continue") { if account == store.accountGeneration { store.startFrom(e) } } }
            if allowsEditing {
                Divider()
                Button("Delete", role: .destructive) { if account == store.accountGeneration { store.delete(e.id) } }
            }
        }
    }

    private var invitationsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Shared with you").font(TrackerTypography.heading)
            ForEach(store.invitations) { inv in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(inv.timeEntry.map { $0.description.isEmpty ? "(no description)" : $0.description } ?? "Shared entry").lineLimit(1)
                        Text("From \(inv.senderName ?? "a teammate")" + (inv.timeEntry.map { " · \(DurationFormat.compact($0.elapsed()))" } ?? ""))
                            .font(TrackerTypography.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Accept") { store.respond(to: inv, accept: true) }.controlSize(.small).buttonStyle(.borderedProminent)
                    Button("Decline") { store.respond(to: inv, accept: false) }.controlSize(.small)
                }
            }
        }.padding(8).background(RoundedRectangle(cornerRadius: 8).fill(.quaternary.opacity(0.6)))
    }

    private var goalsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Goals").font(TrackerTypography.heading)
            ForEach(store.goals) { g in
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(g.name).lineLimit(1)
                        Text(g.recurrence == "weekly" ? "this week" : "today").font(TrackerTypography.caption).foregroundStyle(.secondary)
                        Spacer()
                        Text("\(DurationFormat.hm(g.trackedSeconds)) / \(DurationFormat.hm(g.targetSeconds))").font(TrackerTypography.mono(12, relativeTo: .callout))
                    }
                    ProgressView(value: g.fraction).tint(g.isLimit ? (g.met == false ? .red : .orange) : (g.met == true ? .green : .accentColor))
                }
            }
        }
    }

    private var calendarSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Calendar").font(TrackerTypography.heading)
            if !calendar.authorized {
                Button("Allow calendar access") { commands.enableCalendar() }.controlSize(.small)
            } else if calendar.events.isEmpty {
                Text("No events today.").font(TrackerTypography.callout).foregroundStyle(.secondary)
            }
            ForEach(calendar.events.prefix(8)) { ev in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(ev.title).lineLimit(1)
                        Text("\(timeText(ev.start))–\(timeText(ev.end))").font(TrackerTypography.mono(11, relativeTo: .caption)).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if ev.end > Date() {
                        Button("Start") { store.startTimer(DraftEntry(description: ev.title)) }.controlSize(.small).help("Start a timer from this event")
                    }
                    if ev.start <= Date() {
                        Button("Add entry") {
                            commands.openCalendarEntry(ev.title, ev.start, min(ev.end, Date()))
                        }.controlSize(.small).help("Create an entry for the event's time")
                    }
                }.opacity(ev.end <= Date() ? 0.75 : 1)
            }
        }
    }
}
