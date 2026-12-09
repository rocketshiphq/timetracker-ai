// Pure date/time helpers. All "local" calculations use an explicit IANA time zone
// (the user's profile zone), never the browser zone, so the web app agrees with the server.

const fmtCache = new Map();
function dtf(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts of an instant in a zone. dow: 0=Sunday. */
export function tzParts(ms, tz) {
  const o = {};
  for (const p of dtf(tz || 'UTC').formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, dow: DOW[o.weekday] };
}

/** Instant (ms) for a wall-clock time in a zone. Handles DST by iterating on the offset. */
export function zonedToMs(y, m, d, h = 0, mi = 0, s = 0, tz = 'UTC') {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  let ms = guess;
  for (let i = 0; i < 3; i++) {
    const p = tzParts(ms, tz);
    const as = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
    const diff = guess - as;
    if (diff === 0) break;
    ms += diff;
  }
  return ms;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** 'YYYY-MM-DD' for an instant in a zone. */
export function dayKey(ms, tz) {
  const p = tzParts(ms, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
export function parseDayKey(k) {
  const [y, m, d] = k.split('-').map(Number);
  return { y, m, d };
}
/** Add n days to a day key (calendar arithmetic, zone independent). */
export function addDays(key, n) {
  const { y, m, d } = parseDayKey(key);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
export function dowOfKey(key) {
  const { y, m, d } = parseDayKey(key);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
/** Start of the week containing key. firstDow: 0=Sunday, 1=Monday ... */
export function weekStart(key, firstDow = 1) {
  const back = (dowOfKey(key) - firstDow + 7) % 7;
  return addDays(key, -back);
}
export function startOfDayMs(key, tz) {
  const { y, m, d } = parseDayKey(key);
  return zonedToMs(y, m, d, 0, 0, 0, tz);
}
/** Start of the following day (handles 23/25 hour days). */
export function endOfDayMs(key, tz) { return startOfDayMs(addDays(key, 1), tz); }
/** The part of a time interval inside [lo, hi), measured in elapsed time. */
export function clipInterval(start, end, lo, hi) {
  const from = Math.max(start, lo), to = Math.min(end, hi);
  return to > from ? { start: from, end: to, seconds: (to - from) / 1000 } : null;
}
export function daysBetween(a, b) {
  const pa = parseDayKey(a), pb = parseDayKey(b);
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}
export function minutesIntoDay(ms, tz) {
  const p = tzParts(ms, tz);
  return p.h * 60 + p.mi + p.s / 60;
}
/** Instant for a day key plus minutes into that day (minutes may exceed 1440). */
export function atMinutes(key, minutes, tz) {
  const { y, m, d } = parseDayKey(key);
  const h = Math.floor(minutes / 60), mi = Math.floor(minutes % 60);
  return zonedToMs(y, m, d, h, mi, 0, tz);
}

export function formatClock(ms, tz, timeFormat = 'H:mm') {
  const p = tzParts(ms, tz);
  if (timeFormat === 'h:mm A') {
    const h12 = p.h % 12 || 12;
    return `${h12}:${pad(p.mi)} ${p.h < 12 ? 'AM' : 'PM'}`;
  }
  return `${pad(p.h)}:${pad(p.mi)}`;
}
export function formatClockHM(h, mi, timeFormat = 'H:mm') {
  if (timeFormat === 'h:mm A') return `${h % 12 || 12}:${pad(mi)} ${h < 12 ? 'AM' : 'PM'}`;
  return `${pad(h)}:${pad(mi)}`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const weekdayShort = (i) => WEEKDAYS[i];
export const monthShort = (i) => MONTHS[i];
/** Format a day key according to a date_format preference ('DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', ...). */
export function formatDate(key, fmt = 'DD/MM/YYYY') {
  const { y, m, d } = parseDayKey(key);
  return String(fmt || 'DD/MM/YYYY')
    .replace('YYYY', String(y)).replace('DD', pad(d)).replace('MM', pad(m));
}
/** "Mon, 14 Sep" style label. */
export function dayLabel(key) {
  const { m, d } = parseDayKey(key);
  return `${WEEKDAYS[dowOfKey(key)]}, ${d} ${MONTHS[m - 1]}`;
}
export function dayLabelRelative(key, todayKey) {
  if (key === todayKey) return 'Today';
  if (key === addDays(todayKey, -1)) return 'Yesterday';
  return dayLabel(key);
}
/** Value for <input type=datetime-local>-free pieces: 'HH:MM' 24h. */
export function toHHMM(ms, tz) {
  const p = tzParts(ms, tz);
  return `${pad(p.h)}:${pad(p.mi)}`;
}

/** Parse a clock typed by a person: "9", "930", "9:30", "9.30", "9:30pm", "21:05". Returns {h, mi} or null. */
export function parseClock(str) {
  if (str == null) return null;
  let s = String(str).trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  let ampm = null;
  const m0 = s.match(/(am|pm|a|p)$/);
  if (m0) { ampm = m0[1][0]; s = s.slice(0, -m0[1].length); }
  let h, mi;
  let m;
  if ((m = s.match(/^(\d{1,2})[:.](\d{2})$/))) { h = +m[1]; mi = +m[2]; }
  else if ((m = s.match(/^(\d{1,2})$/))) { h = +m[1]; mi = 0; }
  else if ((m = s.match(/^(\d{3,4})$/))) { h = +s.slice(0, s.length - 2); mi = +s.slice(-2); }
  else return null;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    if (ampm === 'p' && h < 12) h += 12;
    if (ampm === 'a' && h === 12) h = 0;
  }
  if (h > 23 || mi > 59) return null;
  return { h, mi };
}

export function snap(minutes, step = 15) { return Math.round(minutes / step) * step; }
