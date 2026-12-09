package app.timetracker

import app.timetracker.data.*
import org.junit.Assert.*
import org.junit.Test
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class PomodoroTest {
    private val t0 = Instant.parse("2026-10-20T09:00:00Z")

    @Test fun focusThenAutoBreak() {
        val m = PomodoroMachine(PomodoroConfig(focusMinutes = 25, breakMinutes = 5))
        assertEquals(listOf(PomodoroEffect.START_FOCUS_ENTRY), m.start(t0))
        assertTrue(m.tick(t0.plusSeconds(60)).isEmpty())
        assertEquals(1440L, m.remainingSeconds(t0.plusSeconds(60)))
        val fx = m.tick(t0.plusSeconds(25 * 60))
        assertEquals(listOf(PomodoroEffect.NOTIFY_FOCUS_COMPLETE, PomodoroEffect.STOP_ENTRY), fx)
        assertEquals(PomodoroPhase.ON_BREAK, m.phase); assertEquals(1, m.completedFocus)
        assertEquals(listOf(PomodoroEffect.NOTIFY_BREAK_COMPLETE), m.tick(t0.plusSeconds(30 * 60)))
        assertEquals(PomodoroPhase.AWAITING_FOCUS, m.phase)
    }

    @Test fun trackedBreaksAndStop() {
        val m = PomodoroMachine(PomodoroConfig(trackBreaks = true, autoStartFocus = true))
        m.start(t0, entryAlreadyRunning = true)
        assertTrue(PomodoroEffect.START_BREAK_ENTRY in m.tick(t0.plusSeconds(25 * 60)))
        val fx = m.tick(t0.plusSeconds(30 * 60))
        assertTrue(PomodoroEffect.START_FOCUS_ENTRY in fx && PomodoroEffect.STOP_ENTRY in fx)
        assertEquals(PomodoroPhase.FOCUS, m.phase)
        assertEquals(listOf(PomodoroEffect.STOP_ENTRY), m.stop()); assertEquals(PomodoroPhase.IDLE, m.phase)
    }

    @Test fun advanceSkipsPhases() {
        val m = PomodoroMachine(PomodoroConfig(autoStartBreak = false))
        m.start(t0)
        assertTrue(PomodoroEffect.STOP_ENTRY in m.tick(t0.plusSeconds(1500)))
        assertEquals(PomodoroPhase.AWAITING_BREAK, m.phase)
        assertTrue(m.advance(t0.plusSeconds(1600)).isEmpty()); assertEquals(PomodoroPhase.ON_BREAK, m.phase)
        assertEquals(listOf(PomodoroEffect.START_FOCUS_ENTRY), m.advance(t0.plusSeconds(1700)))
    }
}

class TotalsTest {
    private val zone = ZoneId.of("Europe/Madrid")
    private val now = Instant.parse("2026-10-21T10:00:00Z")

    @Test fun groupsByLocalDayWithTotalsIncludingRunning() {
        val entries = listOf(
            entry(1, "2026-10-20T08:00:00Z", "2026-10-20T09:30:00Z"),
            entry(2, "2026-10-20T10:00:00Z", "2026-10-20T10:30:00Z"),
            entry(3, "2026-10-21T08:00:00Z", null), // running 2h at `now`
        )
        val g = Totals.groupByDay(entries, zone, now)
        assertEquals(listOf(LocalDate.of(2026, 10, 21), LocalDate.of(2026, 10, 20)), g.map { it.date })
        assertEquals(7200L, g[0].totalSeconds); assertEquals(7200L, g[1].totalSeconds)
        assertEquals(listOf(2L, 1L), g[1].entries.map { it.id }) // newest first
    }

    @Test fun lateNightEntryBelongsToLocalDay() {
        val g = Totals.groupByDay(listOf(entry(1, "2026-10-20T23:30:00Z", "2026-10-21T00:30:00Z")), zone, now)
        assertEquals(LocalDate.of(2026, 10, 21), g.single().date) // 01:30 CEST on the 21st
    }

    @Test fun daySecondsClipsToDay() {
        val e = listOf(entry(1, "2026-10-20T21:00:00Z", "2026-10-20T23:00:00Z")) // 23:00 - 01:00 local
        assertEquals(3600L, Totals.daySeconds(e, LocalDate.of(2026, 10, 20), zone, now))
        assertEquals(3600L, Totals.daySeconds(e, LocalDate.of(2026, 10, 21), zone, now))
    }

    @Test fun weekStartAndBeginningOfWeek() {
        val wed = LocalDate.of(2026, 10, 21)
        assertEquals(LocalDate.of(2026, 10, 19), Totals.startOfWeek(wed))
        assertEquals(LocalDate.of(2026, 10, 18), Totals.startOfWeek(wed, DayOfWeek.SUNDAY))
        assertEquals(DayOfWeek.SUNDAY, Totals.firstDayOfWeek(0)); assertEquals(DayOfWeek.MONDAY, Totals.firstDayOfWeek(1))
        assertEquals(DayOfWeek.SATURDAY, Totals.firstDayOfWeek(6)); assertEquals(DayOfWeek.MONDAY, Totals.firstDayOfWeek(null))
    }

    @Test fun mergeReplacesAndDropsDeleted() {
        val local = listOf(entry(1, description = "a"), entry(2, "2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z"))
        val fetched = listOf(entry(1, description = "a2"), entry(2).copy(serverDeletedAt = now), entry(3, "2026-10-22T09:00:00Z"))
        val m = Totals.merge(local, fetched)
        assertEquals(listOf(3L, 1L), m.map { it.id }); assertEquals("a2", m.last().description)
    }

    @Test fun suggestionsDedupeAndFilter() {
        val e = listOf(
            entry(1, "2026-10-20T09:00:00Z", description = "Weekly report", projectId = 1),
            entry(2, "2026-10-21T09:00:00Z", description = "weekly report", projectId = 1),
            entry(3, "2026-10-19T09:00:00Z", description = "Weekly sync", projectId = 2),
            entry(4, description = ""),
        )
        val s = Suggestions.forQuery(e, "week")
        assertEquals(2, s.size)
        assertEquals("weekly report", s.first().description) // newest first
        assertTrue(Suggestions.forQuery(e, "w").isEmpty())
        assertTrue(Suggestions.forQuery(e, "zzz").isEmpty())
    }
}
