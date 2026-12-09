// Editable timesheet grid logic (pure).
import { dayKey, atMinutes } from './time.js';

const isRunning = (e) => e.duration < 0 || !e.stop;
export const rowKey = (e) => `${e.project_id || 0}|${e.task_id || 0}|${(e.description || '').trim().toLowerCase()}`;

/**
 * Build the grid. entries within the week; days = 7 day keys. extraRows: [{project_id, task_id, description}].
 * Returns {rows:[{key, project_id, task_id, description, cells:[{entries, seconds}], total}], dayTotals, grand}.
 */
export function buildGrid(entries, days, tz, extraRows = [], now = Date.now()) {
  const rows = new Map();
  const ensure = (e) => {
    const k = rowKey(e);
    if (!rows.has(k)) rows.set(k, { key: k, project_id: e.project_id || null, task_id: e.task_id || null, description: (e.description || '').trim(), cells: days.map(() => ({ entries: [], seconds: 0 })), total: 0 });
    return rows.get(k);
  };
  for (const x of extraRows) ensure(x);
  for (const e of entries) {
    const di = days.indexOf(dayKey(Date.parse(e.start), tz));
    if (di < 0) continue;
    const r = ensure(e);
    const secs = isRunning(e) ? Math.max(0, Math.floor((now - Date.parse(e.start)) / 1000)) : e.duration;
    r.cells[di].entries.push(e); r.cells[di].seconds += secs; r.total += secs;
  }
  const list = [...rows.values()].sort((a, b) => (a.project_id || 1e18) - (b.project_id || 1e18) || a.description.localeCompare(b.description));
  const dayTotals = days.map((_, i) => list.reduce((n, r) => n + r.cells[i].seconds, 0));
  return { rows: list, dayTotals, grand: dayTotals.reduce((n, v) => n + v, 0) };
}

/** Start for a new entry typed into an empty cell: 09:00 local, or after the last stop that day. */
export function newEntryStart(day, dayEntries, tz, defaultMinutes = 540) {
  let start = atMinutes(day, defaultMinutes, tz);
  const ends = dayEntries.filter((e) => !isRunning(e)).map((e) => Date.parse(e.stop));
  if (ends.length) start = Math.max(...ends);
  return start;
}

/** What a typed value (seconds, or null when unparsable) means for a cell. */
export function cellAction(cellEntries, seconds) {
  if (seconds == null) return { op: 'invalid' };
  if (cellEntries.length > 1) return { op: 'locked' };
  if (cellEntries.length === 0) return seconds > 0 ? { op: 'create', seconds } : { op: 'none' };
  if (isRunning(cellEntries[0])) return { op: 'locked' };
  if (seconds === 0) return { op: 'delete' };
  return seconds === cellEntries[0].duration ? { op: 'none' } : { op: 'update', seconds };
}
