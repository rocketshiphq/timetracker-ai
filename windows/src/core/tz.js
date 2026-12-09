'use strict';
// Small time-zone helpers built on Intl (no dependencies). `tz` undefined = the machine's zone.

const fmtCache = new Map();
function formatter(tz) {
  const k = tz || '';
  if (!fmtCache.has(k)) {
    fmtCache.set(k, new Intl.DateTimeFormat('en-US', {
      timeZone: tz || undefined, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    }));
  }
  return fmtCache.get(k);
}
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Calendar fields of an instant in a zone. weekday is ISO (1 = Monday ... 7 = Sunday). */
function parts(ms, tz) {
  const o = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, weekday: WD[o.weekday] };
}

/** The instant at which the wall clock in `tz` reads y-m-d h:mi. */
function zonedToMs({ y, m, d, h = 0, mi = 0, s = 0 }, tz) {
  const wall = Date.UTC(y, m - 1, d, h, mi, s);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(guess, tz);
    const seen = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
    const next = guess + (wall - seen);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** Date arithmetic on a calendar day (no zone involved). */
function addDays({ y, m, d }, n) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
const isoWeekday = ({ y, m, d }) => { const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return w === 0 ? 7 : w; };
const dateKey = ({ y, m, d }) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

module.exports = { parts, zonedToMs, addDays, isoWeekday, dateKey };
