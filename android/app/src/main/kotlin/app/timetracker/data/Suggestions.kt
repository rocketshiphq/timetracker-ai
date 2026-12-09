package app.timetracker.data

/** A past description with the project/tags/billable it was last used with. */
data class Suggestion(val description: String, val projectId: Long?, val tagIds: List<Long>, val billable: Boolean)

object Suggestions {
    /** Distinct past descriptions matching [query] (case-insensitive substring), newest first; empty for short queries. */
    fun forQuery(entries: List<TimeEntry>, query: String, limit: Int = 6): List<Suggestion> {
        val q = query.trim()
        if (q.length < 2) return emptyList()
        val seen = HashSet<String>()
        val out = ArrayList<Suggestion>()
        for (e in entries.sortedByDescending { it.start }) {
            if (e.isDeleted || e.description.isBlank()) continue
            if (!e.description.contains(q, ignoreCase = true)) continue
            if (!seen.add(e.description.lowercase() + "|" + e.projectId)) continue
            out.add(Suggestion(e.description, e.projectId, e.tagIds, e.billable))
            if (out.size >= limit) break
        }
        return out
    }
}
