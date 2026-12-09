import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

struct TimerLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TimerActivityAttributes.self) { context in
            LockScreenTimer(state: context.state)
                .activityBackgroundTint(Color(.systemBackground).opacity(0.9))
                .activitySystemActionForegroundColor(Color.brand)
        } dynamicIsland: { context in
            let s = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Circle().fill(Color(hex: s.projectColor, fallback: Color.brand)).frame(width: 10, height: 10)
                        Text(s.projectName ?? "No project").font(.caption).lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(timerInterval: s.start...Date.distantFuture, countsDown: false)
                        .font(.title3.weight(.semibold)).monospacedDigit().frame(width: 90, alignment: .trailing)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(s.description.isEmpty ? "Timer running" : s.description).font(.subheadline).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Button(intent: StopTimerIntent()) { Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).tint(.red)
                }
            } compactLeading: {
                Image(systemName: "stopwatch.fill").foregroundStyle(Color(hex: s.projectColor, fallback: Color.brand))
            } compactTrailing: {
                Text(timerInterval: s.start...Date.distantFuture, countsDown: false)
                    .monospacedDigit().frame(width: 52).font(.caption.weight(.semibold))
            } minimal: {
                Image(systemName: "stopwatch.fill").foregroundStyle(Color(hex: s.projectColor, fallback: Color.brand))
            }
            .keylineTint(Color(hex: s.projectColor, fallback: Color.brand))
        }
    }
}

struct LockScreenTimer: View {
    var state: TimerActivityAttributes.ContentState
    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Circle().fill(Color(hex: state.projectColor, fallback: Color.brand)).frame(width: 9, height: 9)
                    Text(state.projectName ?? "No project").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Text(state.description.isEmpty ? "Timer running" : state.description).font(.headline).lineLimit(1)
                Text(timerInterval: state.start...Date.distantFuture, countsDown: false)
                    .font(.system(size: 30, weight: .semibold, design: .rounded)).monospacedDigit()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Button(intent: StopTimerIntent()) { Image(systemName: "stop.fill").font(.title3).frame(width: 44, height: 44) }
                .buttonStyle(.borderedProminent).tint(.red).clipShape(Circle())
        }
        .padding()
    }
}
