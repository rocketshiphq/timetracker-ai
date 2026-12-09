package app.timetracker

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Handles the Stop action on the ongoing notification. */
class TimerActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_STOP) return
        val pending = goAsync()
        val c = context.container
        CoroutineScope(Dispatchers.Default).launch {
            try {
                c.repo.stopTimer()
                withTimeoutOrNull(8_000) { c.repo.flush() }
                c.refreshSurfaces()
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_STOP = BuildConfig.APPLICATION_ID + ".STOP"
    }
}
