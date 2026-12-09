import SwiftUI
import TimeTrackerCore

struct EntriesView: View {
    @EnvironmentObject var model: AppModel
    @State private var editing: TTTimeEntry?
    @State private var showNew = false
    @State private var pendingDelete: TTTimeEntry?

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                List {
                    if !model.entries.isEmpty || model.syncState != .syncing {
                        SyncBanner().listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                    }
                    ForEach(EntryGrouping.sections(model.entries, now: ctx.date)) { section in
                        Section {
                            ForEach(section.entries) { e in
                                EntryRow(entry: e, now: ctx.date)
                                    .onTapGesture { editing = e }
                                    .swipeActions(edge: .leading) {
                                        if !e.isRunning {
                                            Button { model.continueEntry(e) } label: { Label("Continue", systemImage: "play.fill") }.tint(Color.brand)
                                        }
                                    }
                                    .swipeActions(edge: .trailing) {
                                        Button(role: .destructive) { pendingDelete = e } label: { Label("Delete", systemImage: "trash") }
                                        Button { Task { await model.toggleFavorite(for: e) } } label: {
                                            Label("Favourite", systemImage: model.favorite(matching: e) == nil ? "star" : "star.slash")
                                        }.tint(.yellow)
                                    }
                            }
                        } header: {
                            HStack {
                                Text(EntryGrouping.dayTitle(section.day, now: ctx.date))
                                Spacer()
                                Text(DurationFormat.hms(section.total)).monospacedDigit()
                            }
                            .font(.subheadline.weight(.semibold))
                            .accessibilityIdentifier("daySection")
                        }
                    }
                }
                .overlay {
                    if model.entries.isEmpty && model.syncState != .syncing {
                        ContentUnavailableView("No entries yet", systemImage: "clock", description: Text("Start a timer or add an entry manually."))
                    }
                }
            }
            .navigationTitle("Entries")
            .refreshable { await model.refresh() }
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button { showNew = true } label: { Image(systemName: "plus") }.accessibilityLabel("Add entry")
                }
            }
            .sheet(isPresented: $showNew) { EntryEditorView(entry: nil) }
            .sheet(item: $editing) { e in EntryEditorView(entry: e) }
            .confirmationDialog("Delete this entry?", isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }),
                                titleVisibility: .visible) {
                Button("Delete", role: .destructive) { if let e = pendingDelete { model.deleteEntry(e) }; pendingDelete = nil }
            }
        }
    }
}
