'use strict';
// Entry list helpers (pure): day grouping, totals, autocomplete, merging server changes.
const { entrySeconds } = require('./duration');
const tz = require('./tz');

/** [startMs, endMs) of the local day containing `ms`. */
function dayRange(ms, zone) {
  const p = tz.parts(ms, zone);
  const start = tz.zonedToMs({ y: p.y, m: p.m, d: p.d }, zone);
  const next = tz.addDays(p, 1);
  return [start, tz.zonedToMs(next, zone)];
}

/** Entries overlapping the day, newest first (running entry first). */
function entriesForDay(entries, ms, zone) {
  const [a, b] = dayRange(ms, zone);
  return entries
    .filter((e) => !e.server_deleted_at)
    .filter((e) => { const s = Date.parse(e.start); return s >= a && s < b; })
    .sort((x, y) => Date.parse(y.start) - Date.parse(x.start));
}

function totalSeconds(entries, nowMs) {
  return entries.reduce((n, e) => n + entrySeconds(e, nowMs), 0);
}

/** Distinct descriptions (most recent first) matching the query; used for autocomplete. */
function suggestDescriptions(entries, query, limit = 8) {
  const q = String(query || '').trim().toLowerCase();
  const seen = new Set();
  const out = [];
  const sorted = [...entries].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  for (const e of sorted) {
    const d = (e.description || '').trim();
    if (!d || seen.has(d.toLowerCase())) continue;
    if (q && !d.toLowerCase().includes(q)) continue;
    if (q && d.toLowerCase() === q) continue;
    seen.add(d.toLowerCase());
    out.push({ description: d, project_id: e.project_id ?? null, tag_ids: e.tag_ids || [], billable: !!e.billable });
    if (out.length >= limit) break;
  }
  return out;
}

/** Applies entries from /me/time_entries?since or the SSE stream (deleted ones carry server_deleted_at). */
function mergeChanges(list, changes) {
  const byId = new Map(list.map((e) => [e.id, e]));
  for (const c of changes) {
    if (c.server_deleted_at) byId.delete(c.id);
    else byId.set(c.id, c);
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

module.exports = { dayRange, entriesForDay, totalSeconds, suggestDescriptions, mergeChanges };
