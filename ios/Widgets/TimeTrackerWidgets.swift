import AppIntents
import SwiftUI
import TimeTrackerCore
import WidgetKit

@main
struct TimeTrackerWidgetBundle: WidgetBundle {
    var body: some Widget {
        TimerWidget()
        TimerLiveActivity()
    }
}

// MARK: Timeline

struct TimerWidgetEntry: TimelineEntry {
    var date: Date
    var snapshot: TimerSnapshot
}

struct TimerProvider: TimelineProvider {
    func placeholder(in context: Context) -> TimerWidgetEntry {
        var s = TimerSnapshot()
        s.connected = true
        s.running = .init(id: 1, workspaceId: 1, description: "Design review", projectName: "Website", projectColor: "#1A9E9E", start: Date().addingTimeInterval(-1500))
        s.completedToday = 7200
        return TimerWidgetEntry(date: Date(), snapshot: s)
    }

    func getSnapshot(in context: Context, completion: @escaping (TimerWidgetEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : TimerWidgetEntry(date: Date(), snapshot: SharedStore.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (WidgetKit.Timeline<TimerWidgetEntry>) -> Void) {
        let now = Date()
        let midnight = Calendar.current.startOfDay(for: now).addingTimeInterval(86400)
        // Live counters tick on their own; the timeline only needs to roll over at midnight and pick up reloads.
        completion(WidgetKit.Timeline(entries: [TimerWidgetEntry(date: now, snapshot: SharedStore.load())], policy: .after(min(midnight, now.addingTimeInterval(3600)))))
    }
}

// MARK: Views

struct LiveTimer: View {
    var start: Date
    var font: Font = .title2
    var body: some View {
        Text(timerInterval: start...Date.distantFuture, countsDown: false)
            .font(font.weight(.semibold))
            .monospacedDigit()
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct TodayTotal: View {
    var snapshot: TimerSnapshot
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Today").font(.caption2).foregroundStyle(.secondary)
            if let anchor = snapshot.todayAnchor() {
                Text(timerInterval: anchor...Date.distantFuture, countsDown: false, showsHours: true)
                    .font(.headline).monospacedDigit().frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text(DurationFormat.hms(snapshot.effectiveCompleted())).font(.headline).monospacedDigit()
            }
        }
    }
}

struct ActionButton: View {
    var snapshot: TimerSnapshot
    var body: some View {
        if snapshot.running != nil {
            Button(intent: StopTimerIntent()) { Label("Stop", systemImage: "stop.fill").font(.footnote.weight(.semibold)).frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).tint(.red)
        } else if snapshot.last != nil {
            Button(intent: StartTimerIntent()) { Label("Start", systemImage: "play.fill").font(.footnote.weight(.semibold)).frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).tint(Color.brand)
        }
    }
}

struct RunningInfo: View {
    var snapshot: TimerSnapshot
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let r = snapshot.running {
                HStack(spacing: 5) {
                    Circle().fill(Color(hex: r.projectColor, fallback: Color.brand)).frame(width: 8, height: 8)
                    Text(r.projectName ?? "No project").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Text(r.description.isEmpty ? "(no description)" : r.description).font(.subheadline).lineLimit(2)
                LiveTimer(start: r.start, font: .title2)
            } else if !snapshot.connected {
                Label("Not connected", systemImage: "stopwatch").font(.subheadline).foregroundStyle(.secondary)
                Text("Open Time Tracker to connect.").font(.caption).foregroundStyle(.secondary)
            } else {
                Label("No timer running", systemImage: "stopwatch").font(.subheadline).foregroundStyle(.secondary)
                if let l = snapshot.last {
                    Text("Last: \(l.description.isEmpty ? (l.projectName ?? "entry") : l.description)").font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
        }
    }
}

struct TimerWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: TimerWidgetEntry

    var body: some View {
        Group {
            switch family {
            case .systemMedium:
                HStack(alignment: .center, spacing: 14) {
                    VStack(alignment: .leading, spacing: 8) {
                        RunningInfo(snapshot: entry.snapshot)
                        Spacer(minLength: 0)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .leading, spacing: 10) {
                        TodayTotal(snapshot: entry.snapshot)
                        ActionButton(snapshot: entry.snapshot)
                    }
                    .frame(width: 120)
                }
            default:
                VStack(alignment: .leading, spacing: 6) {
                    RunningInfo(snapshot: entry.snapshot)
                    Spacer(minLength: 0)
                    if entry.snapshot.connected {
                        HStack {
                            TodayTotal(snapshot: entry.snapshot)
                            Spacer(minLength: 0)
                        }
                    }
                    ActionButton(snapshot: entry.snapshot)
                }
            }
        }
        .containerBackground(for: .widget) { Color(.systemBackground) }
        .widgetURL(URL(string: "timetracker://open"))
    }
}

struct TimerWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "TimerWidget", provider: TimerProvider()) { entry in
            TimerWidgetView(entry: entry)
        }
        .configurationDisplayName("Timer")
        .description("The running timer and today's total, with a Start / Stop button.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
