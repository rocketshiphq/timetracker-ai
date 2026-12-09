package app.timetracker

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Timer
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import app.timetracker.data.TimeEntry
import app.timetracker.ui.ConfirmConnectDialog
import app.timetracker.ui.ConnectScreen
import app.timetracker.ui.EntryEditorSheet
import app.timetracker.ui.FavoritesScreen
import app.timetracker.ui.MainViewModel
import app.timetracker.ui.SettingsScreen
import app.timetracker.ui.TimeTrackerTheme
import app.timetracker.ui.TimerScreen
import app.timetracker.ui.WeekScreen
import app.timetracker.ui.collectAsStateCompat
import app.timetracker.work.ReminderChecker
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId

class MainActivity : ComponentActivity() {
    private val vm: MainViewModel by viewModels {
        MainViewModel.Factory(container.repo, BuildConfig.DEFAULT_API_BASE)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handle(intent)
        // Foreground: refresh on resume and keep the SSE stream open while visible.
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch { if (container.repo.isConnected) container.repo.refresh() }
                launch { container.repo.runLive() }
            }
        }
        setContent { TimeTrackerTheme { Root() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent?) {
        if (intent?.action == Intent.ACTION_VIEW) vm.onDeepLink(intent.dataString)
    }

    @Composable
    private fun Root() {
        val state by vm.state.collectAsStateCompat()
        val connectUi by vm.connectUi.collectAsStateCompat()
        val message by vm.message.collectAsStateCompat()
        val snackbar = remember { SnackbarHostState() }
        LaunchedEffect(message) { message?.let { snackbar.showSnackbar(it); vm.consumeMessage() } }

        var tab by rememberSaveable { mutableIntStateOf(0) }
        var editing by remember { mutableStateOf<TimeEntry?>(null) }
        var manual by remember { mutableStateOf(false) }
        var notificationsGranted by remember { mutableStateOf(container.notifier.canNotify()) }
        var leaveOn by remember { mutableStateOf(ReminderChecker.leaveEnabled(container.repo)) }
        var trackOn by remember { mutableStateOf(ReminderChecker.trackEnabled(container.repo)) }
        val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
            notificationsGranted = container.notifier.canNotify()
            if (notificationsGranted) lifecycleScope.launch { container.refreshSurfaces() }
        }
        // Ask once, right after connecting.
        LaunchedEffect(state.connected) {
            if (state.connected && Build.VERSION.SDK_INT >= 33 && !container.notifier.canNotify() &&
                container.repo.setting("asked_notifications") == null
            ) {
                container.repo.putSetting("asked_notifications", "1")
                permission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        Scaffold(
            snackbarHost = { SnackbarHost(snackbar) },
            bottomBar = {
                if (state.connected) NavigationBar {
                    listOf("Timer" to Icons.Default.Timer, "Week" to Icons.Default.DateRange, "Favourites" to Icons.Default.Favorite, "Settings" to Icons.Default.Settings)
                        .forEachIndexed { i, (label, icon) ->
                            NavigationBarItem(
                                selected = tab == i, onClick = { tab = i },
                                icon = { Icon(icon, label) }, label = { Text(label) },
                                modifier = Modifier.testTag("tab_$label"),
                            )
                        }
                }
            },
        ) { pad ->
            Box(Modifier.fillMaxSize().padding(pad)) {
                if (!state.connected) ConnectScreen(vm) else when (tab) {
                    0 -> TimerScreen(vm, state, onEdit = { editing = it }, onManual = { manual = true })
                    1 -> WeekScreen(vm, state, onEdit = { editing = it })
                    2 -> FavoritesScreen(vm, state)
                    else -> SettingsScreen(
                        vm, state, notificationsGranted,
                        onRequestNotifications = {
                            if (Build.VERSION.SDK_INT >= 33) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        },
                        leaveOn = leaveOn, onLeave = { leaveOn = it; container.repo.putSetting(ReminderChecker.SETTING_LEAVE, if (it) "on" else "off") },
                        trackOn = trackOn, onTrack = { trackOn = it; container.repo.putSetting(ReminderChecker.SETTING_TRACK, if (it) "on" else "off") },
                    )
                }
            }
        }
        if (editing != null) EntryEditorSheet(vm, state, editing, onDismiss = { editing = null })
        if (manual) EntryEditorSheet(vm, state, null, onDismiss = { manual = false })
        connectUi.pending?.let { ConfirmConnectDialog(it, vm::confirmPending, vm::dismissPending) }
    }
}
