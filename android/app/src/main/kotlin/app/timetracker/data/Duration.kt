package app.timetracker.data

object DurationFormat {
    /** `1:05:09` */
    fun hms(seconds: Long): String {
        val s = maxOf(0L, seconds)
        return "%d:%02d:%02d".format(s / 3600, (s % 3600) / 60, s % 60)
    }

    /** `1:05` */
    fun hm(seconds: Long): String {
        val s = maxOf(0L, seconds)
        return "%d:%02d".format(s / 3600, (s % 3600) / 60)
    }

    /** `1h 05m`, `42m`, `0m` */
    fun compact(seconds: Long): String {
        val s = maxOf(0L, seconds)
        val h = s / 3600
        val m = (s % 3600) / 60
        return if (h > 0) "%dh %02dm".format(h, m) else "${m}m"
    }

    fun decimalHours(seconds: Long): String = "%.2f h".format(maxOf(0L, seconds) / 3600.0)

    /**
     * Parses what people type into a duration field; returns seconds or null.
     * `1:30`, `1:30:15`, `1h 30m`, `1h30`, `90m`, `2 hours`, `30s`, `1.5` / `1,5` (hours), bare integer = minutes.
     */
    fun parse(input: String): Long? {
        val raw = input.trim().lowercase()
        if (raw.isEmpty()) return null
        if (raw.contains(":")) {
            val parts = raw.split(":")
            if (parts.size > 3) return null
            val nums = parts.map { if (it.isEmpty()) 0L else it.toLongOrNull() ?: return null }
            return if (nums.size == 2) nums[0] * 3600 + nums[1] * 60 else nums[0] * 3600 + nums[1] * 60 + nums[2]
        }
        raw.toLongOrNull()?.let { return it * 60 }
        val dec = raw.replace(',', '.')
        if (dec.contains('.')) dec.toDoubleOrNull()?.let { return Math.round(it * 3600) }

        var total = 0.0
        var number = ""
        var unit = ""
        var sawAny = false
        var lastUnit: Char? = null
        fun flush(): Boolean {
            if (number.isEmpty()) return unit.isEmpty()
            val v = number.replace(',', '.').toDoubleOrNull() ?: return false
            when (unit.trim()) {
                "h", "hr", "hrs", "hour", "hours" -> { total += v * 3600; lastUnit = 'h' }
                "m", "min", "mins", "minute", "minutes" -> { total += v * 60; lastUnit = 'm' }
                "s", "sec", "secs", "second", "seconds" -> { total += v; lastUnit = 's' }
                "" -> total += if (lastUnit == 'm') v else v * 60
                else -> return false
            }
            sawAny = true; number = ""; unit = ""
            return true
        }
        for (ch in raw) {
            when {
                ch.isDigit() || ch == '.' || ch == ',' -> {
                    if (unit.isNotEmpty() && !flush()) return null
                    number += ch
                }
                ch == ' ' -> if (unit.isNotEmpty() && !flush()) return null
                ch.isLetter() -> unit += ch
                else -> return null
            }
        }
        if (!flush()) return null
        return if (sawAny) Math.round(total) else null
    }
}
