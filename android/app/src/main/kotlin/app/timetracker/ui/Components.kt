@file:OptIn(ExperimentalMaterial3Api::class)

package app.timetracker.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.timetracker.data.Project
import app.timetracker.data.RepoState
import app.timetracker.data.Tag
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Ticks once a second; used by the running timer display. */
@Composable
fun rememberNow(): State<Instant> = produceState(Instant.now()) {
    while (true) { value = Instant.now(); delay(1000) }
}

fun parseColor(hex: String?, fallback: Color = Color(0xFF8A94A8)): Color = try {
    if (hex.isNullOrBlank()) fallback else Color(android.graphics.Color.parseColor(if (hex.startsWith("#")) hex else "#$hex"))
} catch (_: Exception) { fallback }

@Composable
fun ColorDot(color: Color, size: Int = 10) {
    Box(Modifier.size(size.dp).clip(CircleShape).background(color))
}

private val dayFmt = DateTimeFormatter.ofPattern("EEE, d MMM", Locale.getDefault())
private val dateTimeFmt = DateTimeFormatter.ofPattern("EEE d MMM, HH:mm", Locale.getDefault())
private val timeFmt = DateTimeFormatter.ofPattern("HH:mm", Locale.getDefault())

fun dayLabel(d: LocalDate, today: LocalDate = LocalDate.now()): String = when (d) {
    today -> "Today"
    today.minusDays(1) -> "Yesterday"
    else -> d.format(dayFmt)
}

fun formatTime(i: Instant, zone: ZoneId = ZoneId.systemDefault()): String = i.atZone(zone).format(timeFmt)
fun formatDateTime(i: Instant, zone: ZoneId = ZoneId.systemDefault()): String = i.atZone(zone).format(dateTimeFmt)

/** Project picker grouped by client, with colours and a search box. */
@Composable
fun ProjectPickerDialog(state: RepoState, selected: Long?, onPick: (Long?) -> Unit, onDismiss: () -> Unit) {
    var query by remember { mutableStateOf("") }
    val groups = remember(state.projects, state.clients, query) {
        state.projects.filter { query.isBlank() || it.name.contains(query, true) }
            .groupBy { state.clientName(it) ?: "" }
            .toSortedMap(compareBy<String> { it.isEmpty() }.thenBy { it.lowercase() })
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Project") },
        text = {
            Column {
                OutlinedTextField(query, { query = it }, singleLine = true, label = { Text("Search") }, modifier = Modifier.fillMaxWidth())
                LazyColumn(Modifier.heightIn(max = 380.dp)) {
                    item {
                        PickerRow(null, "No project", Color.Gray, selected == null) { onPick(null) }
                    }
                    groups.forEach { (client, projects) ->
                        item(key = "h-$client") {
                            Text(
                                client.ifEmpty { "No client" }.uppercase(), style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.padding(top = 12.dp, bottom = 2.dp),
                            )
                        }
                        items(projects, key = { it.id }) { p ->
                            PickerRow(p.id, p.name, parseColor(p.color), selected == p.id) { onPick(p.id) }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onDismiss) { Text("Close") } },
    )
}

@Composable
private fun PickerRow(id: Long?, name: String, color: Color, selected: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ColorDot(color, 12)
        Text(name, Modifier.weight(1f), fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal)
        if (selected) Text("✓", color = MaterialTheme.colorScheme.primary)
    }
}

@Composable
fun TagPickerDialog(tags: List<Tag>, selected: List<Long>, onDone: (List<Long>) -> Unit, onDismiss: () -> Unit) {
    var chosen by remember { mutableStateOf(selected.toSet()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Tags") },
        text = {
            if (tags.isEmpty()) Text("No tags in this workspace yet. Create them in the web app.")
            else LazyColumn(Modifier.heightIn(max = 380.dp)) {
                items(tags, key = { it.id }) { t ->
                    Row(
                        Modifier.fillMaxWidth().clickable { chosen = if (t.id in chosen) chosen - t.id else chosen + t.id },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(t.id in chosen, { chosen = if (it) chosen + t.id else chosen - t.id })
                        Text(t.name)
                    }
                }
            }
        },
        confirmButton = { TextButton({ onDone(tags.map { it.id }.filter { it in chosen }) }) { Text("Done") } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

/** Button that opens a date picker, then a time picker. */
@Composable
fun DateTimeField(label: String, value: Instant, onChange: (Instant) -> Unit, modifier: Modifier = Modifier) {
    var step by remember { mutableStateOf(0) } // 0 closed, 1 date, 2 time
    var pickedDate by remember { mutableStateOf(LocalDate.now()) }
    val zone = ZoneId.systemDefault()
    OutlinedButton(
        onClick = { pickedDate = value.atZone(zone).toLocalDate(); step = 1 },
        modifier = modifier,
    ) {
        Column(horizontalAlignment = Alignment.Start, modifier = Modifier.fillMaxWidth()) {
            Text(label, style = MaterialTheme.typography.labelSmall)
            Text(formatDateTime(value))
        }
    }
    if (step == 1) {
        val st = rememberDatePickerState(initialSelectedDateMillis = pickedDate.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
        DatePickerDialog(
            onDismissRequest = { step = 0 },
            confirmButton = {
                TextButton({
                    st.selectedDateMillis?.let { pickedDate = Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate() }
                    step = 2
                }) { Text("Next") }
            },
            dismissButton = { TextButton({ step = 0 }) { Text("Cancel") } },
        ) { DatePicker(st) }
    }
    if (step == 2) {
        val t = value.atZone(zone)
        val st = rememberTimePickerState(t.hour, t.minute, true)
        AlertDialog(
            onDismissRequest = { step = 0 },
            confirmButton = {
                TextButton({
                    onChange(pickedDate.atTime(LocalTime.of(st.hour, st.minute)).atZone(zone).toInstant())
                    step = 0
                }) { Text("OK") }
            },
            dismissButton = { TextButton({ step = 0 }) { Text("Cancel") } },
            text = { TimePicker(st) },
        )
    }
}
