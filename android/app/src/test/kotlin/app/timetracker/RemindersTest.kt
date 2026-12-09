package app.timetracker

import app.timetracker.data.*
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

class RemindersTest {
    private val madrid = ZoneId.of("Europe/Madrid")
    private fun at(s: String) = ZonedDateTime.parse(s)

    @Test fun nextFireWithinWindowAndAcrossDays() {
        val s = TrackReminderSchedule.create(true, 60, "09:00", "11:00", setOf(1, 2, 3, 4, 5))
        // Tuesday 2026-10-20 08:00 -> 09:00 the same day
        assertEquals(at("2026-10-20T09:00:00+02:00[Europe/Madrid]"), s.nextFire(at("2026-10-20T08:00:00+02:00[Europe/Madrid]")))
        // strictly after: at 09:00 the next one is 10:00
        assertEquals(at("2026-10-20T10:00:00+02:00[Europe/Madrid]"), s.nextFire(at("2026-10-20T09:00:00+02:00[Europe/Madrid]")))
        // after the last slot on Friday -> Monday 09:00
        assertEquals(at("2026-10-26T09:00:00+01:00[Europe/Madrid]"), s.nextFire(at("2026-10-23T12:00:00+02:00[Europe/Madrid]")))
        assertNull(TrackReminderSchedule(enabled = false).nextFire(at("2026-10-20T08:00:00+02:00[Europe/Madrid]")))
    }

    @Test fun shouldNotifyRules() {
        val s = TrackReminderSchedule.create(true, 60, "09:00", "17:00", setOf(1, 2, 3, 4, 5))
        val tue10 = at("2026-10-20T10:00:00+02:00[Europe/Madrid]")
        assertTrue(s.shouldNotify(tue10, false, null))
        assertFalse(s.shouldNotify(tue10, true, null)) // timer running
        assertFalse(s.shouldNotify(tue10, false, tue10.toInstant().minusSeconds(1200))) // too soon after last
        assertTrue(s.shouldNotify(tue10, false, tue10.toInstant().minusSeconds(3700)))
        assertFalse(s.shouldNotify(at("2026-10-20T08:00:00+02:00[Europe/Madrid]"), false, null)) // before window
        assertFalse(s.shouldNotify(at("2026-10-24T10:00:00+02:00[Europe/Madrid]"), false, null)) // Saturday
    }

    @Test fun scheduleFromPreferences() {
        val p = buildJsonObject {
            put("reminder_enabled", true); put("reminder_interval_minutes", 30)
            put("reminder_from", "08:30"); put("reminder_to", "bad")
            put("reminder_weekdays", buildJsonArray { add(1); add(3) })
        }
        val s = TrackReminderSchedule.fromPreferences(p)
        assertTrue(s.enabled); assertEquals(30, s.intervalMinutes); assertEquals(8 * 60 + 30, s.fromMinutes)
        assertEquals(17 * 60, s.toMinutes); assertEquals(setOf(1, 3), s.weekdays)
        assertFalse(TrackReminderSchedule.fromPreferences(buildJsonObject { }).enabled)
    }

    @Test fun leaveDeadlineNextWorkingDayAtCutoff() {
        // Friday's hours are due Monday 12:00 CET
        val d = LeaveDeadline.deadline(LocalDate.of(2026, 10, 23), LeaveDeadline.Region.EUROPE)
        assertEquals(at("2026-10-26T12:00:00+01:00[Europe/Madrid]"), d)
        // India: 14:00 IST
        val i = LeaveDeadline.deadline(LocalDate.of(2026, 10, 21), LeaveDeadline.Region.INDIA)
        assertEquals(at("2026-10-22T14:00:00+05:30[Asia/Kolkata]"), i)
        // a leave day pushes the deadline further
        val l = LeaveDeadline.deadline(LocalDate.of(2026, 10, 21), LeaveDeadline.Region.EUROPE, setOf("2026-10-22"))
        assertEquals(LocalDate.of(2026, 10, 23), l.toLocalDate())
    }

    @Test fun previousWorkingDaySkipsWeekendAndLeave() {
        val monday = Instant.parse("2026-10-26T08:00:00Z")
        assertEquals(LocalDate.of(2026, 10, 23), LeaveDeadline.previousWorkingDay(monday, LeaveDeadline.Region.EUROPE))
        assertEquals(LocalDate.of(2026, 10, 22), LeaveDeadline.previousWorkingDay(monday, LeaveDeadline.Region.EUROPE, setOf("2026-10-23")))
        assertEquals(LeaveDeadline.Region.INDIA, LeaveDeadline.Region.forTimeZone("Asia/Kolkata"))
        assertEquals(LeaveDeadline.Region.EUROPE, LeaveDeadline.Region.forTimeZone(null))
        assertEquals("2 PM IST", LeaveDeadline.Region.INDIA.label)
    }

    @Test fun plannerShowsDueThenOneHourBeforeThenNothing() {
        val deadline = Instant.parse("2026-10-22T10:00:00Z")
        val st = ReminderStatus(date = "2026-10-21", hours = 2.0, state = "due", deadline = deadline, deadlineLabel = "12 PM CET", consequence = "half day")
        val early = deadline.minusSeconds(5 * 3600)
        assertEquals(LeaveReminderKind.DUE, LeaveReminderPlanner.next(st, early, emptySet()))
        val seen = setOf(LeaveReminderPlanner.notificationKey(LeaveReminderKind.DUE, st))
        assertNull(LeaveReminderPlanner.next(st, early, seen))
        assertEquals(LeaveReminderKind.ONE_HOUR_BEFORE, LeaveReminderPlanner.next(st, deadline.minusSeconds(1800), seen))
        val seen2 = seen + LeaveReminderPlanner.notificationKey(LeaveReminderKind.ONE_HOUR_BEFORE, st)
        assertNull(LeaveReminderPlanner.next(st, deadline.minusSeconds(1800), seen2))
        assertNull(LeaveReminderPlanner.next(st, deadline.plusSeconds(1), emptySet())) // past deadline
        assertNull(LeaveReminderPlanner.next(st.copy(state = "ok"), early, emptySet()))
        assertNull(LeaveReminderPlanner.next(st.copy(state = "on_leave"), early, emptySet()))
    }

    @Test fun plannerMessages() {
        val st = ReminderStatus(hours = 1.5, state = "due", deadlineLabel = "2 PM IST", consequence = "half day")
        assertTrue(LeaveReminderPlanner.message(LeaveReminderKind.DUE, st).second.contains("1.5"))
        assertTrue(LeaveReminderPlanner.message(LeaveReminderKind.ONE_HOUR_BEFORE, st).second.contains("half day"))
    }
}
