import SwiftUI
import TimeTrackerCore

/// Project picker: search, grouped by client, with colour dots.
struct ProjectPicker: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Binding var projectId: Int?
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                Button {
                    projectId = nil; dismiss()
                } label: {
                    HStack { ProjectLabel(project: nil); Spacer(); if projectId == nil { Image(systemName: "checkmark") } }
                }
                ForEach(ProjectGrouping.groups(projects: model.projects, clients: model.clients, query: query)) { group in
                    Section(group.clientName ?? "No client") {
                        ForEach(group.projects) { p in
                            Button {
                                projectId = p.id; dismiss()
                            } label: {
                                HStack {
                                    ProjectDot(color: p.color)
                                    Text(p.name).foregroundStyle(.primary)
                                    Spacer()
                                    if projectId == p.id { Image(systemName: "checkmark").foregroundStyle(Color.brand) }
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search projects or clients")
            .navigationTitle("Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

struct TagPicker: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Binding var tagIds: [Int]

    var body: some View {
        NavigationStack {
            List(model.tags) { t in
                Button {
                    if let i = tagIds.firstIndex(of: t.id) { tagIds.remove(at: i) } else { tagIds.append(t.id) }
                } label: {
                    HStack {
                        Label(t.name, systemImage: "tag").foregroundStyle(.primary)
                        Spacer()
                        if tagIds.contains(t.id) { Image(systemName: "checkmark").foregroundStyle(Color.brand) }
                    }
                }
            }
            .overlay { if model.tags.isEmpty { ContentUnavailableView("No tags yet", systemImage: "tag", description: Text("Create tags in the web app.")) } }
            .navigationTitle("Tags")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium])
    }
}
