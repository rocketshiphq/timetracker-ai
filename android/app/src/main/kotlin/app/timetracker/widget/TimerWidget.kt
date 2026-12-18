package app.timetracker.widget

import android.content.Context
import android.os.SystemClock
import android.widget.RemoteViews
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.AndroidRemoteViews
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.padding
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import androidx.glance.GlanceTheme
import androidx.compose.ui.graphics.Color
import androidx.glance.action.ActionParameters
import androidx.glance.Button
import androidx.glance.ButtonDefaults
import app.timetracker.MainActivity
import app.timetracker.R
import app.timetracker.container
import app.timetracker.data.DurationFormat
import app.timetracker.data.RepoState
import app.timetracker.data.Totals
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

private val Navy = Color(0xFF1F2A44)
private val Coral = Color(0xFFFF6B4A)
private val Ink = Color.White
private val Dim = Color(0xFFB8C0D4)

class TimerWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val repo = context.container.repo
        provideContent {
            val s by repo.state.collectAsState()
            GlanceTheme { Content(context, s) }
        }
    }

    @Composable
    private fun Content(context: Context, s: RepoState) {
        val running = s.running
        val today = Totals.daySeconds(s.entries, LocalDate.now(), ZoneId.systemDefault(), Instant.now())
        Column(
            modifier = GlanceModifier.fillMaxSize().background(Navy).cornerRadius(20.dp).padding(14.dp)
                .clickable(actionStartActivity<MainActivity>()),
            verticalAlignment = Alignment.Vertical.CenterVertically,
        ) {
            if (!s.connected) {
                Text("Open Time Tracker to connect", style = TextStyle(color = ColorProvider(Ink), fontSize = 14.sp))
            } else if (running != null) {
                Text(
                    running.description.ifBlank { "(no description)" }, maxLines = 1,
                    style = TextStyle(color = ColorProvider(Ink), fontSize = 14.sp, fontWeight = FontWeight.Medium),
                )
                Text(
                    s.project(running.projectId)?.name ?: "No project", maxLines = 1,
                    style = TextStyle(color = ColorProvider(Dim), fontSize = 12.sp),
                )
                val rv = RemoteViews(context.packageName, R.layout.widget_chronometer).apply {
                    val elapsedMs = maxOf(0L, System.currentTimeMillis() - running.start.toEpochMilli())
                    setChronometer(R.id.widget_chronometer, SystemClock.elapsedRealtime() - elapsedMs, null, true)
                }
                AndroidRemoteViews(rv, GlanceModifier.padding(vertical = 4.dp))
            } else {
                Text("Not tracking", style = TextStyle(color = ColorProvider(Ink), fontSize = 16.sp, fontWeight = FontWeight.Medium))
                Spacer(GlanceModifier.width(4.dp))
            }
            if (s.connected) {
                Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.Vertical.CenterVertically) {
                    Text(
                        "Today ${DurationFormat.hm(today)}",
                        modifier = GlanceModifier.defaultWeight(),
                        style = TextStyle(color = ColorProvider(Dim), fontSize = 13.sp),
                    )
                    if (running != null) {
                        Button(
                            "Stop", actionRunCallback<StopTimerAction>(),
                            colors = ButtonDefaults.buttonColors(backgroundColor = ColorProvider(Coral), contentColor = ColorProvider(Ink)),
                        )
                    } else {
                        Button(
                            "Start", actionRunCallback<StartTimerAction>(),
                            colors = ButtonDefaults.buttonColors(backgroundColor = ColorProvider(Coral), contentColor = ColorProvider(Ink)),
                        )
                    }
                }
            }
        }
    }
}

class StopTimerAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val c = context.container
        c.repo.stopTimer()
        c.refreshSurfaces()
        c.repo.flush()
        c.refreshSurfaces()
    }
}

/** Start re-runs the most recent entry when it has a project. */
class StartTimerAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val c = context.container
        val s = c.repo.state.value
        if (s.workspaceId == null || s.running != null) return
        val last = s.entries.firstOrNull { !it.isRunning }
        if (last?.projectId == null) {
            Toast.makeText(context, "Not recorded. Choose a project in Time Tracker.", Toast.LENGTH_LONG).show()
            return
        }
        c.repo.continueEntry(last)
        c.refreshSurfaces()
        c.repo.flush()
        c.refreshSurfaces()
    }
}

class TimerWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = TimerWidget()
}
