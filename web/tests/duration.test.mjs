import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, parseDuration, formatHM, elapsedSeconds } from '../js/duration.js';

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0:00:00');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatDuration(5400, 'classic'), '1:30');
  assert.equal(formatDuration(5400, 'decimal'), '1.50 h');
  assert.equal(formatDuration(5400, 'short'), '1h 30m');
  assert.equal(formatDuration(7200, 'short'), '2h');
  assert.equal(formatDuration(45, 'short'), '45s');
  assert.equal(formatDuration(-5), '0:00:00');
  assert.equal(formatHM(36000), '10:00');
});
test('parseDuration units', () => {
  assert.equal(parseDuration('1h 30m'), 5400);
  assert.equal(parseDuration('1h30'), 5400);
  assert.equal(parseDuration('90m'), 5400);
  assert.equal(parseDuration('45s'), 45);
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseDuration('1h 5m 3s'), 3903);
  assert.equal(parseDuration('1.5h'), 5400);
});
test('parseDuration clock and decimal forms', () => {
  assert.equal(parseDuration('1:30'), 5400);
  assert.equal(parseDuration('1:30:15'), 5415);
  assert.equal(parseDuration('0:45'), 2700);
  assert.equal(parseDuration('1.5'), 5400);
  assert.equal(parseDuration('1,5'), 5400);
  assert.equal(parseDuration('90'), 5400);
});
test('parseDuration rejects junk', () => {
  for (const bad of ['', '  ', 'abc', '1:75', '1h x', null, undefined]) assert.equal(parseDuration(bad), null, String(bad));
});
test('elapsed', () => { assert.equal(elapsedSeconds(1000, 6500), 5); assert.equal(elapsedSeconds(5000, 1000), 0); });
