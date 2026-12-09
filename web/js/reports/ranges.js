// Date range presets for reports (pure; day keys are 'YYYY-MM-DD' in the user's zone).
import { addDays, weekStart, parseDayKey, daysBetween } from '../time.js';

export const PERIODS = [
  { id: 'this_week', label: 'This week' },
  { id: 'last_week', label: 'Last week' },
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'this_year', label: 'This year' },
  { id: 'custom', label: 'Custom' },
];
export const PERIOD_IDS = PERIODS.map((p) => p.id);

const pad = (n) => String(n).padStart(2, '0');
const key = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
export const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const isDayKey = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

function monthRange(y, m) { return { from: key(y, m, 1), to: key(y, m, daysInMonth(y, m)) }; }

/** Range for a preset id relative to today's day key. Returns null for 'custom' / unknown ids. */
export function resolvePeriod(period, today, firstDow = 1) {
  const { y, m } = parseDayKey(today);
  switch (period) {
    case 'this_week': { const s = weekStart(today, firstDow); return { from: s, to: addDays(s, 6) }; }
    case 'last_week': { const s = addDays(weekStart(today, firstDow), -7); return { from: s, to: addDays(s, 6) }; }
    case 'this_month': return monthRange(y, m);
    case 'last_month': return m === 1 ? monthRange(y - 1, 12) : monthRange(y, m - 1);
    case 'this_year': return { from: key(y, 1, 1), to: key(y, 12, 31) };
    default: return null;
  }
}

/** Which preset (if any) exactly matches from..to; otherwise 'custom'. */
export function detectPeriod(from, to, today, firstDow = 1) {
  for (const p of PERIOD_IDS) {
    const r = resolvePeriod(p, today, firstDow);
    if (r && r.from === from && r.to === to) return p;
  }
  return 'custom';
}

export function validRange(from, to) { return isDayKey(from) && isDayKey(to) && from <= to; }
export const rangeDays = (from, to) => daysBetween(from, to) + 1;

/** Previous/next range of the same length; whole calendar months move by month. dir = -1 | 1. */
export function shiftRange(from, to, dir) {
  const a = parseDayKey(from), b = parseDayKey(to);
  if (a.d === 1 && a.y === b.y && a.m === b.m && b.d === daysInMonth(b.y, b.m)) {
    const t = a.y * 12 + (a.m - 1) + dir;
    return monthRange(Math.floor(t / 12), (t % 12 + 12) % 12 + 1);
  }
  const n = rangeDays(from, to) * dir;
  return { from: addDays(from, n), to: addDays(to, n) };
}

/** The 7-day window used by the weekly report, anchored on the week containing `from`. */
export function weekWindow(from, firstDow = 1) {
  const s = weekStart(from, firstDow);
  return { from: s, to: addDays(s, 6) };
}
