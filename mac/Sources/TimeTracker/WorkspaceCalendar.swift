import SwiftUI
import TimeTrackerCore

struct WorkspaceCalendar: View {
    @ObservedObject var store: TrackerStore
    let commands: AppCommands
    let accent: Color
    let surface: Color
    let rule: Color
    @Binding var selectedDate: Date

    @State private var pastDay: RecentEntryDay?
    @State private var pastDayAccount: UUID?
    @State private var loadFailed = false
    @State private var refreshCount = 0
    @State private var saving = false
    @State private var editError: String?
    @State private var newSelection: Selection?

    @State private var splitEntry: ScopedTimeEntry?
    @State private var splitting = false
    @State private var splitMinute: Date?
    @AppStorage("calendarZoomLevel") private var zoomLevel = 0
    private let zoomHeights: [CGFloat] = [58, 116, 232, 464]

    private struct Selection: Identifiable {
        let span: DateInterval
        let account: UUID
        var id: DateInterval { span }
    }

    private struct LoadKey: Hashable {
        let day: Date
        let user: Int?
        let server: URL?
        let refresh: Int
        let account: UUID
    }

    var body: some View {
        let account = store.accountGeneration
        let zoom = min(max(0, zoomLevel), zoomHeights.count - 1)
        let day = CalendarDay(containing: selectedDate, minuteStep: [15, 5, 1, 1][zoom])
        let cached = store.hasCachedHistory(on: selectedDate)
        let history = pastDayAccount == account ? pastDay.flatMap { $0.day == day.span.start ? $0 : nil } : nil
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 9) {
                Button { stepDate(-1) } label: { Image(systemName: "chevron.left") }
                    .accessibilityLabel("Previous day")
                Button { stepDate(1) } label: { Image(systemName: "chevron.right") }
                    .accessibilityLabel("Next day")
                DatePicker("Calendar date", selection: $selectedDate, displayedComponents: .date)
                    .labelsHidden().fixedSize()
                Button("Today") { selectedDate = Date() }.tint(accent)
                Spacer()
                Button { zoomLevel = zoom - 1 } label: { Image(systemName: "minus.magnifyingglass") }
                    .disabled(zoom == 0).help("Zoom out").accessibilityLabel("Zoom out")
                Button { zoomLevel = zoom + 1 } label: { Image(systemName: "plus.magnifyingglass") }
                    .disabled(zoom == zoomHeights.count - 1).help("Zoom in").accessibilityLabel("Zoom in")
                Button(splitting ? "Cancel split" : "Split entry") { splitting.toggle() }
                    .help("Choose a point inside a calendar entry")
                if saving {
                    ProgressView().controlSize(.small).accessibilityLabel("Saving entry")
                } else if cached || history != nil {
                    Text(DurationFormat.hms(cached ? store.daySeconds(on: selectedDate) : history?.seconds ?? 0))
                        .font(TrackerTypography.mono(12, relativeTo: .callout))
                        .accessibilityLabel("Total time")
                }
            }
            .controlSize(.small)
            .disabled(saving)
            if let editError {
                HStack {
                    Text(editError).foregroundStyle(.red).font(TrackerTypography.callout)
                    Spacer()
                    Button("Open web app", action: commands.openWebApp).buttonStyle(.link)
                }
            }
            if cached || history != nil {
                CalendarDayGrid(day: day, entries: cached ? store.entries(on: selectedDate) : history?.entries ?? [],
                                projects: store.projects, accent: accent, hourHeight: zoomHeights[zoom],
                                splitting: splitting, split: { entry, minute in
                                    guard account == store.accountGeneration, store.owns(entry) else { return }
                                    splitMinute = minute
                                    splitEntry = ScopedTimeEntry(entry: entry, account: account)
                                    splitting = false
                                },
                                create: { newSelection = Selection(span: $0, account: account) },
                                adjust: { adjust($0, to: $1, account: account) },
                                stop: { if account == store.accountGeneration { commands.stopTimer($0) } },
                                edit: { entry in
                                    guard account == store.accountGeneration else { return }
                                    if store.entries.contains(where: { $0.id == entry.id }) { commands.openManualEntry(entry) }
                                    else { commands.openWebApp() }
                                },
                                editTitle: { entry in
                                    store.entries.contains(where: { $0.id == entry.id }) ? "Edit entry" : "Edit details in web app"
                                })
                    .disabled(saving)
                    .id(day.span.start)
                    .background(surface, in: RoundedRectangle(cornerRadius: 11))
                    .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(rule).allowsHitTesting(false))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
            } else if loadFailed {
                Text("Couldn’t load entries for this date.").foregroundStyle(.secondary)
                Button("Retry") { refreshCount += 1 }
                Spacer()
            } else {
                ProgressView("Loading entries").controlSize(.small)
                Spacer()
            }
        }
        .onChange(of: day.span.start) { editError = nil }
        .onChange(of: account) {
            splitEntry = nil; newSelection = nil; splitting = false; editError = nil
        }
        .task(id: LoadKey(day: day.span.start, user: store.user?.id, server: store.baseURL, refresh: refreshCount, account: account)) {
            loadFailed = false
            pastDay = nil
            guard !cached else { return }
            do {
                let loaded = try await store.fetchHistory(on: day.span.start)
                if !Task.isCancelled, account == store.accountGeneration {
                    pastDay = loaded
                    pastDayAccount = account
                }
            } catch {
                if !Task.isCancelled { loadFailed = true }
            }
        }
        .sheet(item: $splitEntry) { selection in
            SplitEntrySheet(store: store, selection: selection, selected: splitMinute) {
                if !store.hasCachedHistory(on: selectedDate) { refreshCount += 1 }
            }
        }
        .sheet(item: $newSelection) { selection in
            CalendarEntrySheet(store: store, span: selection.span, account: selection.account, accent: accent) {
                if !store.hasCachedHistory(on: selection.span.start) { refreshCount += 1 }
            }
        }
    }

    private func stepDate(_ days: Int) {
        if let target = Calendar.autoupdatingCurrent.date(byAdding: .day, value: days, to: selectedDate) {
            selectedDate = target
        }
    }

    private func adjust(_ entry: TTTimeEntry, to span: DateInterval, account: UUID) {
        let patch = EntryPatch(start: entry.start != span.start ? span.start : nil,
                               stop: entry.stop != span.end ? span.end : nil)
        guard account == store.accountGeneration, !patch.isEmpty, !saving else { return }
        editError = nil
        saving = true
        Task {
            let result = await store.updateChecked(entry.id, patch: patch, account: account, observed: entry)
            saving = false
            guard account == store.accountGeneration else { return }
            editError = result
            if !store.hasCachedHistory(on: selectedDate) { refreshCount += 1 }
        }
    }
}

