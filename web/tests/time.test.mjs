import test from 'node:test';
import assert from 'node:assert/strict';
import { tzParts, zonedToMs, dayKey, addDays, weekStart, startOfDayMs, endOfDayMs, formatClock, formatDate, parseClock, snap, daysBetween, minutesIntoDay, atMinutes, dowOfKey } from '../js/time.js';

test('tzParts reads wall clock in zone', () => {
  const ms = Date.UTC(2026, 8, 14, 7, 30); // 07:30Z
  assert.deepEqual(tzParts(ms, 'Europe/Madrid'), { y: 2026, m: 9, d: 14, h: 9, mi: 30, s: 0, dow: 1 });
  assert.equal(tzParts(ms, 'Asia/Kolkata').h, 13);
  assert.equal(tzParts(ms, 'Asia/Kolkata').mi, 0);
});
test('zonedToMs round-trips, including DST days', () => {
  for (const tz of ['Europe/Madrid', 'Asia/Kolkata', 'America/New_York', 'UTC']) {
    const ms = zonedToMs(2026, 3, 29, 12, 15, 0, tz);
    const p = tzParts(ms, tz);
    assert.equal(p.h, 12); assert.equal(p.mi, 15); assert.equal(p.d, 29);
  }
  assert.equal(zonedToMs(2026, 9, 14, 9, 0, 0, 'Europe/Madrid'), Date.UTC(2026, 8, 14, 7, 0));
});
test('day keys and week start', () => {
  assert.equal(dayKey(Date.UTC(2026, 8, 14, 23, 30), 'Europe/Madrid'), '2026-09-15');
  assert.equal(addDays('2026-09-30', 1), '2026-10-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(weekStart('2026-09-16', 1), '2026-09-14');
  assert.equal(weekStart('2026-09-20', 1), '2026-09-14');
  assert.equal(weekStart('2026-09-20', 0), '2026-09-20');
  assert.equal(weekStart('2026-09-14', 1), '2026-09-14');
  assert.equal(dowOfKey('2026-09-14'), 1);
  assert.equal(daysBetween('2026-09-14', '2026-09-21'), 7);
});
test('day length handles DST (23h / 25h days)', () => {
  const h = (k, tz) => (endOfDayMs(k, tz) - startOfDayMs(k, tz)) / 3600000;
  assert.equal(h('2026-03-29', 'Europe/Madrid'), 23);
  assert.equal(h('2026-10-25', 'Europe/Madrid'), 25);
  assert.equal(h('2026-09-14', 'Europe/Madrid'), 24);
});
test('formatting', () => {
  const ms = Date.UTC(2026, 8, 14, 13, 5);
  assert.equal(formatClock(ms, 'UTC', 'H:mm'), '13:05');
  assert.equal(formatClock(ms, 'UTC', 'h:mm A'), '1:05 PM');
  assert.equal(formatClock(Date.UTC(2026, 8, 14, 0, 5), 'UTC', 'h:mm A'), '12:05 AM');
  assert.equal(formatDate('2026-09-04', 'DD/MM/YYYY'), '04/09/2026');
  assert.equal(formatDate('2026-09-04', 'MM/DD/YYYY'), '09/04/2026');
  assert.equal(formatDate('2026-09-04', 'YYYY-MM-DD'), '2026-09-04');
});
test('parseClock', () => {
  assert.deepEqual(parseClock('9'), { h: 9, mi: 0 });
  assert.deepEqual(parseClock('930'), { h: 9, mi: 30 });
  assert.deepEqual(parseClock('09:30'), { h: 9, mi: 30 });
  assert.deepEqual(parseClock('9.30'), { h: 9, mi: 30 });
  assert.deepEqual(parseClock('9:30pm'), { h: 21, mi: 30 });
  assert.deepEqual(parseClock('12am'), { h: 0, mi: 0 });
  assert.deepEqual(parseClock('12:15 PM'), { h: 12, mi: 15 });
  assert.equal(parseClock('25:00'), null);
  assert.equal(parseClock('9:75'), null);
  assert.equal(parseClock('abc'), null);
  assert.equal(parseClock(''), null);
});
test('snap and minute helpers', () => {
  assert.equal(snap(7), 0); assert.equal(snap(8), 15); assert.equal(snap(52), 45); assert.equal(snap(53), 60);
  const ms = Date.UTC(2026, 8, 14, 7, 45); // 09:45 Madrid
  assert.equal(minutesIntoDay(ms, 'Europe/Madrid'), 585);
  assert.equal(atMinutes('2026-09-14', 585, 'Europe/Madrid'), ms);
});
