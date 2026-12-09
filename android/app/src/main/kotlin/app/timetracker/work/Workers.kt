package app.timetracker.work

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.BackoffPolicy
import app.timetracker.container
import app.timetracker.data.LeaveReminderKind
import app.timetracker.data.LeaveReminderPlanner
import app.timetracker.data.ReplayOutcome
import app.timetracker.data.TimeRepository
import app.timetracker.data.TrackReminderSchedule
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.TimeUnit

object Scheduler {
    private val online = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** Replays the offline queue as soon as the network is back. */
    fun enqueueFlush(context: Context) {
        val req = OneTimeWorkRequestBuilder<FlushWorker>()
            .setConstraints(online)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("tt-flush", ExistingWorkPolicy.KEEP, req)
    }

    fun schedulePeriodic(context: Context) {
        val wm = WorkManager.getInstance(context)
        wm.enqueueUniquePeriodicWork(
            "tt-sync", ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES).setConstraints(online).build(),
        )
        wm.enqueueUniquePeriodicWork(
            "tt-reminders", ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<ReminderWorker>(15, TimeUnit.MINUTES).setConstraints(online).build(),
        )
    }

    fun cancelAll(context: Context) {
        val wm = WorkManager.getInstance(context)
        wm.cancelUniqueWork("tt-sync"); wm.cancelUniqueWork("tt-reminders"); wm.cancelUniqueWork("tt-flush")
    }
}

class FlushWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext.container
        return when (val o = c.repo.flush()) {
            is ReplayOutcome.Offline -> Result.retry()
            else -> { c.refreshSurfaces(); if (o is ReplayOutcome.Failed) Result.failure() else Result.success() }
        }
    }
}

/** Periodic pull so the notification, widget and cache stay fresh when the app is not open. */
class SyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext.container
        if (!c.repo.isConnected) return Result.success()
        val ok = c.repo.refresh()
        c.refreshSurfaces()
        return if (ok) Result.success() else Result.retry()
    }
}

class ReminderWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext.container
        if (!c.repo.isConnected) return Result.success()
        c.repo.refresh()
        c.refreshSurfaces()
        ReminderChecker.check(c.repo, c.notifier, Instant.now(), ZoneId.systemDefault())
        return Result.success()
    }
}

object ReminderChecker {
    const val SETTING_LEAVE = "leave_reminders"
    const val SETTING_TRACK = "track_reminders"
    private const val KEY_NOTIFIED = "leave_notified"
    private const val KEY_LAST_TRACK = "track_last"

    fun leaveEnabled(repo: TimeRepository) = repo.setting(SETTING_LEAVE) != "off"
    fun trackEnabled(repo: TimeRepository) = repo.setting(SETTING_TRACK) != "off"

    /** Leave-policy deadline reminder and the "don't forget to track" window. */
    suspend fun check(repo: TimeRepository, notifier: Notifier, now: Instant, zone: ZoneId) {
        if (leaveEnabled(repo)) {
            val status = repo.reminderStatus()
            if (status != null) {
                val notified = repo.setting(KEY_NOTIFIED)?.split("\n")?.filter { it.isNotBlank() }?.toMutableSet() ?: mutableSetOf()
                LeaveReminderPlanner.next(status, now, notified)?.let { kind ->
                    val (title, body) = LeaveReminderPlanner.message(kind, status)
                    notifier.reminder(Notifier.ID_LEAVE, title, body)
                    notified.add(LeaveReminderPlanner.notificationKey(kind, status))
                    repo.putSetting(KEY_NOTIFIED, notified.toList().takeLast(40).joinToString("\n"))
                }
            }
        }
        if (trackEnabled(repo)) {
            val prefs = repo.freshPreferences() ?: repo.state.value.prefs
            val schedule = TrackReminderSchedule.fromPreferences(prefs)
            val last = repo.setting(KEY_LAST_TRACK)?.toLongOrNull()?.let { Instant.ofEpochSecond(it) }
            val running = repo.state.value.running != null
            if (schedule.shouldNotify(now.atZone(zone), running, last)) {
                notifier.reminder(Notifier.ID_TRACK, "Don't forget to track", "No timer is running. Start one to keep your day on record.")
                repo.putSetting(KEY_LAST_TRACK, now.epochSecond.toString())
            }
        }
    }
}
