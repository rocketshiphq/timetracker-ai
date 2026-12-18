import SwiftUI
import TimeTrackerCore

/// Add a manual / back-dated entry (`entry == nil`) or edit an existing one.
struct EntryEditorView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var editor: EntryEditorModel
    @State private var showProjects = false
    @State private var showTags = false
    @State private var confirmDelete = false
    @State private var attemptedSave = false

    private var needsProject: Bool {
        (editor.draft.projectId ?? 0) <= 0 && (editor.original == nil || (editor.original?.projectId ?? 0) > 0)
    }

    init(entry: TTTimeEntry?) {
        _editor = State(initialValue: EntryEditorModel(workspaceId: entry?.workspaceId ?? 0, original: entry))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Description", text: $editor.draft.description, axis: .vertical)
                        .accessibilityIdentifier("editorDescription")
                    Button { showProjects = true } label: {
                        HStack { Text("Project").foregroundStyle(.primary); Spacer(); ProjectLabel(project: model.project(editor.draft.projectId)) }
                    }
                    Button { showTags = true } label: {
                        HStack {
                            Text("Tags").foregroundStyle(.primary); Spacer()
                            Text(editor.draft.tagIds.isEmpty ? "None" : model.tagNames(editor.draft.tagIds).joined(separator: ", ")).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Toggle("Billable", isOn: $editor.draft.billable)
                }
                Section("Time") {
                    DatePicker("Start", selection: $editor.draft.start)
                    if editor.draft.hasStop {
                        DatePicker("End", selection: $editor.draft.stop)
                            .disabled(editor.parsedDuration != nil)
                        HStack {
                            Text("Duration")
                            Spacer()
                            TextField(DurationFormat.hms(Int((editor.effectiveStop ?? editor.draft.stop).timeIntervalSince(editor.draft.start))),
                                      text: $editor.durationText)
                                .multilineTextAlignment(.trailing)
                                .keyboardType(.numbersAndPunctuation)
                                .accessibilityIdentifier("durationField")
                        }
                    } else {
                        Text("This timer is still running.").foregroundStyle(.secondary)
                        Button("Stop at now") { editor.draft.hasStop = true; editor.draft.stop = Date() }
                    }
                }
                if let err = editor.validate() {
                    Section { Label(err.localizedDescription, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                }
                if attemptedSave && needsProject {
                    Section { Text(TimerActions.projectRequiredMessage).foregroundStyle(.red) }
                }
                if editor.isEditing {
                    Section {
                        Button("Delete entry", role: .destructive) { confirmDelete = true }
                    }
                }
            }
            .navigationTitle(editor.isEditing ? "Edit Entry" : "New Entry")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Save") { save() }.disabled(editor.validate() != nil).accessibilityIdentifier("saveEntry") }
            }
            .sheet(isPresented: $showProjects) { ProjectPicker(projectId: $editor.draft.projectId, workspaceId: editor.original?.workspaceId) }
            .sheet(isPresented: $showTags) { TagPicker(tagIds: $editor.draft.tagIds, workspaceId: editor.original?.workspaceId) }
            .confirmationDialog("Delete this entry?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    if let original = editor.original, model.deleteEntry(original) { dismiss() }
                }
            }
            .onAppear { editor.workspaceId = editor.original?.workspaceId ?? model.workspaceId ?? 0 }
        }
    }

    private func save() {
        attemptedSave = true
        guard !needsProject else { return }
        if let o = editor.original {
            if let p = editor.patch(), !model.updateEntry(o, patch: p) { return }
        } else {
            guard model.createEntry(editor.newEntry()) else { return }
        }
        dismiss()
    }
}
