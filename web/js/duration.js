// Duration parsing and formatting (pure).

const pad = (n) => String(n).padStart(2, '0');

/**
 * Format seconds. fmt: 'improved' (h:mm:ss), 'classic' (h:mm), 'decimal' (1.50 h), 'short' (1h 30m).
 */
export function formatDuration(sec, fmt = 'improved') {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (fmt === 'decimal') return `${(sec / 3600).toFixed(2)} h`;
  if (fmt === 'classic') return `${h}:${pad(m)}`;
  if (fmt === 'short') {
    if (h && m) return `${h}h ${m}m`;
    if (h) return `${h}h`;
    if (m) return `${m}m`;
    return `${s}s`;
  }
  return `${h}:${pad(m)}:${pad(s)}`;
}
/** Hours:minutes for totals. */
export function formatHM(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(sec / 3600)}:${pad(Math.floor((sec % 3600) / 60))}`;
}
export function formatHours(sec) { return (sec / 3600).toFixed(2); }

/**
 * Parse what a person types into a duration field. Returns seconds or null.
 *   "1h 30m", "1h30", "90m", "45s"  -> units
 *   "1:30", "1:30:15"               -> h:mm[:ss]
 *   "1.5", "1,5"                    -> decimal hours
 *   "90"                            -> minutes (bare integers)
 */
export function parseDuration(input) {
  if (input == null) return null;
  let s = String(input).trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/,/g, '.');
  let m;
  if ((m = s.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/))) {
    if (+m[2] > 59 || (m[3] && +m[3] > 59)) return null;
    return +m[1] * 3600 + +m[2] * 60 + (m[3] ? +m[3] : 0);
  }
  if ((m = s.match(/^(\d+(?:\.\d+)?)$/))) {
    return s.includes('.') ? Math.round(parseFloat(s) * 3600) : Math.round(+s * 60);
  }
  // unit tokens: "1h 30m", "1h30", "90m", "45s"
  const re = /(\d+(?:\.\d+)?)\s*([a-z]*)\s*/gy;
  let total = 0, seen = 0, lastUnit = null, tok;
  const UNIT = { h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, s: 1, sec: 1, secs: 1, second: 1, seconds: 1 };
  while (re.lastIndex < s.length && (tok = re.exec(s))) {
    let unit = tok[2];
    if (!unit) { if (lastUnit === 3600) unit = 'm'; else return null; } // "1h30" => 30 minutes
    const mult = UNIT[unit];
    if (!mult || (lastUnit !== null && mult >= lastUnit)) return null; // units must descend: h, m, s
    total += parseFloat(tok[1]) * mult; lastUnit = mult; seen++;
  }
  if (seen && re.lastIndex === s.length) return Math.round(total);
  return null;
}

/** Seconds from a running entry's start. */
export function elapsedSeconds(startMs, nowMs = Date.now()) {
  return Math.max(0, Math.floor((nowMs - startMs) / 1000));
}
