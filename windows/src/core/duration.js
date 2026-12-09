'use strict';
// Duration formatting and parsing (pure). Mirrors mac/Sources/TimeTrackerCore/Duration.swift.

const p2 = (n) => String(n).padStart(2, '0');
const clamp = (s) => Math.max(0, Math.floor(Number.isFinite(s) ? s : 0));

/** 1:05:09 */
function hms(seconds) {
  const s = clamp(seconds);
  return `${Math.floor(s / 3600)}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}`;
}
/** 1:05 (tray / compact) */
function hm(seconds) {
  const s = clamp(seconds);
  return `${Math.floor(s / 3600)}:${p2(Math.floor((s % 3600) / 60))}`;
}
/** 1h 05m, 42m, 0m */
function compact(seconds) {
  const s = clamp(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${p2(m)}m` : `${m}m`;
}
/** 1.25 h */
function decimalHours(seconds) {
  return `${(clamp(seconds) / 3600).toFixed(2)} h`;
}

const UNIT = {
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
};

/**
 * Parses what people type into a duration field. Returns seconds or null.
 *  1:30 -> 1h30m; 1:30:15; 1h 30m; 1h30; 90m; 45min; 2 hours; 30s; 1.5 / 1,5 -> hours; bare integer -> minutes.
 */
function parse(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes(':')) {
    const parts = raw.split(':');
    if (parts.length > 3) return null;
    const nums = [];
    for (const p of parts) {
      if (p === '') { nums.push(0); continue; }
      if (!/^\d+$/.test(p)) return null;
      nums.push(parseInt(p, 10));
    }
    if (nums.length === 2) return nums[0] * 3600 + nums[1] * 60;
    return nums[0] * 3600 + nums[1] * 60 + nums[2];
  }
  if (/^\d+$/.test(raw)) return parseInt(raw, 10) * 60;
  const dec = raw.replace(',', '.');
  if (/^\d*\.\d+$/.test(dec) || /^\d+\.\d*$/.test(dec)) return Math.round(parseFloat(dec) * 3600);
  // unit form: "1h 30m", "1h30", "90m"
  const re = /(\d+(?:[.,]\d+)?)\s*([a-z]*)/g;
  let total = 0, lastUnit = null, consumed = 0, any = false, m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index !== consumed && raw.slice(consumed, m.index).trim() !== '') return null;
    consumed = re.lastIndex;
    const v = parseFloat(m[1].replace(',', '.'));
    const u = m[2];
    if (u === '') total += lastUnit === 'm' ? v : v * 60;
    else if (UNIT[u] !== undefined) { total += v * UNIT[u]; lastUnit = u[0]; }
    else return null;
    any = true;
  }
  if (!any || raw.slice(consumed).trim() !== '') return null;
  return Math.round(total);
}

/** Seconds elapsed for an entry (running entries use `nowMs`). */
function entrySeconds(entry, nowMs) {
  if (!entry) return 0;
  if (entry.stop) return Math.max(0, Math.round((Date.parse(entry.stop) - Date.parse(entry.start)) / 1000));
  return Math.max(0, Math.floor((nowMs - Date.parse(entry.start)) / 1000));
}

module.exports = { hms, hm, compact, decimalHours, parse, entrySeconds };
