package app.timetracker

import app.timetracker.data.DurationFormat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DurationTest {
    @Test fun formats() {
        assertEquals("1:05:09", DurationFormat.hms(3909))
        assertEquals("0:00:00", DurationFormat.hms(-5))
        assertEquals("1:05", DurationFormat.hm(3909))
        assertEquals("1h 05m", DurationFormat.compact(3909))
        assertEquals("42m", DurationFormat.compact(42 * 60))
        assertEquals("0m", DurationFormat.compact(0))
        assertEquals("1.25 h", DurationFormat.decimalHours(4500).replace(',', '.'))
    }

    @Test fun parsesColonForms() {
        assertEquals(5400L, DurationFormat.parse("1:30"))
        assertEquals(5415L, DurationFormat.parse("1:30:15"))
        assertEquals(2700L, DurationFormat.parse("0:45"))
        assertNull(DurationFormat.parse("1:2:3:4"))
        assertNull(DurationFormat.parse("a:b"))
    }

    @Test fun parsesUnitForms() {
        assertEquals(5400L, DurationFormat.parse("1h 30m"))
        assertEquals(5400L, DurationFormat.parse("1h30"))
        assertEquals(5400L, DurationFormat.parse("90m"))
        assertEquals(2700L, DurationFormat.parse("45min"))
        assertEquals(7200L, DurationFormat.parse("2 hours"))
        assertEquals(30L, DurationFormat.parse("30s"))
    }

    @Test fun parsesBareNumbers() {
        assertEquals(5400L, DurationFormat.parse("90"))
        assertEquals(5400L, DurationFormat.parse("1.5"))
        assertEquals(5400L, DurationFormat.parse("1,5"))
    }

    @Test fun rejectsGarbage() {
        assertNull(DurationFormat.parse(""))
        assertNull(DurationFormat.parse("soon"))
        assertNull(DurationFormat.parse("5 parsecs"))
    }
}
