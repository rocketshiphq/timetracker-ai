package app.timetracker.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import app.timetracker.data.ConnectLink
import app.timetracker.data.EntryPatch
import app.timetracker.data.Favorite
import app.timetracker.data.RepoState
import app.timetracker.data.Suggestion
import app.timetracker.data.Suggestions
import app.timetracker.data.TimeEntry
import app.timetracker.data.TimeRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant

/** A `timetracker://connect` link waiting for the user's confirmation. */
data class PendingConnect(val token: String, val base: String)

data class ConnectUi(val busy: Boolean = false, val error: String? = null, val pending: PendingConnect? = null)

class MainViewModel(
    val repo: TimeRepository,
    private val defaultBase: String,
) : ViewModel() {
    val state: StateFlow<RepoState> = repo.state
    private val _connect = MutableStateFlow(ConnectUi())
    val connectUi: StateFlow<ConnectUi> = _connect.asStateFlow()
    private val _message = MutableStateFlow<String?>(null)
    val message: StateFlow<String?> = _message.asStateFlow()

    fun consumeMessage() { _message.value = null }

    /** Handles a deep link; returns true when it was a connect link. The user still has to confirm. */
    fun onDeepLink(raw: String?): Boolean {
        val link = raw?.let { ConnectLink.parse(it) } ?: return false
        _connect.update { it.copy(pending = PendingConnect(link.token, link.base ?: defaultBase), error = null) }
        return true
    }

    fun dismissPending() = _connect.update { it.copy(pending = null) }

    fun confirmPending() {
        val p = _connect.value.pending ?: return
        _connect.update { it.copy(pending = null) }
        connect(p.base, p.token)
    }

    fun connect(base: String, token: String) {
        viewModelScope.launch {
            _connect.update { it.copy(busy = true, error = null) }
            val r = repo.connect(base.ifBlank { defaultBase }, token)
            val error = r.exceptionOrNull()?.message
            _connect.update { it.copy(busy = false, error = error) }
            if (state.value.connected && error != null) _message.value = error
        }
    }

    fun refresh() { viewModelScope.launch { repo.refresh() } }

    fun holdSignedOutChanges() {
        viewModelScope.launch {
            try {
                repo.holdSignedOutChanges()
                _connect.update { it.copy(error = null) }
            } catch (_: java.io.IOException) {
                _connect.update { it.copy(error = "Could not set the changes aside. They are still in the offline queue.") }
            }
        }
    }

    fun suggestions(query: String): List<Suggestion> = Suggestions.forQuery(state.value.entries, query)

    fun start(description: String, projectId: Long?, tagIds: List<Long>, billable: Boolean, start: Instant? = null): Boolean =
        runCatching {
            if (start != null) repo.startTimer(description, projectId, tagIds, billable, start)
            else repo.startTimer(description, projectId, tagIds, billable)
        }.onFailure { _message.value = it.message }.isSuccess

    fun stop() { repo.stopTimer() }
    fun continueEntry(e: TimeEntry) { runCatching { repo.continueEntry(e) }.onFailure { _message.value = it.message } }
    fun startFavorite(f: Favorite) { runCatching { repo.startFavorite(f) }.onFailure { _message.value = it.message } }

    fun addManual(desc: String, projectId: Long?, tagIds: List<Long>, billable: Boolean, start: Instant, stop: Instant): Boolean =
        runCatching { repo.addManual(desc, projectId, tagIds, billable, start, stop) }.onFailure { _message.value = it.message }.isSuccess

    fun update(id: Long, patch: EntryPatch): Boolean =
        runCatching { repo.updateEntry(id, patch) }.onFailure { _message.value = it.message }.isSuccess
    fun delete(id: Long) = repo.deleteEntry(id)

    fun addFavorite(e: TimeEntry) {
        viewModelScope.launch {
            val r = repo.addFavorite(e)
            _message.value = if (r.isSuccess) "Saved as favourite" else "Could not save favourite: ${r.exceptionOrNull()?.message}"
        }
    }

    fun removeFavorite(id: Long) {
        viewModelScope.launch { repo.removeFavorite(id).onFailure { _message.value = it.message } }
    }

    fun retryQueue() = repo.retryQueue()
    fun discardBlocking() = repo.discardBlocking()
    fun disconnect() {
        viewModelScope.launch {
            try {
                repo.disconnect()
            } catch (_: java.io.IOException) {
                _message.value = "Could not clear offline storage. Your account is still connected."
            }
        }
    }

    class Factory(private val repo: TimeRepository, private val defaultBase: String) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T = MainViewModel(repo, defaultBase) as T
    }
}
