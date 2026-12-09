// Formatting helpers bound to the user's preferences.
import { state } from './state.js';
import { formatDuration } from './duration.js';
import { formatClock, formatDate, dayLabelRelative, dayKey } from './time.js';

export const fmtDur = (sec) => formatDuration(sec, state.prefs.duration_format === 'decimal' ? 'decimal' : 'improved');
export const fmtDurShort = (sec) => (state.prefs.duration_format === 'decimal' ? formatDuration(sec, 'decimal') : formatDuration(sec, 'classic'));
export const fmtClockMs = (ms) => formatClock(ms, state.tz, state.prefs.time_format);
export const fmtDateKey = (k) => formatDate(k, state.prefs.date_format);
export const todayKey = () => dayKey(Date.now(), state.tz);
export const fmtDayHeading = (k) => dayLabelRelative(k, todayKey());
export const money = (n, cur = 'USD') => (n == null ? '-' : new Intl.NumberFormat('en', { style: 'currency', currency: cur }).format(n));
export const pct = (n) => (n == null ? '-' : `${n}%`);
