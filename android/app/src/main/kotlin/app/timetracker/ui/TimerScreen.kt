@file:OptIn(ExperimentalMaterial3Api::class)

package app.timetracker.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AttachMoney
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.timetracker.data.DayGroup
import app.timetracker.data.DurationFormat
import app.timetracker.data.RepoState
import app.timetracker.data.TimeEntry
import app.timetracker.data.Totals
import java.time.ZoneId

@Composable
fun TimerScreen(vm: MainViewModel, state: RepoState, onEdit: (TimeEntry) -> Unit, onManual: () -> Unit) {
    val now by rememberNow()
    val zone = ZoneId.systemDefault()
    val groups = remember(state.entries, now.epochSecond / 30) { Totals.groupByDay(state.entries, zone, now) }
    var pendingContinue by remember { mutableStateOf<TimeEntry?>(null) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        floatingActionButton = {
            ExtendedFloatingActionButton(
                onClick = onManual, icon = { Icon(Icons.Default.Add, null) }, text = { Text("Manual entry") },
                modifier = Modifier.testTag("manual_fab"),
            )
        },
    ) { pad ->
        PullToRefreshBox(isRefreshing = state.syncing, onRefresh = vm::refresh, modifier = Modifier.fillMaxSize().padding(pad)) {
            LazyColumn(contentPadding = PaddingValues(16.dp, 8.dp, 16.dp, 96.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                item { SyncBanner(vm, state) }
                item { TimerCard(vm, state, now, onEdit) }
                groups.forEach { g ->
                    item(key = "h-${g.date}") { DayHeader(g, now) }
                    items(g.entries, key = { it.id }) { e ->
                        EntryRow(e, state, now, onClick = { onEdit(e) }, onContinue = {
                            if (e.projectId != null) vm.continueEntry(e) else pendingContinue = e
                        })
                        HorizontalDivider(color = MaterialTheme.colorScheme.surfaceContainerHigh)
                    }
                }
                if (groups.isEmpty()) item {
                    Text(
                        "No entries yet. Start a timer above or add a manual entry.",
                        color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(24.dp),
                    )
                }
            }
        }
    }
    pendingContinue?.let { entry ->
        ProjectPickerDialog(state, null, { projectId ->
            if (vm.start(entry.description, projectId, entry.tagIds, entry.billable)) pendingContinue = null
        }, { pendingContinue = null })
    }
}

@Composable
fun SyncBanner(vm: MainViewModel, state: RepoState) {
    val text = when {
        state.authFailed -> "Token rejected. Reconnect in Settings."
        state.pending > 0 && state.offline -> "Offline: ${state.pending} change${if (state.pending == 1) "" else "s"} waiting to sync"
        state.pending > 0 && state.lastError != null -> "Sync problem: ${state.lastError}"
        state.pending > 0 -> "Syncing ${state.pending} change${if (state.pending == 1) "" else "s"}…"
        state.offline -> "Offline: showing saved data"
        else -> null
    } ?: return
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.5f)),
        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp).testTag("sync_banner"),
    ) {
        Row(Modifier.padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            if (state.pending > 0) TextButton(vm::retryQueue) { Text("Retry") }
        }
    }
}

@Composable
private fun DayHeader(g: DayGroup, now: java.time.Instant) {
    Row(Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(dayLabel(g.date), Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
        Text(DurationFormat.hms(g.totalSeconds), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
    }
}

@Composable
fun TimerCard(vm: MainViewModel, state: RepoState, now: java.time.Instant, onEdit: (TimeEntry) -> Unit) {
    val running = state.running
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        if (running != null) RunningTimer(vm, state, running, now, onEdit) else IdleTimer(vm, state)
    }
}

@Composable
private fun RunningTimer(vm: MainViewModel, state: RepoState, e: TimeEntry, now: java.time.Instant, onEdit: (TimeEntry) -> Unit) {
    val project = state.project(e.projectId)
    Column(Modifier.padding(16.dp).clickable { onEdit(e) }) {
        Text(
            DurationFormat.hms(e.elapsedSeconds(now)), fontSize = 44.sp, fontWeight = FontWeight.Light,
            color = MaterialTheme.colorScheme.primary, modifier = Modifier.testTag("elapsed"),
        )
        Text(e.description.ifBlank { "(no description)" }, style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("running_description"))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (project != null) {
                ColorDot(parseColor(project.color))
                Text(listOfNotNull(project.name, state.clientName(project)).joinToString(" · "), style = MaterialTheme.typography.bodyMedium)
            } else Text("No project", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (e.billable) Icon(Icons.Default.AttachMoney, "Billable", tint = MaterialTheme.colorScheme.tertiary)
        }
        Text("Started ${formatTime(e.start)}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Button(
            onClick = vm::stop,
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp).testTag("stop_button"),
        ) { Icon(Icons.Default.Stop, null); Text("  Stop") }
    }
}

