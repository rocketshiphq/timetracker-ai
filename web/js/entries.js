// Pure helpers over time entries.
import { addDays, clipInterval, dayKey, startOfDayMs } from './time.js';

export const startMs = (e) => Date.parse(e.start);
export const isRunning = (e) => e.duration < 0 || !e.stop;
export function endMs(e, now = Date.now()) {
  return isRunning(e) ? now : Date.parse(e.stop);
}
export function secondsOf(e, now = Date.now()) {
  return isRunning(e) ? Math.max(0, Math.floor((now - startMs(e)) / 1000)) : e.duration;
}

/** Group each entry's local-day slices (newest first), preserving the original entry. */
export function groupByDay(entries, tz, now = Date.now(), startKey, endKey) {
  const map = new Map();
  for (const e of entries) {
    const start = startMs(e), end = endMs(e, now);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const first = dayKey(start, tz);
    const last = dayKey(Math.max(start, end - 1), tz);
    const from = startKey && first < startKey ? startKey : first;
    const to = endKey && last > endKey ? endKey : last;
    let lo = startOfDayMs(from, tz);
    for (let key = from; key <= to; key = addDays(key, 1)) {
      const hi = startOfDayMs(addDays(key, 1), tz);
      const slice = start === end ? { start, end, seconds: 0 } : clipInterval(start, end, lo, hi);
      lo = hi;
      if (!slice) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ entry: e, ...slice });
    }
  }
  return [...map.keys()].sort().reverse().map((key) => {
    const slices = map.get(key).sort((a, b) => startMs(b.entry) - startMs(a.entry));
    return { key, slices, seconds: slices.reduce((n, s) => n + s.seconds, 0) };
  });
}

/** Distinct previous descriptions with their most recent entry, filtered by query. */
export function suggestDescriptions(entries, query, limit = 8) {
  const q = (query || '').trim().toLowerCase();
  const seen = new Map();
  for (const e of [...entries].sort((a, b) => startMs(b) - startMs(a))) {
    const d = (e.description || '').trim();
    if (!d) continue;
    const key = `${d.toLowerCase()}|${e.project_id || ''}`;
    if (!seen.has(key)) seen.set(key, e);
  }
  const out = [];
  for (const e of seen.values()) {
    if (!q || e.description.toLowerCase().includes(q)) out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

/** Detect an "@project" or "#tag" token at the end of the text. Returns {kind, query, index} or null. */
export function triggerToken(text) {
  const m = /(?:^|\s)([@#])([^\s@#]*)$/.exec(text);
  if (!m) return null;
  return { kind: m[1] === '@' ? 'project' : 'tag', query: m[2], index: text.length - m[2].length - 1 };
}

/** Case-insensitive search across entries, projects, and static actions for the quick-search dialog. */
export function quickSearch(query, { entries = [], projects = [], actions = [] }, limit = 12) {
  const q = (query || '').trim().toLowerCase();
  const res = [];
  for (const a of actions) if (!q || a.label.toLowerCase().includes(q)) res.push({ type: 'action', ...a });
  if (q) {
    for (const p of projects) if (p.name.toLowerCase().includes(q)) res.push({ type: 'project', id: p.id, label: p.name, project: p });
    const seen = new Set();
    for (const e of entries) {
      const d = (e.description || '').trim();
      if (d && d.toLowerCase().includes(q) && !seen.has(d.toLowerCase())) { seen.add(d.toLowerCase()); res.push({ type: 'entry', id: e.id, label: d, entry: e }); }
    }
  }
  return res.slice(0, limit);
}

/** Build a JSON-patch array from a plain changes object. */
export function toPatch(changes) {
  return Object.entries(changes).map(([k, value]) => ({ op: 'replace', path: `/${k}`, value }));
}

export function withProjectAssignmentDefault(changes) {
  return 'project_id' in changes ? { ...changes, _billable_on_assignment: true } : changes;
}

/** Validate a manual / edited entry. Returns an error string or null. */
export function validateRange(startMsV, endMsV, { allowFuture = true, now = Date.now() } = {}) {
  if (!Number.isFinite(startMsV)) return 'Enter a valid start time';
  if (endMsV != null) {
    if (!Number.isFinite(endMsV)) return 'Enter a valid stop time';
    if (endMsV <= startMsV) return 'Stop time must be after the start time';
  }
  if (!allowFuture && startMsV > now + 60000) return 'Start time cannot be in the future';
  return null;
}

/** Hide only a unique, exact native/Toggl pair. Keep originals for later edits and sync. */
export function withoutImportMirrors(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.server_deleted_at || isRunning(row) || row.created_with === 'duplicate') continue;
    const start = Date.parse(row.start), stop = Date.parse(row.stop);
    if ([row.id, row.workspace_id, row.user_id, row.duration].some((v) => v == null) ||
        !Number.isFinite(start) || !Number.isFinite(stop) || row.duration < 0) continue;
    const key = JSON.stringify([row.workspace_id, row.user_id, row.project_id ?? null, row.task_id ?? null,
      row.description || '', !!row.billable, [...(row.tag_ids || [])].sort((a, b) => a - b), start, stop, row.duration]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const hidden = new Set();
  for (const group of groups.values()) {
    if (group.length === 2 && group.some((row) => row.source === 'toggl-import') &&
        group.some((row) => row.source === 'timetracker') && group[0].id !== group[1].id) {
      hidden.add(group.find((row) => row.source === 'timetracker').id);
    }
  }
  return rows.filter((row) => !hidden.has(row.id));
}

// ---- per-field offline merge helpers
export const MERGE_FIELDS = ['description', 'project_id', 'task_id', 'billable', 'tag_ids', 'tags', 'start', 'stop', 'duration', 'user_id'];
/** `_base` for an edit: the server-side values the client last saw for the fields it changes. */
export function baseFor(changes, snapshot, current) {
  const base = {};
  for (const k of Object.keys(changes)) {
    if (!MERGE_FIELDS.includes(k)) continue;
    const src = snapshot && k in snapshot ? snapshot : current || {};
    base[k] = src[k] === undefined ? null : src[k];
  }
  return base;
}
export function parseKept(header) { return String(header || '').split(',').map((s) => s.trim()).filter(Boolean); }
const FIELD_LABEL = { project_id: 'project', task_id: 'task', tag_ids: 'tags', tags: 'tags', start: 'start time', stop: 'stop time', duration: 'duration', billable: 'billable', description: 'description', user_id: 'user' };
export function keptNotice(fields) {
  if (!fields.length) return null;
  const names = [...new Set(fields.map((f) => FIELD_LABEL[f] || f))];
  return `Kept a newer change from another device (${names.join(', ')}). Your edit to ${names.length === 1 ? 'it' : 'those'} was not applied.`;
}
