package app.timetracker.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.time.DayOfWeek
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime

/**
 * "Don't forget to track" schedule: every N minutes between `from` and `to` on chosen weekdays.
 * Weekdays use ISO numbering (1 = Monday ... 7 = Sunday), matching the preference `reminder_weekdays`.
 */
data class TrackReminderSchedule(
    val enabled: Boolean = false,
    val intervalMinutes: Int = 60,
    val fromMinutes: Int = 9 * 60,
    val toMinutes: Int = 17 * 60,
    val weekdays: Set<Int> = setOf(1, 2, 3, 4, 5),
) {
    companion object {
        fun minutes(hhmm: String): Int? {
            val p = hhmm.split(":")
            if (p.size != 2) return null
            val h = p[0].toIntOrNull() ?: return null
            val m = p[1].toIntOrNull() ?: return null
            return if (h in 0..23 && m in 0..59) h * 60 + m else null
        }

        fun create(enabled: Boolean, intervalMinutes: Int, from: String, to: String, weekdays: Set<Int>) = TrackReminderSchedule(
            enabled, maxOf(1, intervalMinutes), minutes(from) ?: 9 * 60, minutes(to) ?: 17 * 60, weekdays,
        )

        fun fromPreferences(p: JsonObject): TrackReminderSchedule = create(
            enabled = (p["reminder_enabled"] as? JsonPrimitive)?.booleanOrNull ?: false,
            intervalMinutes = (p["reminder_interval_minutes"] as? JsonPrimitive)?.intOrNull ?: 60,
            from = (p["reminder_from"] as? JsonPrimitive)?.contentOrNull ?: "09:00",
            to = (p["reminder_to"] as? JsonPrimitive)?.contentOrNull ?: "17:00",
            weekdays = (p["reminder_weekdays"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }?.toSet()
                ?: setOf(1, 2, 3, 4, 5),
        )
    }

    /** The next reminder slot strictly after [date], or null if disabled / no weekdays. */
    fun nextFire(after: ZonedDateTime): ZonedDateTime? {
        if (!enabled || weekdays.isEmpty() || toMinutes < fromMinutes) return null
        for (offset in 0..8) {
            val day = after.toLocalDate().plusDays(offset.toLong())
            if (day.dayOfWeek.value !in weekdays) continue
            var m = fromMinutes
            while (m <= toMinutes) {
                val slot = ZonedDateTime.of(day, LocalTime.of(m / 60, m % 60), after.zone)
                if (slot.isAfter(after)) return slot
                m += intervalMinutes
            }
        }
        return null
    }

    /** Should a reminder show right now, given the last one shown? */
    fun shouldNotify(now: ZonedDateTime, timerRunning: Boolean, lastNotified: Instant?): Boolean {
        if (!enabled || timerRunning) return false
        if (now.dayOfWeek.value !in weekdays) return false
        val m = now.hour * 60 + now.minute
        if (m < fromMinutes || m > toMinutes) return false
        if (lastNotified != null && Duration.between(lastNotified, now.toInstant()).seconds < intervalMinutes * 60L - 1) return false
        return true
    }
}

/**
 * Leave-policy deadline maths: hours for a working day must be logged by 12:00 (Europe/Madrid, "CET") or
 * 14:00 IST (Asia/Kolkata) on the next working day. Weekends and `leave_dates` are not working days.
 */
object LeaveDeadline {
    enum class Region(val zone: ZoneId, val deadlineHour: Int, val label: String) {
        EUROPE(ZoneId.of("Europe/Madrid"), 12, "12 PM CET"),
        INDIA(ZoneId.of("Asia/Kolkata"), 14, "2 PM IST");

        companion object {
            fun forTimeZone(id: String?): Region = if (id == "Asia/Kolkata" || id == "Asia/Calcutta") INDIA else EUROPE
        }
    }

    fun isWorkingDay(day: LocalDate, leaveDates: Set<String>): Boolean =
        day.dayOfWeek != DayOfWeek.SATURDAY && day.dayOfWeek != DayOfWeek.SUNDAY && day.toString() !in leaveDates

    /** The most recent working day strictly before [now]'s local date in the region. */
    fun previousWorkingDay(now: Instant, region: Region, leaveDates: Set<String> = emptySet()): LocalDate {
        var d = now.atZone(region.zone).toLocalDate()
        do { d = d.minusDays(1) } while (!isWorkingDay(d, leaveDates))
        return d
    }

    /** Deadline for logging [workday]: the next working day after it, at the region's cut-off time. */
    fun deadline(workday: LocalDate, region: Region, leaveDates: Set<String> = emptySet()): ZonedDateTime {
        var d = workday
        do { d = d.plusDays(1) } while (!isWorkingDay(d, leaveDates))
        return ZonedDateTime.of(d, LocalTime.of(region.deadlineHour, 0), region.zone)
    }
}

enum class LeaveReminderKind { DUE, ONE_HOUR_BEFORE }

/** Decides which leave-policy notification (if any) to show for a fresh [ReminderStatus]. */
object LeaveReminderPlanner {
    fun notificationKey(kind: LeaveReminderKind, status: ReminderStatus): String =
        "${kind.name.lowercase()}|${status.date.orEmpty()}|${status.deadline?.epochSecond ?: ""}"

    fun next(status: ReminderStatus, now: Instant, alreadyNotified: Set<String>): LeaveReminderKind? {
        if (status.state != "due") return null
        val deadline = status.deadline
        if (deadline != null && !deadline.isAfter(now)) return null
        if (notificationKey(LeaveReminderKind.DUE, status) !in alreadyNotified) return LeaveReminderKind.DUE
        if (deadline != null && Duration.between(now, deadline).seconds <= 3600 &&
            notificationKey(LeaveReminderKind.ONE_HOUR_BEFORE, status) !in alreadyNotified
        ) return LeaveReminderKind.ONE_HOUR_BEFORE
        return null
    }

    fun message(kind: LeaveReminderKind, status: ReminderStatus): Pair<String, String> {
        val label = status.deadlineLabel ?: "the deadline"
        val hours = status.hours?.let { "%.1f".format(it) } ?: "0"
        return when (kind) {
            LeaveReminderKind.DUE ->
                "Log your time" to "Only $hours h are tracked for the previous working day. Please add your time by $label."
            LeaveReminderKind.ONE_HOUR_BEFORE ->
                "One hour left to log your time" to
                    ("The deadline is $label" + (status.consequence?.let { " (otherwise: $it)" } ?: "") + ".")
        }
    }
}

fun JsonObject.leaveDates(): Set<String> =
    (this["leave_dates"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.toSet() ?: emptySet()

