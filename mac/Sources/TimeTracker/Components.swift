import AppKit
import SwiftUI
import TimeTrackerCore

extension Color {
    init(hex: String?) {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { self = .gray; return }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { self = .gray; return }
        self = Color(red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255, blue: Double(v & 255) / 255)
    }
}

struct ProjectDot: View {
    let project: TTProject?
    var body: some View {
        Circle().fill(project.map { Color(hex: $0.color) } ?? Color.secondary.opacity(0.4)).frame(width: 8, height: 8)
    }
}

/// Search + client-grouped project list with colour dots.
struct ProjectPicker: View {
    @ObservedObject var store: TrackerStore
    let selected: Int?
    var workspaceId: Int? = nil
    let onSelect: (Int?) -> Void
    @State private var query = ""

    private var groups: [(client: String, projects: [TTProject])] {
        let filtered = store.projects.filter {
            store.canRecord(in: $0, workspaceId: workspaceId ?? store.workspaceId) && (query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) ||
                (store.clientName($0) ?? "").localizedCaseInsensitiveContains(query))
        }
        let dict = Dictionary(grouping: filtered) { store.clientName($0) ?? "" }
        return dict.keys.sorted { a, b in a.isEmpty ? false : (b.isEmpty ? true : a.localizedCaseInsensitiveCompare(b) == .orderedAscending) }
            .map { (client: $0, projects: dict[$0]!.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            TextField("Search projects or clients", text: $query).textFieldStyle(.roundedBorder)
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(groups, id: \.client) { g in
                        if !g.client.isEmpty { Text(g.client).font(TrackerTypography.caption).foregroundStyle(.secondary).padding(.top, 6) }
                        else if groups.count > 1 { Text("No client").font(TrackerTypography.caption).foregroundStyle(.secondary).padding(.top, 6) }
                        ForEach(g.projects) { p in row(p, p.name, selected == p.id) }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.frame(height: 240)
        }.padding(10).frame(width: 260)
    }

    private func row(_ p: TTProject?, _ title: String, _ isSelected: Bool) -> some View {
        Button { onSelect(p?.id) } label: {
            HStack(spacing: 6) {
                ProjectDot(project: p)
                Text(title).lineLimit(1)
                Spacer()
                if isSelected { Image(systemName: "checkmark").font(.caption) }
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).padding(.vertical, 3).padding(.horizontal, 4)
    }
}

struct TagPicker: View {
    @ObservedObject var store: TrackerStore
    @Binding var selected: [Int]
    var workspaceId: Int? = nil
    @State private var newName = ""
    @State private var creating = false
    @State private var creationError: String?

    var body: some View {
        let workspace = workspaceId ?? store.workspaceId
        let tags = store.tags.filter { $0.workspaceId == nil || $0.workspaceId == workspace }
        VStack(alignment: .leading, spacing: 8) {
            if tags.isEmpty { Text("No tags in this workspace").foregroundStyle(.secondary) }
            if !tags.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(tags) { tag in
                            Toggle(tag.name, isOn: Binding(get: { selected.contains(tag.id) }, set: { on in
                                if on { selected.append(tag.id) } else { selected.removeAll { $0 == tag.id } }
                            })).toggleStyle(.checkbox)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 180)
                Divider()
            }
            HStack {
                TextField("New tag name", text: $newName).onSubmit(createTag)
                    .disabled(creating)
                Button(creating ? "Creating…" : "Create", action: createTag)
                    .disabled(creating || newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let creationError { Text(creationError).font(TrackerTypography.caption).foregroundStyle(.red) }
        }.padding(10).frame(width: 240, alignment: .leading)
            .task { await store.refreshTags() }
    }

    private func createTag() {
        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !creating, !name.isEmpty else { return }
        creating = true
        creationError = nil
        Task {
            defer { creating = false }
            do {
                let tag = try await store.createTag(name: name, workspaceId: workspaceId)
                if !selected.contains(tag.id) { selected.append(tag.id) }
                newName = ""
            } catch {
                creationError = error.localizedDescription
            }
        }
    }
}

struct ProjectLabel: View {
    @ObservedObject var store: TrackerStore
    let projectId: Int?
    var body: some View {
        let p = store.project(projectId)
        HStack(spacing: 5) {
            ProjectDot(project: p)
            Text(p?.name ?? "No project").lineLimit(1)
        }
    }
}

func timeText(_ d: Date) -> String {
    let f = DateFormatter(); f.timeStyle = .short; f.dateStyle = .none; return f.string(from: d)
}