private struct CalendarDayGrid: View {
    let day: CalendarDay
    let entries: [TTTimeEntry]
    let projects: [TTProject]
    let accent: Color
    let hourHeight: CGFloat
    let splitting: Bool
    let split: (TTTimeEntry, Date?) -> Void
    let create: (DateInterval) -> Void
    let adjust: (TTTimeEntry, DateInterval) -> Void
    let stop: (Int) -> Void
    let edit: (TTTimeEntry) -> Void
    let editTitle: (TTTimeEntry) -> String

    @State private var topHour = 0

    private struct HourPreference: PreferenceKey {
        static let defaultValue = 0
        static func reduce(value: inout Int, nextValue: () -> Int) { value = nextValue() }
    }

    @GestureState private var selection: DateInterval?
    @GestureState private var change: Change?

    private struct Change {
        let id: Int
        let span: DateInterval
    }

    private struct Block: Identifiable {
        let entry: TTTimeEntry
        let span: DateInterval
        let shown: DateInterval
        let lane: Int
        let laneCount: Int
        var id: Int { entry.id }
    }

    private let gutter: CGFloat = 64
    private var hours: Range<Int> { 0..<Int(ceil(day.span.duration / 3600)) }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let blocks = layout(at: context.date)
            let anchor = blocks.first?.shown.start ?? (day.span.contains(context.date) ? context.date : nil)
            let visibleHour = anchor.map { max(0, Int($0.timeIntervalSince(day.span.start) / 3600) - 1) } ?? 8
            ScrollViewReader { scroller in
                ScrollView {
                    GeometryReader { proxy in
                        let width = max(1, proxy.size.width - gutter)
                        ZStack(alignment: .topLeading) {
                            hourLines
                            Rectangle().fill(.clear).contentShape(Rectangle())
                                .frame(width: width, height: height(day.span.duration))
                                .offset(x: gutter)
                                .gesture(createGesture, including: splitting ? .none : .all)
                                .accessibilityHidden(true)
                            ForEach(blocks) { block in
                                let laneWidth = width / CGFloat(block.laneCount)
                                entryBlock(block, width: laneWidth - 4)
                                    .offset(x: gutter + CGFloat(block.lane) * laneWidth + 2, y: y(block.shown.start))
                            }
                            if let selection {
                                preview(selection, color: accent)
                                    .frame(width: max(1, width - 4))
                                    .offset(x: gutter + 2, y: y(selection.start))
                            }
                            if let change,
                               let block = blocks.first(where: { $0.id == change.id }),
                               let clipped = day.clipping(change.span) {
                                let laneWidth = width / CGFloat(block.laneCount)
                                preview(clipped, color: color(for: block.entry))
                                    .frame(width: max(1, laneWidth - 4))
                                    .offset(x: gutter + CGFloat(block.lane) * laneWidth + 2, y: y(clipped.start))
                            }
                            if context.date >= day.span.start, context.date < day.span.end {
                                Rectangle().fill(Color(hex: "#c75e4f"))
                                    .frame(width: width, height: 1)
                                    .offset(x: gutter, y: y(context.date))
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                        }
                        .coordinateSpace(name: "calendar-day")
                        .preference(key: HourPreference.self, value: max(0, Int(-proxy.frame(in: .named("calendar-scroll")).minY / hourHeight)))
                    }
                    .frame(height: height(day.span.duration))
                    .padding(.vertical, 4)
                }
                .coordinateSpace(name: "calendar-scroll")
                .onPreferenceChange(HourPreference.self) { topHour = $0 }
                .onChange(of: hourHeight) { _ in scroller.scrollTo(topHour, anchor: .top) }
                .onAppear { scroller.scrollTo(visibleHour, anchor: .top) }
            }
        }
    }

    private var hourLines: some View {
        VStack(spacing: 0) {
            ForEach(hours, id: \.self) { hour in
                HStack(alignment: .top, spacing: 6) {
                    Text(day.span.start.addingTimeInterval(Double(hour) * 3600), format: .dateTime.hour().minute())
                        .font(TrackerTypography.mono(10, relativeTo: .caption2)).foregroundStyle(.secondary)
                        .lineLimit(1).frame(width: gutter - 6, alignment: .trailing)
                    Rectangle().fill(.quaternary).frame(height: 1)
                }
                .frame(height: hourHeight, alignment: .top)
                .id(hour)
            }
        }
        .accessibilityHidden(true)
    }

    private func layout(at now: Date) -> [Block] {
        let visible = entries.compactMap { entry -> (TTTimeEntry, DateInterval, DateInterval)? in
            let end = entry.stop ?? now
            guard end > entry.start else { return nil }
            let span = DateInterval(start: entry.start, end: end)
            return day.clipping(span).map { (entry, span, $0) }
        }.sorted { ($0.2.start, $0.0.id) < ($1.2.start, $1.0.id) }

        var result: [Block] = []
        var lanes: [Date] = []
        var group: [(TTTimeEntry, DateInterval, DateInterval, Int)] = []
        func finishGroup() {
            result += group.map { Block(entry: $0.0, span: $0.1, shown: $0.2, lane: $0.3, laneCount: lanes.count) }
            group.removeAll()
            lanes.removeAll()
        }
        for (entry, span, shown) in visible {
            // Layout accounts for the visual minimum for short entries.
            let end = max(shown.end, shown.start.addingTimeInterval(20 / hourHeight * 3600))
            if lanes.allSatisfy({ $0 <= shown.start }) { finishGroup() }
            let lane = lanes.firstIndex(where: { $0 <= shown.start }) ?? lanes.count
            if lane == lanes.count { lanes.append(end) } else { lanes[lane] = end }
            group.append((entry, span, shown, lane))
        }
        finishGroup()
        return result
    }

    private func entryBlock(_ block: Block, width: CGFloat) -> some View {
        let entry = block.entry
        let title = entry.description.isEmpty ? "(no description)" : entry.description
        let project = projects.first(where: { $0.id == entry.projectId })
        let tint = color(for: entry)
        let blockHeight = max(20, height(block.shown.duration))
        return ZStack {
            RoundedRectangle(cornerRadius: 5).fill(tint.opacity(0.15))
            RoundedRectangle(cornerRadius: 5).strokeBorder(tint.opacity(0.55))
            HStack(spacing: 5) {
                Capsule().fill(tint).frame(width: 3)
                Text(title).font(TrackerTypography.captionSemibold).lineLimit(1)
                if let project { Text(project.name).font(TrackerTypography.captionSmall).foregroundStyle(.secondary).lineLimit(1) }
                Spacer(minLength: 0)
                if entry.isRunning { Image(systemName: "record.circle").font(.caption2) }
            }
            .padding(.horizontal, 5)
            .padding(.vertical, 2)

            if splitting {
                Color.clear.contentShape(Rectangle()).onTapGesture { point in
                    let time = block.shown.start.addingTimeInterval(seconds(point.y))
                    let minute = Calendar.current.dateInterval(of: .minute, for: time)!.start
                    split(entry, minute)
                }
            } else if entry.isRunning {
                Color.clear.contentShape(Rectangle()).onTapGesture { edit(entry) }
            } else {
                Color.clear.contentShape(Rectangle())
                    .gesture(editGesture(block, edge: .move))
                    .onTapGesture { edit(entry) }
                VStack(spacing: 0) {
                    if block.shown.start == block.span.start { handle(block, edge: .start) }
                    Spacer(minLength: 0)
                    if block.shown.end == block.span.end { handle(block, edge: .end) }
                }
            }
        }
        .frame(width: max(1, width), height: blockHeight)
        .opacity(change?.id == entry.id ? 0.25 : 1)
        .help("\(title) · \(timeText(entry.start))–\(entry.stop.map(timeText) ?? "Running")")
        .contextMenu {
            Button("Split at time…") { split(entry, nil) }
            Button(editTitle(entry)) { edit(entry) }
            if entry.isRunning { Button("Stop timer") { stop(entry.id) } }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue("\(timeText(entry.start))–\(entry.stop.map(timeText) ?? "Running")")
        .accessibilityAction(named: Text("Split at time")) { split(entry, nil) }
        .accessibilityAction(named: Text(editTitle(entry))) { edit(entry) }
    }

    private func handle(_ block: Block, edge: CalendarDay.Edge) -> some View {
        ZStack {
            Color.clear
            Capsule().fill(color(for: block.entry).opacity(0.65)).frame(width: 16, height: 2)
        }
        .frame(height: 4)
        .contentShape(Rectangle())
        .gesture(editGesture(block, edge: edge))
        .accessibilityHidden(true)
    }

    private func preview(_ interval: DateInterval, color: Color) -> some View {
        RoundedRectangle(cornerRadius: 5)
            .fill(color.opacity(0.24))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(color, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            .frame(height: max(2, height(interval.duration)))
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    private var createGesture: some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named("calendar-day"))
            .updating($selection) { value, state, _ in
                state = day.creation(from: seconds(value.startLocation.y), to: seconds(value.location.y))
            }
            .onEnded { value in
                if let span = day.creation(from: seconds(value.startLocation.y), to: seconds(value.location.y)) { create(span) }
            }
    }

    private func editGesture(_ block: Block, edge: CalendarDay.Edge) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named("calendar-day"))
            .updating($change) { value, state, _ in
                state = Change(id: block.id, span: day.adjust(block.span, by: seconds(value.translation.height), edge: edge))
            }
            .onEnded { value in
                adjust(block.entry, day.adjust(block.span, by: seconds(value.translation.height), edge: edge))
            }
    }

    private func color(for entry: TTTimeEntry) -> Color {
        projects.first(where: { $0.id == entry.projectId }).map { Color(hex: $0.color) } ?? accent
    }

    private func height(_ duration: TimeInterval) -> CGFloat { duration / 3600 * hourHeight }
    private func seconds(_ offset: CGFloat) -> TimeInterval { offset / hourHeight * 3600 }
    private func y(_ date: Date) -> CGFloat { height(date.timeIntervalSince(day.span.start)) }
}

