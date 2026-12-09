import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePeriod, detectPeriod, shiftRange, weekWindow, validRange, isDayKey, rangeDays } from '../js/reports/ranges.js';

test('week ranges honour first day of week', () => {
  assert.deepEqual(resolvePeriod('this_week', '2026-10-22', 1), { from: '2026-10-19', to: '2026-10-25' });
  assert.deepEqual(resolvePeriod('this_week', '2026-10-22', 0), { from: '2026-10-18', to: '2026-10-24' });
  assert.deepEqual(resolvePeriod('last_week', '2026-10-22', 1), { from: '2026-10-12', to: '2026-10-18' });
  assert.deepEqual(resolvePeriod('this_week', '2026-10-25', 1), { from: '2026-10-19', to: '2026-10-25' });
  assert.deepEqual(resolvePeriod('this_week', '2026-10-26', 1), { from: '2026-10-26', to: '2026-11-01' });
});
test('month ranges incl. leap years and January', () => {
  assert.deepEqual(resolvePeriod('this_month', '2028-02-10'), { from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(resolvePeriod('this_month', '2026-02-10'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(resolvePeriod('last_month', '2026-01-05'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(resolvePeriod('last_month', '2026-10-22'), { from: '2026-09-01', to: '2026-09-30' });
  assert.deepEqual(resolvePeriod('this_year', '2026-10-22'), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(resolvePeriod('custom', '2026-10-22'), null);
});
test('detectPeriod', () => {
  assert.equal(detectPeriod('2026-10-19', '2026-10-25', '2026-10-22'), 'this_week');
  assert.equal(detectPeriod('2026-09-14', '2026-09-20', '2026-10-22'), 'custom');
});
test('shiftRange moves by length or whole month', () => {
  assert.deepEqual(shiftRange('2026-09-14', '2026-09-20', 1), { from: '2026-09-21', to: '2026-09-27' });
  assert.deepEqual(shiftRange('2026-09-14', '2026-09-20', -1), { from: '2026-09-07', to: '2026-09-13' });
  assert.deepEqual(shiftRange('2026-03-01', '2026-03-31', -1), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(shiftRange('2026-12-01', '2026-12-31', 1), { from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(shiftRange('2026-01-01', '2026-01-31', -1), { from: '2025-12-01', to: '2025-12-31' });
});
test('weekWindow and validation', () => {
  assert.deepEqual(weekWindow('2026-09-17', 1), { from: '2026-09-14', to: '2026-09-20' });
  assert.deepEqual(weekWindow('2026-09-17', 0), { from: '2026-09-13', to: '2026-09-19' });
  assert.ok(validRange('2026-09-14', '2026-09-14'));
  assert.ok(!validRange('2026-09-15', '2026-09-14'));
  assert.ok(!isDayKey('2026-02-30'));
  assert.ok(!isDayKey('x'));
  assert.equal(rangeDays('2026-09-14', '2026-09-20'), 7);
});
