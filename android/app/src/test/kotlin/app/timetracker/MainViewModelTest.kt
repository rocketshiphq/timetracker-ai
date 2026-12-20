package app.timetracker

import app.timetracker.data.*
import app.timetracker.ui.MainViewModel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.time.Instant

@OptIn(ExperimentalCoroutinesApi::class)
class MainViewModelTest {
    private val api = FakeApi()
    private val creds = MemoryCredentialStore()

    @Before fun setUp() { Dispatchers.setMain(UnconfinedTestDispatcher()) }
    @After fun tearDown() { Dispatchers.resetMain() }

    private fun vm() = MainViewModel(
        // Keep the October 20 fake entry inside the repository's rolling history window.
        TimeRepository(
            MemoryStore(), creds, { _, _ -> api }, CoroutineScope(Job() + UnconfinedTestDispatcher()),
            clock = { Instant.parse("2026-10-21T10:00:00Z") }, autoFlush = false,
        ),
        "https://default.example.com",
    )

    @Test fun deepLinkNeedsConfirmationThenConnects() {
        val vm = vm()
        assertFalse(vm.onDeepLink("https://example.com"))
        assertTrue(vm.onDeepLink("timetracker://connect?token=abc&base=https%3A%2F%2Fapi.example.com"))
        assertEquals(PendingConnectExpect("abc", "https://api.example.com"), vm.connectUi.value.pending.let { PendingConnectExpect(it!!.token, it.base) })
        assertNull(creds.load()) // nothing stored before the user confirms
        vm.confirmPending()
        assertEquals(Credentials("https://api.example.com", "abc"), creds.load())
        assertTrue(vm.state.value.connected); assertNull(vm.connectUi.value.pending); assertNull(vm.connectUi.value.error)
    }

    @Test fun deepLinkWithoutBaseUsesDefault() {
        val vm = vm()
        vm.onDeepLink("timetracker://connect?token=abc")
        assertEquals("https://default.example.com", vm.connectUi.value.pending!!.base)
        vm.dismissPending(); assertNull(vm.connectUi.value.pending); assertNull(creds.load())
    }

    @Test fun badTokenSurfacesError() {
        api.failWith = ApiException(ApiException.Kind.UNAUTHORIZED, 403, "Incorrect username and/or password")
        val vm = vm()
        vm.connect("", "nope")
        assertNotNull(vm.connectUi.value.error); assertFalse(vm.state.value.connected); assertFalse(vm.connectUi.value.busy)
    }

    @Test fun startStopAndSuggestionsThroughViewModel() {
        api.serverEntries += entry(1, description = "Prepare invoice", projectId = 10)
        val vm = vm()
        vm.connect("https://x.example.com", "tok")
        assertEquals("Prepare invoice", vm.suggestions("invo").single().description)
        vm.start("Write docs", 10, emptyList(), true)
        assertEquals("Write docs", vm.state.value.running?.description)
        vm.stop()
        assertNull(vm.state.value.running)
    }

    @Test fun startBeforeWorkspaceKnownReportsMessage() {
        val vm = vm()
        vm.start("x", 10, emptyList(), false)
        assertNotNull(vm.message.value)
    }

    private data class PendingConnectExpect(val token: String, val base: String)
}
