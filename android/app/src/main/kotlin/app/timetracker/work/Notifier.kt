package app.timetracker.work

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.timetracker.MainActivity
import app.timetracker.R
import app.timetracker.TimerActionReceiver
import app.timetracker.data.TimeEntry

class Notifier(private val context: Context) {
    init {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CH_TIMER, context.getString(R.string.channel_timer), NotificationManager.IMPORTANCE_LOW)
                .apply { setShowBadge(false) },
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_REMINDERS, context.getString(R.string.channel_reminders), NotificationManager.IMPORTANCE_DEFAULT),
        )
    }

    fun canNotify(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun openApp(): PendingIntent = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Ongoing notification with a chronometer and a Stop action while a timer runs; removed otherwise. */
    fun updateTimer(running: TimeEntry?, projectName: String?) {
        val nm = NotificationManagerCompat.from(context)
        if (running == null) { nm.cancel(ID_TIMER); return }
        if (!canNotify()) return
        val stop = PendingIntent.getBroadcast(
            context, 1,
            Intent(context, TimerActionReceiver::class.java).setAction(TimerActionReceiver.ACTION_STOP).setPackage(context.packageName),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = NotificationCompat.Builder(context, CH_TIMER)
            .setSmallIcon(R.drawable.ic_stat_timer)
            .setContentTitle(running.description.ifBlank { "(no description)" })
            .setContentText(projectName ?: "Timer running")
            .setUsesChronometer(true)
            .setWhen(running.start.toEpochMilli())
            .setShowWhen(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setContentIntent(openApp())
            .addAction(0, "Stop", stop)
            .build()
        try { nm.notify(ID_TIMER, n) } catch (_: SecurityException) { }
    }

    fun reminder(id: Int, title: String, body: String) {
        if (!canNotify()) return
        val n = NotificationCompat.Builder(context, CH_REMINDERS)
            .setSmallIcon(R.drawable.ic_stat_timer)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(openApp())
            .build()
        try { NotificationManagerCompat.from(context).notify(id, n) } catch (_: SecurityException) { }
    }

    companion object {
        const val CH_TIMER = "timer"
        const val CH_REMINDERS = "reminders"
        const val ID_TIMER = 1
        const val ID_LEAVE = 2
        const val ID_TRACK = 3
    }
}
