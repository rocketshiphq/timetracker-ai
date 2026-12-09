'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../src/core/reminders');
const tzlib = require('../src/core/tz');

const Z = 'Europe/Madrid';
const at = (iso) => Date.parse(iso);

test('tz helpers: parts and zonedToMs round-trip across DST', () => {
  // 2026-10-22 is CEST (UTC+2); 2026-12-01 is CET (UTC+1)
  assert.equal(tzlib.zonedToMs({ y: 2026, m: 10, d: 22, h: 12 }, Z), at('2026-10-22T10:00:00Z'));
  assert.equal(tzlib.zonedToMs({ y: 2026, m: 12, d: 1, h: 12 }, Z), at('2026-12-01T11:00:00Z'));
  assert.equal(tzlib.zonedToMs({ y: 2026, m: 10, d: 22, h: 14 }, 'Asia/Kolkata'), at('2026-10-22T08:30:00Z'));
  const p = tzlib.parts(at('2026-10-22T10:30:00Z'), Z);
  assert.deepEqual([p.y, p.m, p.d, p.h, p.mi, p.weekday], [2026, 10, 22, 12, 30, 4]);
});

test('track reminder schedule: slots, window and weekdays', () => {
  const s = new R.TrackReminderSchedule({ enabled: true, intervalMinutes: 60, from: '09:00', to: '17:00', weekdays: [1, 2, 3, 4, 5] });
  // Thursday 2026-10-22 10:30 Madrid -> next slot 11:00
  assert.equal(s.nextFire(at('2026-10-22T08:30:00Z'), Z), at('2026-10-22T09:00:00Z'));
  // after the last slot -> Friday 09:00
  assert.equal(s.nextFire(at('2026-10-22T15:30:00Z'), Z), at('2026-10-23T07:00:00Z'));
  // Friday evening -> Monday 09:00
  assert.equal(s.nextFire(at('2026-10-23T16:00:00Z'), Z), at('2026-10-26T08:00:00Z')); // Mon 09:00 CET (UTC+1 after DST end Oct 25)
  assert.equal(new R.TrackReminderSchedule({ enabled: false }).nextFire(0, Z), null);
});

test('shouldNotify respects running timer, window, weekday and interval', () => {
  const s = new R.TrackReminderSchedule({ enabled: true, intervalMinutes: 30, from: '09:00', to: '17:00', weekdays: [1, 2, 3, 4, 5] });
  const thu10 = at('2026-10-22T08:00:00Z'); // 10:00 Madrid
  assert.equal(s.shouldNotify(thu10, false, null, Z), true);
  assert.equal(s.shouldNotify(thu10, true, null, Z), false);
  assert.equal(s.shouldNotify(thu10, false, thu10 - 10 * 60000, Z), false);
  assert.equal(s.shouldNotify(thu10, false, thu10 - 30 * 60000, Z), true);
  assert.equal(s.shouldNotify(at('2026-10-22T20:00:00Z'), false, null, Z), false); // 22:00
  assert.equal(s.shouldNotify(at('2026-10-24T08:00:00Z'), false, null, Z), false); // Saturday
});

test('preferences map to a schedule', () => {
  const s = R.TrackReminderSchedule.fromPreferences({ reminder_enabled: true, reminder_interval_minutes: 45, reminder_from: '08:30', reminder_to: '18:00', reminder_weekdays: [1, 3] });
  assert.equal(s.enabled, true);
  assert.equal(s.intervalMinutes, 45);
  assert.equal(s.fromMinutes, 510);
  assert.equal(s.toMinutes, 1080);
  assert.deepEqual([...s.weekdays], [1, 3]);
  assert.equal(R.TrackReminderSchedule.fromPreferences({}).enabled, false);
});

test('leave deadline: 12 PM CET / 2 PM IST the next working day', () => {
  const thu = at('2026-10-22T09:00:00Z');
  const prev = R.previousWorkingDay(thu, R.Region.europe);
  assert.deepEqual(prev, { y: 2026, m: 10, d: 21 });
  assert.equal(R.deadlineForWorkday(prev, R.Region.europe), at('2026-10-22T10:00:00Z'));
  assert.equal(R.deadlineForWorkday(prev, R.Region.india), at('2026-10-22T08:30:00Z'));
});

test('leave deadline skips weekends and leave dates', () => {
  const fri = { y: 2026, m: 10, d: 23 };
  assert.equal(R.deadlineForWorkday(fri, R.Region.europe), at('2026-10-26T11:00:00Z')); // Monday 12:00 CET (UTC+1)
  assert.equal(R.deadlineForWorkday(fri, R.Region.europe, new Set(['2026-10-26'])), at('2026-10-27T11:00:00Z'));
  // Monday -> previous working day is Friday
  assert.deepEqual(R.previousWorkingDay(at('2026-10-26T09:00:00Z'), R.Region.europe), fri);
  assert.deepEqual(R.previousWorkingDay(at('2026-10-26T09:00:00Z'), R.Region.europe, new Set(['2026-10-23'])), { y: 2026, m: 10, d: 22 });
});

test('regionForTimeZone', () => {
  assert.equal(R.regionForTimeZone('Asia/Kolkata'), R.Region.india);
  assert.equal(R.regionForTimeZone('Europe/Madrid'), R.Region.europe);
  assert.equal(R.regionForTimeZone(undefined), R.Region.europe);
});

const status = { date: '2026-10-21', hours: 2.4, state: 'due', deadline: '2026-10-22T10:00:00+00:00', deadline_label: '12 PM CET', consequence: 'full day of leave' };

test('leave reminder planner: due, then one hour before, then never twice', () => {
  const now = at('2026-10-22T07:00:00Z');
  assert.equal(R.nextLeaveReminder(status, now, new Set()), 'due');
  const seen = new Set([R.notificationKey('due', status)]);
  assert.equal(R.nextLeaveReminder(status, now, seen), null);
  const later = at('2026-10-22T09:15:00Z');
  assert.equal(R.nextLeaveReminder(status, later, seen), 'oneHourBefore');
  seen.add(R.notificationKey('oneHourBefore', status));
  assert.equal(R.nextLeaveReminder(status, later, seen), null);
});

test('leave reminder planner: nothing when ok, overdue, on leave or past deadline', () => {
  const now = at('2026-10-22T07:00:00Z');
  for (const state of ['ok', 'overdue', 'on_leave', 'unknown']) assert.equal(R.nextLeaveReminder({ ...status, state }, now), null);
  assert.equal(R.nextLeaveReminder(status, at('2026-10-22T10:00:01Z')), null);
});

test('leave reminder messages', () => {
  assert.deepEqual(R.leaveMessage('due', status), { title: 'Log your time', body: 'Only 2.4 h are tracked for the previous working day. Please add your time by 12 PM CET.' });
  assert.match(R.leaveMessage('oneHourBefore', status).body, /otherwise: full day of leave/);
});
