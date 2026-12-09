'use strict';
// Track reminders and the leave-policy deadline (pure). Port of Reminders.swift.
const tzlib = require('./tz');

function hhmmToMinutes(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? ''));
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

/** "Don't forget to track": every N minutes between from and to on chosen ISO weekdays (1 = Monday). */
class TrackReminderSchedule {
  constructor({ enabled = false, intervalMinutes = 60, from = '09:00', to = '17:00', weekdays = [1, 2, 3, 4, 5] } = {}) {
    this.enabled = !!enabled;
    this.intervalMinutes = Math.max(1, Math.floor(intervalMinutes) || 60);
    this.fromMinutes = hhmmToMinutes(from) ?? 9 * 60;
    this.toMinutes = hhmmToMinutes(to) ?? 17 * 60;
    this.weekdays = new Set(weekdays);
  }

  static fromPreferences(p = {}) {
    return new TrackReminderSchedule({
      enabled: p.reminder_enabled ?? false,
      intervalMinutes: p.reminder_interval_minutes ?? 60,
      from: p.reminder_from ?? '09:00',
      to: p.reminder_to ?? '17:00',
      weekdays: Array.isArray(p.reminder_weekdays) ? p.reminder_weekdays : [1, 2, 3, 4, 5],
    });
  }

  /** The next slot strictly after `ms`, or null. Slots are from + k*interval and never later than `to`. */
  nextFire(ms, tz) {
    if (!this.enabled || !this.weekdays.size || this.toMinutes < this.fromMinutes) return null;
    const today = tzlib.parts(ms, tz);
    for (let off = 0; off <= 8; off++) {
      const day = tzlib.addDays(today, off);
      if (!this.weekdays.has(tzlib.isoWeekday(day))) continue;
      for (let m = this.fromMinutes; m <= this.toMinutes; m += this.intervalMinutes) {
        const slot = tzlib.zonedToMs({ ...day, h: Math.floor(m / 60), mi: m % 60 }, tz);
        if (slot > ms) return slot;
      }
    }
    return null;
  }

  /** Should a reminder show right now, given when the last one was shown? */
  shouldNotify(ms, timerRunning, lastNotified, tz) {
    if (!this.enabled || timerRunning) return false;
    const p = tzlib.parts(ms, tz);
    if (!this.weekdays.has(p.weekday)) return false;
    const m = p.h * 60 + p.mi;
    if (m < this.fromMinutes || m > this.toMinutes) return false;
    if (lastNotified != null && ms - lastNotified < this.intervalMinutes * 60000 - 1000) return false;
    return true;
  }
}

/** Leave policy: hours for a working day must be logged by 12:00 Europe/Madrid ("CET") / 14:00 IST on the next working day. */
const Region = Object.freeze({
  europe: { id: 'europe', timeZone: 'Europe/Madrid', deadlineHour: 12, label: '12 PM CET' },
  india: { id: 'india', timeZone: 'Asia/Kolkata', deadlineHour: 14, label: '2 PM IST' },
});
function regionForTimeZone(id) {
  return id === 'Asia/Kolkata' || id === 'Asia/Calcutta' ? Region.india : Region.europe;
}
function isWorkingDay(day, leaveDates) {
  const wd = tzlib.isoWeekday(day);
  return wd < 6 && !leaveDates.has(tzlib.dateKey(day));
}
/** The most recent working day strictly before `ms`'s date in the region's zone; returns {y,m,d}. */
function previousWorkingDay(ms, region, leaveDates = new Set()) {
  let d = tzlib.parts(ms, region.timeZone);
  do { d = tzlib.addDays(d, -1); } while (!isWorkingDay(d, leaveDates));
  return { y: d.y, m: d.m, d: d.d };
}
/** Deadline (ms) for logging `workday`: the next working day after it at the region's cut-off. */
function deadlineForWorkday(workday, region, leaveDates = new Set()) {
  let d = { y: workday.y, m: workday.m, d: workday.d };
  do { d = tzlib.addDays(d, 1); } while (!isWorkingDay(d, leaveDates));
  return tzlib.zonedToMs({ ...d, h: region.deadlineHour, mi: 0 }, region.timeZone);
}

const notificationKey = (kind, status) =>
  `${kind}|${status.date ?? ''}|${status.deadline ? Math.floor(Date.parse(status.deadline) / 1000) : ''}`;

/** Which leave-policy notification (if any) to show for a fresh /tt/v1/reminders/status. */
function nextLeaveReminder(status, nowMs, alreadyNotified = new Set()) {
  if (!status || status.state !== 'due') return null;
  const deadline = status.deadline ? Date.parse(status.deadline) : null;
  if (deadline !== null && deadline <= nowMs) return null;
  if (!alreadyNotified.has(notificationKey('due', status))) return 'due';
  if (deadline !== null && deadline - nowMs <= 3600000 && !alreadyNotified.has(notificationKey('oneHourBefore', status))) return 'oneHourBefore';
  return null;
}

function leaveMessage(kind, status) {
  const label = status.deadline_label || 'the deadline';
  const hours = status.hours != null ? Number(status.hours).toFixed(1) : '0';
  if (kind === 'due') return { title: 'Log your time', body: `Only ${hours} h are tracked for the previous working day. Please add your time by ${label}.` };
  return { title: 'One hour left to log your time', body: `The deadline is ${label}${status.consequence ? ` (otherwise: ${status.consequence})` : ''}.` };
}

module.exports = {
  TrackReminderSchedule, Region, regionForTimeZone, isWorkingDay, previousWorkingDay, deadlineForWorkday,
  notificationKey, nextLeaveReminder, leaveMessage, hhmmToMinutes,
};
