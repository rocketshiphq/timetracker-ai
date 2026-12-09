import SwiftUI
import TimeTrackerCore

struct TimerView: View {
    @EnvironmentObject var model: AppModel
    @State private var draft = EntryDraft()
    @State private var showProjects = false
    @State private var showTags = false
    @State private var editing: TTTimeEntry?
    @FocusState private var descriptionFocused: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    SyncBanner()
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        if let r = model.running { runningCard(r, now: ctx.date) } else { startCard }
                    }
                    todayCard
                    if !model.favorites.isEmpty { favoritesRow }
                    recentSection
                }
                .padding(.vertical)
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("Timer")
            .refreshable { await model.refresh() }
            .sheet(isPresented: $showProjects) { ProjectPicker(projectId: $draft.projectId) }
            .sheet(isPresented: $showTags) { TagPicker(tagIds: $draft.tagIds) }
            .sheet(item: $editing) { e in EntryEditorView(entry: e) }
        }
    }

    // MARK: idle: start a timer

    private var startCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField("What are you working on?", text: $draft.description)
                .font(.title3)
                .focused($descriptionFocused)
                .submitLabel(.done)
                .accessibilityIdentifier("descriptionField")
            let suggestions = descriptionFocused ? Suggestions.matching(draft.description, in: model.entries) : []
            if !suggestions.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(suggestions) { s in
                        Button {
                            draft.description = s.description; draft.projectId = s.projectId
                            draft.tagIds = s.tagIds; draft.billable = s.billable
                            descriptionFocused = false
                        } label: {
                            HStack {
                                Text(s.description).lineLimit(1)
                                Spacer()
                                if let p = model.project(s.projectId) { ProjectDot(color: p.color) }
                            }
                            .padding(.vertical, 8)
                        }
                        .buttonStyle(.plain)
                        Divider()
                    }
                }
            }
            HStack(spacing: 10) {
                Button { showProjects = true } label: {
                    ProjectLabel(project: model.project(draft.projectId))
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projectButton")
                Button { showTags = true } label: {
                    Label(draft.tagIds.isEmpty ? "Tags" : "\(draft.tagIds.count)", systemImage: "tag")
                        .font(.subheadline)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                }
                .buttonStyle(.plain)
                Button { draft.billable.toggle() } label: {
                    Image(systemName: draft.billable ? "dollarsign.circle.fill" : "dollarsign.circle")
                        .font(.title3)
                        .foregroundStyle(draft.billable ? .green : .secondary)
                        .padding(6)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Billable")
                .accessibilityValue(draft.billable ? "On" : "Off")
                Spacer()
            }
            Button {
                descriptionFocused = false
                model.startTimer(draft)
                draft = EntryDraft()
            } label: {
                Label("Start", systemImage: "play.fill").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(Color.brand)
            .accessibilityIdentifier("startButton")
            .disabled(model.workspaceId == nil)
        }
        .padding()
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .padding(.horizontal)
    }

    // MARK: running

    private func runningCard(_ r: TTTimeEntry, now: Date) -> some View {
        let p = model.project(r.projectId)
        return VStack(alignment: .leading, spacing: 10) {
            Text("RUNNING").font(.caption.weight(.semibold)).foregroundStyle(Color.brand)
            Text(r.description.isEmpty ? "(no description)" : r.description).font(.title3).lineLimit(2)
            ProjectLabel(project: p)
            Text(timerInterval: r.start...Date.distantFuture, countsDown: false)
                .font(.system(size: 52, weight: .semibold, design: .rounded)).monospacedDigit()
                .frame(maxWidth: .infinity, alignment: .center)
                .accessibilityIdentifier("runningTimer")
            Button { model.stopTimer() } label: {
                Label("Stop", systemImage: "stop.fill").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
            .accessibilityIdentifier("stopButton")
            Button { editing = r } label: { Label("Edit", systemImage: "pencil").frame(maxWidth: .infinity) }
                .buttonStyle(.bordered)
        }
        .padding()
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(hex: p?.color, fallback: Color.brand).opacity(0.6), lineWidth: 1.5))
        .padding(.horizontal)
    }

    private var todayCard: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            HStack {
                VStack(alignment: .leading) {
                    Text("Today").font(.caption).foregroundStyle(.secondary)
                    Text(DurationFormat.hms(model.todaySeconds(now: ctx.date))).font(.title2.weight(.semibold)).monospacedDigit()
                        .accessibilityIdentifier("todayTotal")
                }
                Spacer()
                if let s = model.reminderStatus, s.state == .due || s.state == .overdue {
                    Label(s.state == .overdue ? "Hours overdue" : "Log yesterday's time", systemImage: "exclamationmark.circle.fill")
                        .font(.footnote).foregroundStyle(.orange)
                }
            }
            .padding()
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
            .padding(.horizontal)
        }
    }

    private var favoritesRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Favourites").font(.headline).padding(.horizontal)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(model.favorites) { f in
                        Button { model.startFavorite(f) } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "star.fill").foregroundStyle(.yellow)
                                Text((f.description ?? "").isEmpty ? (model.project(f.projectId)?.name ?? "Favourite") : f.description!).lineLimit(1)
                                if let p = model.project(f.projectId) { ProjectDot(color: p.color) }
                            }
                            .font(.subheadline)
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .background(Color(.secondarySystemGroupedBackground), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal)
            }
        }
    }

    private var recentSection: some View {
        let today = model.sections.first { Calendar.current.isDateInToday($0.day) }
        return VStack(alignment: .leading, spacing: 8) {
            if let today {
                Text("Today's entries").font(.headline).padding(.horizontal)
                VStack(spacing: 0) {
                    ForEach(today.entries) { e in
                        HStack {
                            EntryRow(entry: e, now: Date()).onTapGesture { editing = e }
                            if !e.isRunning {
                                Button { model.continueEntry(e) } label: { Image(systemName: "play.circle.fill").font(.title2).foregroundStyle(Color.brand) }
                                    .buttonStyle(.plain).accessibilityLabel("Continue")
                            }
                        }
                        .padding(.horizontal).padding(.vertical, 10)
                        if e.id != today.entries.last?.id { Divider().padding(.leading) }
                    }
                }
                .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
                .padding(.horizontal)
            }
        }
    }
}
