import SwiftUI
import TimeTrackerCore

struct ProjectDot: View {
    var color: String?
    var size: CGFloat = 10
    var body: some View {
        Circle().fill(Color(hex: color, fallback: .secondary)).frame(width: size, height: size)
    }
}

/// Project name with its colour dot; "No project" in secondary style.
struct ProjectLabel: View {
    var project: TTProject?
    var clientName: String?
    var body: some View {
        HStack(spacing: 6) {
            if let p = project {
                ProjectDot(color: p.color)
                Text(p.name).foregroundStyle(Color(hex: p.color, fallback: .primary))
                if let c = clientName, !c.isEmpty, c != p.name { Text("· \(c)").foregroundStyle(.secondary) }
            } else {
                Image(systemName: "folder").foregroundStyle(.secondary)
                Text("No project").foregroundStyle(.secondary)
            }
        }
        .font(.subheadline)
        .lineLimit(1)
    }
}

struct EntryRow: View {
    @EnvironmentObject var model: AppModel
    var entry: TTTimeEntry
    var now: Date

    var body: some View {
        let p = model.project(entry.projectId)
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(entry.description.isEmpty ? "(no description)" : entry.description)
                    .foregroundStyle(entry.description.isEmpty ? .secondary : .primary)
                    .lineLimit(2)
                ProjectLabel(project: p, clientName: p.flatMap { ProjectGrouping.clientName($0, Dictionary(uniqueKeysWithValues: model.clients.map { ($0.id, $0.name) })) })
                HStack(spacing: 8) {
                    ForEach(model.tagNames(entry.tagIds), id: \.self) { t in
                        Label(t, systemImage: "tag").labelStyle(.titleAndIcon).font(.caption).foregroundStyle(.secondary)
                    }
                    if entry.billable { Image(systemName: "dollarsign.circle.fill").font(.caption).foregroundStyle(.green).accessibilityLabel("Billable") }
                    if entry.isLocalOnly { Image(systemName: "icloud.slash").font(.caption).foregroundStyle(.orange).accessibilityLabel("Not synced yet") }
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 4) {
                if entry.isRunning {
                    Text(timerInterval: entry.start...Date.distantFuture, countsDown: false).monospacedDigit().foregroundStyle(Color.brand).font(.body.weight(.semibold))
                } else {
                    Text(DurationFormat.hms(entry.elapsed(now: now))).monospacedDigit().font(.body.weight(.medium))
                }
                Text(timeRange).font(.caption).foregroundStyle(.secondary)
            }
        }
        .contentShape(Rectangle())
    }

    private var timeRange: String {
        let f = DateFormatter(); f.timeStyle = .short; f.dateStyle = .none
        return f.string(from: entry.start) + (entry.stop.map { " – " + f.string(from: $0) } ?? " – now")
    }
}

struct SyncBanner: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        Group {
            if model.needsReconnect {
                banner("Your token was rejected. Reconnect in Settings.", system: "key.slash", color: .red)
            } else if case .failed(let m) = model.syncState {
                HStack {
                    banner("Sync stopped: \(m)", system: "exclamationmark.triangle.fill", color: .red)
                    if model.pendingCount > 0 {
                        Button("Discard") { model.discardBlockedChange() }.buttonStyle(.bordered).controlSize(.small)
                    }
                    Button("Retry") { Task { await model.refresh() } }.buttonStyle(.bordered).controlSize(.small)
                }
            } else if model.syncState == .offline {
                banner(model.pendingCount > 0 ? "Offline. \(model.pendingCount) change\(model.pendingCount == 1 ? "" : "s") will sync later."
                                              : "Offline. Showing saved data.", system: "icloud.slash", color: .orange)
            } else if model.pendingCount > 0 {
                banner("Syncing \(model.pendingCount) change\(model.pendingCount == 1 ? "" : "s")…", system: "arrow.triangle.2.circlepath", color: .blue)
            }
            if model.hasHeldOfflineChanges {
                banner(OfflineQueue.recoveryMessage, system: "tray.and.arrow.down", color: .orange)
            }
        }
        .padding(.horizontal)
    }

    private func banner(_ text: String, system: String, color: Color) -> some View {
        Label(text, systemImage: system)
            .font(.footnote)
            .foregroundStyle(color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
    }
}