@Composable
private fun IdleTimer(vm: MainViewModel, state: RepoState) {
    var desc by remember { mutableStateOf("") }
    var projectId by remember { mutableStateOf<Long?>(null) }
    var tagIds by remember { mutableStateOf(emptyList<Long>()) }
    var billable by remember { mutableStateOf(false) }
    var showProjects by remember { mutableStateOf(false) }
    var showTags by remember { mutableStateOf(false) }
    var suppress by remember { mutableStateOf(false) }
    val suggestions = if (suppress) emptyList() else vm.suggestions(desc)
    val project = state.project(projectId)

    fun go() {
        if (!vm.start(desc.trim(), projectId, tagIds, billable)) {
            if (projectId == null) showProjects = true
            return
        }
        desc = ""; projectId = null; tagIds = emptyList(); billable = false; suppress = false
    }

    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = desc, onValueChange = { desc = it; suppress = false },
            label = { Text("What are you working on?") }, singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { go() }),
            modifier = Modifier.fillMaxWidth().testTag("description_field"),
        )
        if (suggestions.isNotEmpty()) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh)) {
                suggestions.forEach { s ->
                    val p = state.project(s.projectId)
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            desc = s.description; projectId = s.projectId; tagIds = s.tagIds; billable = s.billable; suppress = true
                        }.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(s.description, Modifier.weight(1f), maxLines = 1)
                        if (p != null) { ColorDot(parseColor(p.color)); Text(p.name, style = MaterialTheme.typography.bodySmall) }
                    }
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AssistChip(
                onClick = { showProjects = true },
                label = { Text(project?.name ?: "Project", maxLines = 1) },
                leadingIcon = { ColorDot(if (project != null) parseColor(project.color) else MaterialTheme.colorScheme.outline) },
                modifier = Modifier.weight(1f).testTag("project_chip"),
            )
            AssistChip(
                onClick = { showTags = true },
                label = { Text(if (tagIds.isEmpty()) "Tags" else "${tagIds.size} tag${if (tagIds.size == 1) "" else "s"}") },
            )
            IconButton(
                onClick = { billable = !billable },
                colors = IconButtonDefaults.iconButtonColors(contentColor = if (billable) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.outline),
            ) { Icon(Icons.Default.AttachMoney, if (billable) "Billable" else "Not billable") }
            FilledTonalIconButton(onClick = ::go, modifier = Modifier.testTag("start_button"), enabled = state.workspaceId != null) {
                Icon(Icons.Default.PlayArrow, "Start")
            }
        }
    }
    if (showProjects) ProjectPickerDialog(state, projectId, { projectId = it; billable = billable || (state.project(it)?.billable == true); showProjects = false }, { showProjects = false })
    if (showTags) TagPickerDialog(state.tags, tagIds, { tagIds = it; showTags = false }, { showTags = false })
}

@Composable
fun EntryRow(e: TimeEntry, state: RepoState, now: java.time.Instant, onClick: () -> Unit, onContinue: (() -> Unit)?) {
    val project = state.project(e.projectId)
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 8.dp).testTag("entry_row"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                e.description.ifBlank { "(no description)" }, maxLines = 2, style = MaterialTheme.typography.bodyLarge,
                color = if (e.description.isBlank()) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (project != null) {
                    ColorDot(parseColor(project.color), 8)
                    Text(listOfNotNull(project.name, state.clientName(project)).joinToString(" · "), style = MaterialTheme.typography.bodySmall, maxLines = 1)
                }
                if (e.billable) Icon(Icons.Default.AttachMoney, null, Modifier.padding(0.dp), tint = MaterialTheme.colorScheme.tertiary)
                if (e.isLocalOnly) Text("• not synced", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.secondary)
            }
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(DurationFormat.hms(e.elapsedSeconds(now)), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
            Text(
                formatTime(e.start) + " – " + (e.stop?.let { formatTime(it) } ?: "now"),
                style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (onContinue != null && !e.isRunning) {
            IconButton(onContinue, modifier = Modifier.testTag("continue_button")) {
                Icon(Icons.Default.PlayArrow, "Continue", tint = MaterialTheme.colorScheme.primary)
            }
        }
    }
}
