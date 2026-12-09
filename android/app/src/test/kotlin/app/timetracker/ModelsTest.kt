package app.timetracker

import app.timetracker.data.*
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

class ModelsTest {
    @Test fun parsesDateShapes() {
        val expected = Instant.parse("2026-09-15T14:55:00Z")
        assertEquals(expected, TTDate.parse("2026-09-15T14:55:00Z"))
        assertEquals(expected, TTDate.parse("2026-09-15T14:55:00+00:00"))
        assertEquals(expected, TTDate.parse("2026-09-15T16:55:00+02:00"))
        assertEquals(expected.plusMillis(250), TTDate.parse("2026-09-15T14:55:00.250Z"))
        assertNull(TTDate.parse("yesterday"))
        assertEquals("2026-09-15T14:55:00Z", TTDate.format(expected.plusMillis(900)))
    }

    @Test fun decodesRunningEntryWithAliases() {
        val e = TTJson.decodeFromString(
            TimeEntry.serializer(),
            """{"id":5,"wid":3,"pid":9,"start":"2026-10-20T09:00:00+00:00","stop":null,"duration":-1,"description":null,"tag_ids":null,"billable":true,"extra":1}""",
        )
        assertEquals(3L, e.workspaceId); assertEquals(9L, e.projectId)
        assertTrue(e.isRunning); assertEquals("", e.description); assertEquals(emptyList<Long>(), e.tagIds)
        assertTrue(e.billable)
    }

    @Test fun roundTripsEntryAndDeletedFlag() {
        val e = entry(1).copy(serverDeletedAt = Instant.parse("2026-10-21T00:00:00Z"))
        val back = TTJson.decodeFromString(TimeEntry.serializer(), TTJson.encodeToString(TimeEntry.serializer(), e))
        assertEquals(e, back); assertTrue(back.isDeleted)
    }

    @Test fun favoriteAcceptsIdOrFavoriteId() {
        assertEquals(4L, TTJson.decodeFromString(Favorite.serializer(), """{"id":4}""").favoriteId)
        assertEquals(6L, TTJson.decodeFromString(Favorite.serializer(), """{"favorite_id":6,"description":"x"}""").favoriteId)
    }

    @Test fun decodesReminderStatus() {
        val r = TTJson.decodeFromString(
            ReminderStatus.serializer(),
            """{"date":"2026-10-21","hours":2.5,"state":"due","deadline":"2026-10-22T10:00:00+00:00","deadline_label":"12 PM CET"}""",
        )
        assertEquals("due", r.state); assertEquals(Instant.parse("2026-10-22T10:00:00Z"), r.deadline)
    }

    @Test fun connectLink() {
        val l = ConnectLink.parse("timetracker://connect?token=abc%2B123&base=https%3A%2F%2Fapi.example.com")!!
        assertEquals("abc+123", l.token); assertEquals("https://api.example.com", l.base)
        assertNull(ConnectLink.parse("timetracker://connect?token=")); assertNull(ConnectLink.parse("timetracker://other?token=x"))
        assertNull(ConnectLink.parse("https://connect?token=x")); assertNull(ConnectLink.parse("not a url"))
        assertNull(ConnectLink.parse("timetracker://connect?token=x&base=javascript:alert(1)")!!.base)
    }

    @Test fun elapsedForRunningAndStopped() {
        val now = Instant.parse("2026-10-20T09:30:00Z")
        assertEquals(1800L, entry(1, stop = null).elapsedSeconds(now))
        assertEquals(3600L, entry(2).elapsedSeconds(now))
    }

    @Test fun patchMergeLaterWins() {
        val a = EntryPatch(description = "a", projectId = 3, billable = true)
        val b = EntryPatch(description = "b", clearProject = true)
        val m = a.merged(b)
        assertEquals("b", m.description); assertTrue(m.clearProject); assertNull(m.projectId); assertEquals(true, m.billable)
        assertEquals(7L, m.merged(EntryPatch(projectId = 7)).projectId)
        assertFalse(m.merged(EntryPatch(projectId = 7)).clearProject)
    }

    @Test fun patchApply() {
        val e = entry(1, projectId = 4, description = "old")
        assertNull(EntryPatch(clearProject = true).apply(e).projectId)
        assertEquals("new", EntryPatch(description = "new").apply(e).description)
        assertTrue(EntryPatch().isEmpty)
    }

    @Test fun sseParser() {
        val p = SSEParser()
        assertNull(p.feed(": heartbeat"))
        assertNull(p.feed("id: 42")); assertNull(p.feed("event: time_entries")); assertNull(p.feed("data: [1,"))
        assertNull(p.feed("data: 2]"))
        val ev = p.feed("")!!
        assertEquals("time_entries", ev.name); assertEquals("[1,\n2]", ev.data); assertEquals("42", p.lastId)
        assertNull(p.feed("")) // blank line without data yields nothing
    }
}