struct SplitEntrySheet: View {
    @ObservedObject var store: TrackerStore
    let selection: ScopedTimeEntry
    private var entry: TTTimeEntry { selection.entry }
    let onSave: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var minute: Date
    @State private var saving = false
    @State private var error: String?

    init(store: TrackerStore, selection: ScopedTimeEntry, selected: Date? = nil, onSave: @escaping () -> Void = {}) {
        self.store = store
        self.selection = selection
        self.onSave = onSave
        let entry = selection.entry
        let end = entry.stop ?? Date()
        let midpoint = entry.start.addingTimeInterval(end.timeIntervalSince(entry.start) / 2)
        let rounded = Calendar.current.dateInterval(of: .minute, for: midpoint)!.start
        _minute = State(initialValue: selected ?? (rounded > entry.start ? rounded : rounded.addingTimeInterval(60)))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Split entry").font(TrackerTypography.heading)
            Text(entry.description.isEmpty ? "Untitled entry" : entry.description)
            DatePicker("Split at", selection: $minute, displayedComponents: [.date, .hourAndMinute])
            if entry.isRunning { Text("The second part will keep running.").font(TrackerTypography.callout) }
            if let error { Text(error).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Split") {
                    saving = true
                    Task {
                        error = await store.splitChecked(selection, at: minute)
                        saving = false
                        if error == nil { onSave(); dismiss() }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(minute <= entry.start || minute >= (entry.stop ?? Date()))
            }
        }.padding(20).frame(width: 360).disabled(saving).interactiveDismissDisabled(saving)
    }
}

