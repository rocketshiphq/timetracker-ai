package app.timetracker

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import app.timetracker.data.CredentialStore
import app.timetracker.data.Credentials
import app.timetracker.data.HttpApi
import app.timetracker.data.KeyValueStore
import app.timetracker.data.TimeRepository
import androidx.glance.appwidget.updateAll
import app.timetracker.widget.TimerWidget
import app.timetracker.work.Notifier
import app.timetracker.work.Scheduler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import java.util.concurrent.ConcurrentHashMap

private val Context.ttDataStore by preferencesDataStore(name = "timetracker")

/** Non-secret persistence (offline queue, cache, settings) on DataStore, with a synchronous read-through map. */
class DataStoreKeyValueStore(private val context: Context) : KeyValueStore {
    private val cache = ConcurrentHashMap<String, String>()

    init {
        val snapshot = runBlocking { context.ttDataStore.data.first() }
        snapshot.asMap().forEach { (k, v) -> if (v is String) cache[k.name] = v }
    }

    override fun get(key: String): String? = cache[key]

    override fun put(key: String, value: String?) = putAll(mapOf(key to value))

    @Synchronized
    override fun putAll(values: Map<String, String?>) {
        runBlocking {
            context.ttDataStore.edit { preferences ->
                values.forEach { (key, value) ->
                    val preference = stringPreferencesKey(key)
                    if (value == null) preferences.remove(preference) else preferences[preference] = value
                }
            }
        }
        values.forEach { (key, value) ->
            if (value == null) cache.remove(key) else cache[key] = value
        }
    }
}

/** API token + server URL in EncryptedSharedPreferences (Android Keystore backed). */
class SecureCredentialStore(private val context: Context) : CredentialStore {
    private val prefs: SharedPreferences by lazy { open() }

    private fun open(): SharedPreferences {
        fun create() = EncryptedSharedPreferences.create(
            context, "tt_secure",
            MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
        return try { create() } catch (e: Exception) {
            // Keystore invalidated (e.g. restored device): start clean, the user reconnects.
            context.deleteSharedPreferences("tt_secure")
            create()
        }
    }

    override fun load(): Credentials? {
        val t = prefs.getString("token", null) ?: return null
        val b = prefs.getString("base", null) ?: return null
        return Credentials(b, t)
    }

    override fun save(c: Credentials) { prefs.edit().putString("token", c.token).putString("base", c.baseUrl).apply() }
    override fun clear() { prefs.edit().clear().apply() }
}

class AppContainer(private val app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val kv = DataStoreKeyValueStore(app)
    val credentials = SecureCredentialStore(app)
    val notifier = Notifier(app)
    val repo = TimeRepository(
        store = kv,
        credentials = credentials,
        apiFactory = { base, token -> HttpApi(base, token) },
        scope = scope,
        scheduleSync = { Scheduler.enqueueFlush(app) },
    )

    init {
        // Keep the ongoing notification and the home-screen widget in step with the timer.
        repo.state
            .map { s -> Triple(s.connected, s.running?.id, s.running?.let { Triple(it.description, it.projectId, it.start) }) to s.entries.size }
            .distinctUntilChanged()
            .onEach { refreshSurfaces() }
            .launchIn(scope)
        repo.state.map { it.connected }.distinctUntilChanged().onEach { c ->
            if (c) Scheduler.schedulePeriodic(app) else Scheduler.cancelAll(app)
        }.launchIn(scope)
    }

    suspend fun refreshSurfaces() {
        val s = repo.state.value
        notifier.updateTimer(if (s.connected) s.running else null, s.project(s.running?.projectId)?.name)
        runCatching { TimerWidget().updateAll(app) }
    }
}

class TimeTrackerApp : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }
}

val Context.container: AppContainer get() = (applicationContext as TimeTrackerApp).container
