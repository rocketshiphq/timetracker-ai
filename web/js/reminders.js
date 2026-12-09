// Reminder text and notification scheduling (pure).
import { tzParts } from './time.js';
import { formatDuration } from './duration.js';

const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

export function reminderBanner(status) {
  if (!status || !['due', 'overdue'].includes(status.state)) return null;
  const day = new Date(status.date);
  const dayName = Number.isFinite(day.getTime()) ? weekday.format(day) : 'that day';
  const date = Number.isFinite(day.getTime()) ? shortDate.format(day) : dayName;
  const seconds = status.logged_seconds ?? Math.round((status.hours || 0) * 3600);
  const hours = seconds / 3600;
  const amount = Number.isInteger(hours)
    ? `${hours} ${hours === 1 ? 'hour' : 'hours'}`
    : formatDuration(seconds, seconds % 60 ? 'improved' : 'short');
  const summary = seconds > 0 ? `You’ve logged ${amount} for ${dayName}.` : `There are no entries yet for ${dayName}.`;
  const when = status.deadline_label === '12 PM CET' ? 'noon CET' : status.deadline_label;
  const deadline = new Date(status.deadline || '');
  const dueDay = Number.isFinite(deadline.getTime()) ? weekday.format(deadline) : 'the next working day';
  const timing = status.state === 'due' && when ? ` by ${when} on ${dueDay}` : '';
  const wholeDay = seconds === 0 ? ' If you took the whole day off, record a full day instead.' : '';
  return {
    level: 'warn',
    title: `A quick time check for ${date}`,
    text: `${summary} If there’s more time to add, please enter it${timing}.`,
    leave: `If you worked less than ${status.half_day_threshold_hours || 3.5} hours that day, please log a half-day of leave.${wholeDay} If you’ve already logged leave or asked your lead for an exception, you can dismiss this reminder.`,
  };
}

/**
 * Should a browser notification fire now? prefs: reminder_enabled, reminder_interval_minutes,
 * reminder_from/to, reminder_weekdays (1=Mon..7=Sun, or 0 for Sunday). lastNotifiedMs: previous fire time.
 */
export function shouldNotify({ prefs, nowMs, tz, running, lastNotifiedMs }) {
  if (!prefs || !prefs.reminder_enabled || running) return false;
  const p = tzParts(nowMs, tz);
  const weekday = p.dow === 0 ? 7 : p.dow;
  const days = prefs.reminder_weekdays || [1, 2, 3, 4, 5];
  if (!days.includes(weekday) && !(p.dow === 0 && days.includes(0))) return false;
  const [fh, fm] = String(prefs.reminder_from || '09:00').split(':').map(Number);
  const [th, tm] = String(prefs.reminder_to || '17:00').split(':').map(Number);
  const mins = p.h * 60 + p.mi;
  if (mins < fh * 60 + fm || mins > th * 60 + tm) return false;
  const interval = Math.max(1, Number(prefs.reminder_interval_minutes) || 60) * 60000;
  return !lastNotifiedMs || nowMs - lastNotifiedMs >= interval;
}

export function leaveDatesWith(dates, key, on) {
  const s = new Set(dates || []);
  if (on) s.add(key); else s.delete(key);
  return [...s].sort();
}