private struct CalendarEntrySheet: View {
    @ObservedObject var store: TrackerStore
    @Environment(\.dismiss) private var dismiss
    let span: DateInterval
    let account: UUID
    let accent: Color
    let onSave: () -> Void
    @State private var draft = DraftEntry()
    @State private var projectsOpen = false
    @State private var tagsOpen = false
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("New entry").font(TrackerTypography.heading)
            Text("\(span.start.formatted(.dateTime.weekday().month().day())) · \(timeText(span.start))–\(timeText(span.end))")
                .foregroundStyle(.secondary)
            TextField("Description", text: $draft.description)
            HStack(spacing: 9) {
                Button { projectsOpen.toggle() } label: { ProjectLabel(store: store, projectId: draft.projectId) }
                    .popover(isPresented: $projectsOpen) {
                        ProjectPicker(store: store, selected: draft.projectId) { draft.projectId = $0; projectsOpen = false }
                    }
                Button(draft.tagIds.isEmpty ? "Tags" : "\(draft.tagIds.count) tags") { tagsOpen.toggle() }
                    .popover(isPresented: $tagsOpen) { TagPicker(store: store, selected: $draft.tagIds) }
            }
            if let error { Text(error).foregroundStyle(.red).font(TrackerTypography.callout) }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Add entry") { Task { await save() } }
                    .buttonStyle(.borderedProminent).tint(accent).keyboardShortcut(.defaultAction)
            }
        }
        .disabled(saving)
        .padding(20)
        .frame(width: 370)
    }

    private func save() async {
        guard account == store.accountGeneration, !saving else { return }
        guard let workspace = store.workspaceId else { error = "Connect Time Tracker to add the entry."; return }
        saving = true
        error = await store.createChecked(NewEntry(workspaceId: workspace, description: draft.description,
                                                    projectId: draft.projectId, tagIds: draft.tagIds, billable: true,
                                                    start: span.start, stop: span.end))
        saving = false
        if error == nil, account == store.accountGeneration { onSave(); dismiss() }
    }
}
