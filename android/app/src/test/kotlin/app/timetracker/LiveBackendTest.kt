package app.timetracker

import app.timetracker.data.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Contract test against a real backend. Skipped unless TT_LIVE_URL and TT_LIVE_TOKEN are set, e.g.
 * TT_LIVE_URL=http://localhost:8813 TT_LIVE_TOKEN=demo-member-token-000000000000000 ./gradlew testDebugUnitTest
 * Use demo data only: the test creates and deletes its own entries.
 */
class LiveBackendTest {
    private val url = System.getenv("TT_LIVE_URL")
    private val token = System.getenv("TT_LIVE_TOKEN")

    @Test fun fullLifecycleThroughHttpApi() = runBlocking {
        assumeTrue(!url.isNullOrBlank() && !token.isNullOrBlank())
        val api = HttpApi(url!!, token!!)
        val session = api.session()
        val ws = session.user.defaultWorkspaceId ?: session.workspaces.first().id
        val projects = api.projects(); assertTrue(projects.isNotEmpty())
        api.clients(); api.tags(); api.preferences(); api.reminderStatus()

        val start = Instant.now().minusSeconds(600).truncatedTo(ChronoUnit.SECONDS)
        val running = api.createEntry(NewEntry(ws, "android live test", projectId = projects.first().id, start = start))
        assertTrue(running.isRunning)
        assertEquals(running.id, api.currentEntry()?.id)

        val updated = api.updateEntry(ws, running.id, EntryPatch(description = "android live test 2"),
            baseFor(running, EntryPatch(description = "x")))
        assertEquals("android live test 2", updated.description)

        val stopped = api.stopEntry(ws, running.id, start.plusSeconds(300))
        assertEquals(start.plusSeconds(300), stopped.stop)
        assertNull(api.currentEntry())
        assertTrue(api.entries(start.minusSeconds(3600), Instant.now().plusSeconds(3600)).any { it.id == running.id })

        val fav = api.createFavorite(ws, stopped)
        assertTrue(api.favorites().any { it.favoriteId == fav.favoriteId })
        api.deleteFavorite(fav.favoriteId)

        api.deleteEntry(ws, running.id)
        assertFalse(api.entries(start.minusSeconds(3600), Instant.now().plusSeconds(3600)).any { it.id == running.id })
    }
}
