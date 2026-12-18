import SwiftUI
import TimeTrackerCore

struct TimelineWindowView: View {
    @ObservedObject var store: TrackerStore
    @ObservedObject var settings: AppSettings
    let recorder: TimelineRecorder
    let commands: AppCommands

    @State private var dayOffset = 0
    @State private var segments: [TimelineSegment] = []
    @State private var selection = Set<Date>()
    @State private var description = ""
    @State private var projectId: Int?
    @State private var showProjects = false
    @State private var message: String?

    private var day: Date {
        Calendar.current.date(byAdding: .day, value: -dayOffset, to: Calendar.current.startOfDay(for: Date()))!
    }

    private var span: (start: Date, end: Date)? {
        let chosen = segments.filter { selection.contains($0.id) }
        guard let s = chosen.map(\.start).min(), let e = chosen.map(\.end).max() else { return nil }
        return (s, e)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !settings.data.timelineEnabled {
                HStack {
                    Image(systemName: "eye.slash")
                    Text("Timeline is off. It records the frontmost app (and window title if Accessibility is allowed) every 30 seconds, kept only on this Mac for 14 days.")
                        .font(TrackerTypography.callout)
                    Spacer()
                    Button("Turn on") { settings.data.timelineEnabled = true; recorder.refresh() }
                }.padding(8).background(RoundedRectangle(cornerRadius: 8).fill(.quaternary))
            }
            HStack {
                Picker("Day", selection: $dayOffset) {
                    ForEach(0..<14, id: \.self) { i in
                        Text(i == 0 ? "Today" : i == 1 ? "Yesterday" : Calendar.current.date(byAdding: .day, value: -i, to: Date())!.formatted(.dateTime.weekday(.abbreviated).day().month()))
                            .tag(i)
                    }
                }.frame(width: 220)
                Button { load() } label: { Image(systemName: "arrow.clockwise") }.help("Refresh")
                Spacer()
                let recorded = DurationFormat.compact(segments.reduce(0) { $0 + $1.seconds })
                Text("\(Text(recorded).font(TrackerTypography.mono())) recorded").foregroundStyle(.secondary)
            }
            bar
            HSplitView {
                List(selection: $selection) {
                    ForEach(segments) { s in
                        HStack {
                            Circle().fill(color(for: s.app)).frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(s.app)
                                if let t = s.titles.first { Text(t).font(TrackerTypography.caption).foregroundStyle(.secondary).lineLimit(1) }
                            }
                            Spacer()
                            Text("\(timeText(s.start))–\(timeText(s.end))").font(TrackerTypography.mono(11, relativeTo: .caption)).foregroundStyle(.secondary)
                            Text(DurationFormat.compact(s.seconds)).font(TrackerTypography.mono()).frame(width: 60, alignment: .trailing)
                        }.tag(s.id)
                    }
                }.frame(minWidth: 380)
                totals.frame(minWidth: 220, maxWidth: 260)
            }
            createBar
        }
        .padding(12)
        .frame(minWidth: 700, minHeight: 460)
        .onAppear { load() }
        .onChange(of: dayOffset) { _ in selection = []; load() }
        .onChange(of: selection) { _ in suggest() }
    }

    private var bar: some View {
        GeometryReader { geo in
            let total = 86400.0
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 4).fill(.quaternary)
                ForEach(segments) { s in
                    let x = s.start.timeIntervalSince(day) / total * geo.size.width
                    let w = max(1, Double(s.seconds) / total * geo.size.width)
                    Rectangle().fill(color(for: s.app).opacity(selection.contains(s.id) ? 1 : 0.7)).frame(width: w).offset(x: x)
                }
            }
        }.frame(height: 22).clipShape(RoundedRectangle(cornerRadius: 4))
            .overlay(alignment: .bottomLeading) { Text("0:00").font(TrackerTypography.mono(8, relativeTo: .caption2)).foregroundStyle(.secondary).offset(y: 10) }
            .padding(.bottom, 10)
    }

    private var totals: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("By app").font(TrackerTypography.heading)
            ForEach(Timeline.appTotals(segments, from: day, to: day.addingTimeInterval(86400)).prefix(10), id: \.app) { t in
                HStack {
                    Circle().fill(color(for: t.app)).frame(width: 8, height: 8)
                    Text(t.app).lineLimit(1)
                    Spacer()
                    Text(DurationFormat.compact(t.seconds)).font(TrackerTypography.mono())
                }
            }
            Spacer()
            Button("Delete all timeline data…", role: .destructive) {
                let a = NSAlert(); a.messageText = "Delete all recorded timeline data?"; a.informativeText = "This cannot be undone."
                a.addButton(withTitle: "Delete"); a.addButton(withTitle: "Cancel")
                if a.runModal() == .alertFirstButtonReturn { recorder.store.clear(); load() }
            }.controlSize(.small)
        }.padding(8)
    }

    private var createBar: some View {
        HStack {
            if let span {
                Text("\(timeText(span.start))–\(timeText(span.end)) (\(DurationFormat.compact(Int(span.end.timeIntervalSince(span.start)))))").font(TrackerTypography.mono())
                TextField("Description", text: $description).textFieldStyle(.roundedBorder)
                Button { showProjects.toggle() } label: { ProjectLabel(store: store, projectId: projectId) }
                    .popover(isPresented: $showProjects) { ProjectPicker(store: store, selected: projectId) { projectId = $0; showProjects = false } }
                Button("Create time entry") {
                    if let ws = store.workspaceId {
                        guard store.createEntry(NewEntry(workspaceId: ws, description: description, projectId: projectId, billable: true, start: span.start, stop: min(span.end, Date()))) != nil else {
                            message = TrackerStore.projectRequiredMessage
                            return
                        }
                        message = "Entry created."; selection = []
                    }
                }.buttonStyle(.borderedProminent)
                if let message { Text(message).foregroundStyle(.red) }
            } else {
                Text(message ?? "Select one or more rows to turn that span into a time entry.").foregroundStyle(.secondary)
            }
        }.frame(minHeight: 28)
    }

    private func suggest() {
        message = nil
        if let span { description = Timeline.suggestedDescription(segments, from: span.start, to: span.end) }
    }

    private func load() {
        let samples = recorder.store.samples(from: day, to: day.addingTimeInterval(86400))
        segments = Timeline.aggregate(samples)
    }

    private func color(for app: String) -> Color {
        var h: UInt32 = 5381
        for u in app.unicodeScalars { h = (h &* 33) &+ u.value }
        return Color(hue: Double(h % 360) / 360, saturation: 0.55, brightness: 0.8)
    }
}
