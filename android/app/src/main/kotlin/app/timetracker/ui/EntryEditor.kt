@file:OptIn(ExperimentalMaterial3Api::class)

package app.timetracker.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import app.timetracker.data.DurationFormat
import app.timetracker.data.EntryPatch
import app.timetracker.data.RepoState
import app.timetracker.data.TimeEntry
import java.time.Instant
import java.time.temporal.ChronoUnit

/** Edit an existing entry, or (when [entry] is null) add a back-dated manual entry. */
@Composable
fun EntryEditorSheet(vm: MainViewModel, state: RepoState, entry: TimeEntry?, onDismiss: () -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val isNew = entry == null
    val now = remember { Instant.now().truncatedTo(ChronoUnit.MINUTES) }
    var desc by remember { mutableStateOf(entry?.description ?: "") }
    var projectId by remember { mutableStateOf(entry?.projectId) }
    var tagIds by remember { mutableStateOf(entry?.tagIds ?: emptyList()) }
    var billable by remember { mutableStateOf(entry?.billable ?: false) }
    var start by remember { mutableStateOf(entry?.start ?: now.minus(1, ChronoUnit.HOURS)) }
    var stop by remember { mutableStateOf(entry?.stop ?: now) }
    var showProjects by remember { mutableStateOf(false) }
    var showTags by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    val running = entry?.isRunning == true
    val endBeforeStart = !running && stop <= start
    val project = state.project(projectId)
    val isFavorite = entry != null && state.favorites.any {
        it.description == entry.description && it.projectId == entry.projectId
    }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(if (isNew) "Manual entry" else "Edit entry", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(desc, { desc = it }, label = { Text("Description") }, modifier = Modifier.fillMaxWidth().testTag("edit_description"))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                AssistChip(
                    onClick = { showProjects = true },
                    label = { Text(project?.name ?: "No project") },
                    leadingIcon = { ColorDot(if (project != null) parseColor(project.color) else MaterialTheme.colorScheme.outline) },
                )
                AssistChip(onClick = { showTags = true }, label = { Text(if (tagIds.isEmpty()) "Tags" else state.tags.filter { it.id in tagIds }.joinToString { it.name }.ifBlank { "${tagIds.size} tags" }, maxLines = 1) })
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Billable", Modifier.weight(1f))
                Switch(billable, { billable = it })
            }
            DateTimeField("Start", start, { start = it }, Modifier.fillMaxWidth())
            if (!running) DateTimeField("End", stop, { stop = it }, Modifier.fillMaxWidth())
            if (!running) {
                Text(
                    if (endBeforeStart) "End must be after start" else "Duration " + DurationFormat.hms(stop.epochSecond - start.epochSecond),
                    color = if (endBeforeStart) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            Button(
                enabled = !endBeforeStart,
                modifier = Modifier.fillMaxWidth().testTag("save_entry"),
                onClick = {
                    if (entry == null) {
                        if (!vm.addManual(desc.trim(), projectId, tagIds, billable, start, stop)) {
                            if (projectId == null) showProjects = true
                            return@Button
                        }
                    } else {
                        val patch = EntryPatch(
                            description = desc.trim().takeIf { it != entry.description },
                            projectId = projectId.takeIf { it != entry.projectId && it != null },
                            tagIds = tagIds.takeIf { it != entry.tagIds },
                            billable = billable.takeIf { it != entry.billable },
                            start = start.takeIf { it.epochSecond != entry.start.epochSecond },
                            stop = if (running) null else stop.takeIf { it.epochSecond != entry.stop?.epochSecond },
                        )
                        if (!vm.update(entry.id, patch)) return@Button
                    }
                    onDismiss()
                },
            ) { Text(if (isNew) "Add entry" else "Save") }
            if (entry != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    OutlinedButton({ vm.addFavorite(entry) }, enabled = !isFavorite && !entry.isLocalOnly, modifier = Modifier.weight(1f)) {
                        Text(if (isFavorite) "Favourite ✓" else "Save as favourite")
                    }
                    TextButton({ confirmDelete = true }, modifier = Modifier.testTag("delete_entry")) {
                        Text("Delete", color = MaterialTheme.colorScheme.error)
                    }
                }
            }
        }
    }
    if (showProjects) ProjectPickerDialog(state, projectId, { projectId = it; showProjects = false }, { showProjects = false })
    if (showTags) TagPickerDialog(state.tags, tagIds, { tagIds = it; showTags = false }, { showTags = false })
    if (confirmDelete && entry != null) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete entry?") },
            text = { Text("This removes the entry from your time log.") },
            confirmButton = { TextButton({ vm.delete(entry.id); confirmDelete = false; onDismiss() }) { Text("Delete") } },
            dismissButton = { TextButton({ confirmDelete = false }) { Text("Cancel") } },
        )
    }
}
