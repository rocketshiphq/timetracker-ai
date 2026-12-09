package app.timetracker.data

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.TemporalAdjusters

data class DayGroup(val date: LocalDate, val entries: List<TimeEntry>, val totalSeconds: Long)

object Totals {
    /** Seconds of [entries] overlapping [from, to); running entries count up to [now]. */
    fun seconds(entries: List<TimeEntry>, from: Instant, to: Instant, now: Instant = Instant.now()): Long =
        entries.filter { !it.isDeleted }.sumOf { e ->
            val end = e.stop ?: now
            val a = maxOf(e.start, from)
            val b = minOf(end, to)
            if (b > a) b.epochSecond - a.epochSecond else 0L
        }

    fun startOfDay(date: LocalDate, zone: ZoneId): Instant = date.atStartOfDay(zone).toInstant()

    fun daySeconds(entries: List<TimeEntry>, date: LocalDate, zone: ZoneId, now: Instant = Instant.now()): Long =
        seconds(entries, startOfDay(date, zone), startOfDay(date.plusDays(1), zone), now)

    /** First day of the week containing [date]. */
    fun startOfWeek(date: LocalDate, firstDay: DayOfWeek = DayOfWeek.MONDAY): LocalDate =
        date.with(TemporalAdjusters.previousOrSame(firstDay))

    /** Toggl's beginning_of_week: 0 = Sunday, 1 = Monday ... 6 = Saturday. */
    fun firstDayOfWeek(beginningOfWeek: Int?): DayOfWeek = when (beginningOfWeek) {
        null -> DayOfWeek.MONDAY
        0 -> DayOfWeek.SUNDAY
        else -> DayOfWeek.of(((beginningOfWeek - 1).mod(7)) + 1)
    }

    /** Merge fetched entries into the local list (by id), dropping deleted ones; newest first. */
    fun merge(local: List<TimeEntry>, fetched: List<TimeEntry>): List<TimeEntry> {
        val byId = LinkedHashMap<Long, TimeEntry>()
        local.forEach { byId[it.id] = it }
        fetched.forEach { if (it.isDeleted) byId.remove(it.id) else byId[it.id] = it }
        return byId.values.sortedByDescending { it.start }
    }

    /** Groups entries by local day (an entry belongs to the day it started), newest day first, with day totals. */
    fun groupByDay(entries: List<TimeEntry>, zone: ZoneId, now: Instant = Instant.now()): List<DayGroup> =
        entries.filter { !it.isDeleted }
            .groupBy { it.start.atZone(zone).toLocalDate() }
            .map { (d, list) ->
                val sorted = list.sortedByDescending { it.start }
                DayGroup(d, sorted, sorted.sumOf { it.elapsedSeconds(now) })
            }
            .sortedByDescending { it.date }
}
