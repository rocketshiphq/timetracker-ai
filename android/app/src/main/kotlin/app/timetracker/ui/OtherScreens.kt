@file:OptIn(ExperimentalMaterial3Api::class)

package app.timetracker.ui

import app.timetracker.data.Favorite

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import app.timetracker.BuildConfig
import app.timetracker.data.DurationFormat
import app.timetracker.data.RepoState
import app.timetracker.data.TimeEntry
import app.timetracker.data.TrackReminderSchedule
import app.timetracker.data.Totals
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@Composable
fun WeekScreen(vm: MainViewModel, state: RepoState, onEdit: (TimeEntry) -> Unit) {
    val now by rememberNow()
    val zone = ZoneId.systemDefault()
    val firstDay = Totals.firstDayOfWeek(state.user?.beginningOfWeek)
    var weekStart by remember(firstDay) { mutableStateOf(Totals.startOfWeek(LocalDate.now(), firstDay)) }
    var selected by remember { mutableStateOf<LocalDate?>(null) }
    val days = (0..6).map { weekStart.plusDays(it.toLong()) }
    val totals = days.map { Totals.daySeconds(state.entries, it, zone, now) }
    val max = maxOf(totals.maxOrNull() ?: 0L, 3600L)
    val fmt = DateTimeFormatter.ofPattern("d MMM", Locale.getDefault())

    LaunchedEffect(weekStart) {
        // Older weeks than the cached window are loaded on demand.
        val floor = Instant.now().minusSeconds(vm.repo.historyDays * 86400)
        val from = Totals.startOfDay(weekStart, zone)
        if (from < floor) vm.repo.loadRange(from, Totals.startOfDay(weekStart.plusDays(7), zone))
    }

    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton({ weekStart = weekStart.minusWeeks(1); selected = null }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Previous week") }
            Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                Text("${weekStart.format(fmt)} – ${weekStart.plusDays(6).format(fmt)}", style = MaterialTheme.typography.titleMedium)
                Text("Total ${DurationFormat.hms(totals.sum())}", color = MaterialTheme.colorScheme.primary, modifier = Modifier.testTag("week_total"))
            }
            IconButton({ weekStart = weekStart.plusWeeks(1); selected = null }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "Next week") }
        }
        Row(Modifier.fillMaxWidth().height(160.dp).padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            days.forEachIndexed { i, d ->
                val isSel = d == selected
                Column(
                    Modifier.weight(1f).fillMaxHeight().clickable { selected = if (isSel) null else d },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(DurationFormat.hm(totals[i]), style = MaterialTheme.typography.labelSmall)
                    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.BottomCenter) {
                        Box(
                            Modifier.fillMaxWidth().fillMaxHeight((totals[i].toFloat() / max).coerceIn(0.02f, 1f))
                                .background(
                                    if (isSel || d == LocalDate.now()) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.primary.copy(alpha = 0.45f),
                                    RoundedCornerShape(6.dp),
                                ),
                        )
                    }
                    Text(d.dayOfWeek.getDisplayName(java.time.format.TextStyle.SHORT, Locale.getDefault()), style = MaterialTheme.typography.labelMedium)
                }
            }
        }
        val groups = Totals.groupByDay(state.entries, zone, now)
            .filter { g -> g.date in days && (selected == null || g.date == selected) }
        LazyColumn(Modifier.fillMaxSize()) {
            groups.forEach { g ->
                item(key = "h-${g.date}") {
                    Row(Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp)) {
                        Text(dayLabel(g.date), Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                        Text(DurationFormat.hms(g.totalSeconds), color = MaterialTheme.colorScheme.primary)
                    }
                }
                items(g.entries, key = { it.id }) { e ->
                    EntryRow(e, state, now, onClick = { onEdit(e) }, onContinue = null)
                    HorizontalDivider(color = MaterialTheme.colorScheme.surfaceContainerHigh)
                }
            }
            if (groups.isEmpty()) item { Text("Nothing tracked.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
fun FavoritesScreen(vm: MainViewModel, state: RepoState) {
    var pendingFavorite by remember { mutableStateOf<Favorite?>(null) }
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("Favourites", style = MaterialTheme.typography.headlineSmall)
        Text("Tap play to start a timer. Save an entry as a favourite from its edit sheet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        LazyColumn(contentPadding = PaddingValues(vertical = 12.dp)) {
            items(state.favorites, key = { it.favoriteId }) { f ->
                val p = state.project(f.projectId)
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("favorite_row"), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(f.description?.ifBlank { null } ?: "(no description)", style = MaterialTheme.typography.bodyLarge)
                        if (p != null) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            ColorDot(parseColor(p.color), 8); Text(p.name, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    IconButton({ vm.removeFavorite(f.favoriteId) }) { Icon(Icons.Default.Delete, "Remove favourite") }
                    IconButton({ if (f.projectId != null) vm.startFavorite(f) else pendingFavorite = f }) {
                        Icon(Icons.Default.PlayArrow, "Start", tint = MaterialTheme.colorScheme.primary)
                    }
                }
                HorizontalDivider(color = MaterialTheme.colorScheme.surfaceContainerHigh)
            }
            if (state.favorites.isEmpty()) item { Text("No favourites yet.", Modifier.padding(vertical = 24.dp)) }
        }
    }
    pendingFavorite?.let { favorite ->
        ProjectPickerDialog(state, null, { projectId ->
            if (vm.start(favorite.description.orEmpty(), projectId, favorite.tagIds.orEmpty(), favorite.billable ?: false)) {
                pendingFavorite = null
            }
        }, { pendingFavorite = null })
    }
}

@Composable
fun ConnectScreen(vm: MainViewModel) {
    val ui by vm.connectUi.collectAsStateCompat()
    val state by vm.state.collectAsStateCompat()
    var base by remember { mutableStateOf(BuildConfig.DEFAULT_API_BASE) }
    var token by remember { mutableStateOf("") }
    var confirmHold by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
    ) {
        Text("Time Tracker", style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.primary)
        Text(
            "Connect to your ${BuildConfig.ORGANIZATION_NAME} account. In the web app open Profile and choose the Android connect link, " +
                "or paste a personal API token here.",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedTextField(base, { base = it }, label = { Text("Server URL") }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag("base_field"))
        OutlinedTextField(
            token, { token = it }, label = { Text("API token") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth().testTag("token_field"),
        )
        ui.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button({ vm.connect(base, token) }, enabled = token.isNotBlank() && !ui.busy, modifier = Modifier.fillMaxWidth().testTag("connect_button")) {
            Text(if (ui.busy) "Connecting…" else "Connect")
        }
        if (state.pending > 0) {
            TextButton({ confirmHold = true }, enabled = !ui.busy) { Text("Set pending changes aside") }
        }
    }
    if (confirmHold) {
        AlertDialog(
            onDismissRequest = { confirmHold = false },
            title = { Text("Set pending changes aside?") },
            text = { Text("These changes will stay on this device. They will be held for recovery when you connect another account.") },
            confirmButton = { TextButton({ confirmHold = false; vm.holdSignedOutChanges() }) { Text("Set aside") } },
            dismissButton = { TextButton({ confirmHold = false }) { Text("Cancel") } },
        )
    }
}

@Composable
fun ConfirmConnectDialog(p: PendingConnect, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    val host = runCatching { java.net.URI(p.base).host }.getOrNull() ?: p.base
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Connect Time Tracker?") },
        text = { Text("Sign in to $host with the token from the connect link. Only continue if you started this from your Time Tracker profile page.") },
        confirmButton = { TextButton(onConfirm, modifier = Modifier.testTag("confirm_connect")) { Text("Connect") } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun SettingsScreen(
    vm: MainViewModel, state: RepoState,
    notificationsGranted: Boolean, onRequestNotifications: () -> Unit,
    leaveOn: Boolean, onLeave: (Boolean) -> Unit, trackOn: Boolean, onTrack: (Boolean) -> Unit,
) {
    var confirmDisconnect by remember { mutableStateOf(false) }
    val schedule = TrackReminderSchedule.fromPreferences(state.prefs)
    val pending = vm.repo.queue.pending
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Settings", style = MaterialTheme.typography.headlineSmall)
        SettingsCard("Account") {
            Text(state.user?.displayName ?: "Connected", fontWeight = FontWeight.SemiBold)
            state.user?.email?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
            Text(
                when {
                    state.authFailed -> "Token rejected. Disconnect and connect again."
                    state.syncing -> "Syncing…"
                    state.offline -> "Offline"
                    state.live -> "Live updates on"
                    else -> "Synced"
                },
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.testTag("sync_status"),
            )
            state.lastSyncAt?.let { Text("Last sync ${formatDateTime(it)}", style = MaterialTheme.typography.bodySmall) }
            OutlinedButton({ vm.refresh() }) { Text("Sync now") }
        }
        SettingsCard("Reminders") {
            if (!notificationsGranted) {
                Text("Notifications are off. Allow them to see the running timer and reminders.")
                Button(onRequestNotifications) { Text("Allow notifications") }
            }
            SwitchRow("Time-logging deadline (leave policy)", leaveOn, onLeave)
            SwitchRow("Don't forget to track", trackOn, onTrack)
            Text(
                if (schedule.enabled) "Window from your web settings: every ${schedule.intervalMinutes} min, " +
                    "%02d:%02d–%02d:%02d".format(schedule.fromMinutes / 60, schedule.fromMinutes % 60, schedule.toMinutes / 60, schedule.toMinutes % 60)
                else "The tracking window is switched off in your web app preferences.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        SettingsCard("Offline queue") {
            if (state.recoveryRequired) {
                Text("Previous offline changes are saved on this device and held for recovery.")
            }
            if (pending.isEmpty()) Text("Nothing waiting to sync.", modifier = Modifier.testTag("queue_empty"))
            else {
                pending.take(5).forEach { Text("• ${it.op.summary}" + (it.lastError?.let { e -> " ($e)" } ?: ""), style = MaterialTheme.typography.bodySmall) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(vm::retryQueue) { Text("Retry") }
                    if (state.lastError != null && !state.offline) OutlinedButton(vm::discardBlocking) { Text("Discard first") }
                }
            }
        }
        SettingsCard("About") {
            Text("Time Tracker ${BuildConfig.VERSION_NAME}")
            Text(BuildConfig.ORGANIZATION_NAME, style = MaterialTheme.typography.bodySmall)
        }
        OutlinedButton({ confirmDisconnect = true }, modifier = Modifier.fillMaxWidth().testTag("disconnect")) { Text("Disconnect") }
    }
    if (confirmDisconnect) {
        AlertDialog(
            onDismissRequest = { confirmDisconnect = false },
            title = { Text("Disconnect?") },
            text = { Text(if (pending.isEmpty()) "The token is removed from this phone." else "${pending.size} unsynced change(s) will be lost.") },
            confirmButton = { TextButton({ confirmDisconnect = false; vm.disconnect() }) { Text("Disconnect") } },
            dismissButton = { TextButton({ confirmDisconnect = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun SettingsCard(title: String, content: @Composable () -> Unit) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
            content()
        }
    }
}

@Composable
private fun SwitchRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        Switch(checked, onChange)
    }
}
