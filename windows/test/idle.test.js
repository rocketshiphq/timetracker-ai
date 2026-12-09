'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { IdleDetector, SleepBehavior, IdleAction, planIdle } = require('../src/core/idle');

const MIN = 60000;
const T0 = Date.parse('2026-10-22T09:00:00Z');
const at = (m) => T0 + m * MIN;

test('inactivity: reports once input returns after the threshold', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  assert.equal(d.tick(at(1), 10, T0), null);
  assert.equal(d.tick(at(10), 8 * 60, T0), null); // idle since minute 2, not back yet
  assert.ok(d.isAway);
  const ev = d.tick(at(12), 3, T0);
  assert.equal(ev.type, 'returned');
  assert.equal(ev.period.reason, 'inactivity');
  assert.equal(ev.period.start, at(2));
  assert.equal(ev.period.end, at(12) - 3000);
  assert.equal(d.tick(at(13), 2, T0), null);
});

test('inactivity below threshold is ignored', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  d.tick(at(5), 4 * 60, T0);
  assert.equal(d.tick(at(6), 1, T0), null);
});

test('idle before the timer started does not count', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  const start = at(8);
  d.tick(at(9), 9 * 60, start); // idle since minute 0, timer started minute 8
  assert.equal(d.tick(at(10), 1, start), null); // only ~2 minutes of idle after the start
});

test('no timer: nothing reported and candidate cleared', () => {
  const d = new IdleDetector();
  assert.equal(d.tick(at(30), 1800, null), null);
  assert.equal(d.tick(at(31), 1, null), null);
});

test('disabled detector reports nothing', () => {
  const d = new IdleDetector({ enabled: false });
  d.tick(at(30), 1800, T0);
  assert.equal(d.tick(at(31), 1, T0), null);
});

test('sleep (treatAsIdle) reports on wake', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  assert.equal(d.willSleep(at(10), true), null);
  const ev = d.didWake(at(60), T0);
  assert.equal(ev.period.reason, 'sleep');
  assert.equal(ev.period.start, at(10));
  assert.equal(ev.period.minutes, 50);
});

test('short sleep under threshold is ignored', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  d.willSleep(at(10), true);
  assert.equal(d.didWake(at(12), T0), null);
});

test('stopAtSleep stops the timer at sleep time (or at earlier idle start)', () => {
  const d = new IdleDetector({ sleepBehavior: SleepBehavior.STOP_AT_SLEEP });
  assert.deepEqual(d.willSleep(at(10), true), { type: 'stopTimer', at: at(10) });
  assert.equal(d.didWake(at(40), T0), null);
  const d2 = new IdleDetector({ sleepBehavior: SleepBehavior.STOP_AT_SLEEP, thresholdMinutes: 5 });
  d2.tick(at(9), 8 * 60, T0); // idle since minute 1
  assert.deepEqual(d2.willSleep(at(9), true), { type: 'stopTimer', at: at(1) });
});

test('sleep ignored when behaviour is ignore', () => {
  const d = new IdleDetector({ sleepBehavior: SleepBehavior.IGNORE });
  d.willSleep(at(10), true);
  assert.equal(d.didWake(at(90), T0), null);
});

test('screen lock reports on unlock; ignore drops it', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  d.screenLocked(at(10));
  const ev = d.screenUnlocked(at(30), T0);
  assert.equal(ev.period.reason, 'screenLock');
  assert.equal(ev.period.start, at(10));
  const d2 = new IdleDetector({ sleepBehavior: SleepBehavior.IGNORE });
  d2.screenLocked(at(10));
  assert.equal(d2.screenUnlocked(at(30), T0), null);
});

test('sleep while locked reports once, at unlock, with the earliest start', () => {
  const d = new IdleDetector({ thresholdMinutes: 5 });
  d.screenLocked(at(10));
  d.willSleep(at(12), true);
  assert.equal(d.didWake(at(50), T0), null);       // still locked
  assert.equal(d.screenUnlocked(at(51), T0).period.start, at(10));
});

test('no input events fire while locked', () => {
  const d = new IdleDetector();
  d.screenLocked(at(1));
  assert.equal(d.tick(at(20), 1000, T0), null);
});

const entry = { id: 42, workspace_id: 7, description: 'Design', project_id: 3, task_id: null, tag_ids: [9], billable: true, start: new Date(at(0)).toISOString() };
const period = { start: at(20), end: at(50), reason: 'inactivity', seconds: 1800, minutes: 30 };

test('plan keep = nothing', () => assert.deepEqual(planIdle(IdleAction.KEEP, entry, period, at(50)), []));

test('plan discard stops at idle start', () => {
  assert.deepEqual(planIdle(IdleAction.DISCARD, entry, period, at(50)), [{ op: 'stop', id: 42, at: at(20) }]);
});

test('plan discard when idle began before entry start deletes the entry', () => {
  const p = { ...period, start: at(0) };
  assert.deepEqual(planIdle(IdleAction.DISCARD, entry, p, at(50)), [{ op: 'delete', id: 42 }]);
});

test('plan discard and continue stops then starts a copy now', () => {
  const ops = planIdle(IdleAction.DISCARD_AND_CONTINUE, entry, period, at(50));
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[0], { op: 'stop', id: 42, at: at(20) });
  assert.equal(ops[1].op, 'create');
  assert.equal(ops[1].entry.start, at(50));
  assert.equal(ops[1].entry.stop, null);
  assert.equal(ops[1].entry.project_id, 3);
  assert.deepEqual(ops[1].entry.tag_ids, [9]);
});

test('plan new entry for idle time creates "- Idle" entry plus continuation', () => {
  const ops = planIdle(IdleAction.START_NEW_ENTRY, entry, period, at(50));
  assert.equal(ops.length, 3);
  assert.equal(ops[1].entry.description, 'Design - Idle');
  assert.equal(ops[1].entry.start, at(20));
  assert.equal(ops[1].entry.stop, at(50));
  assert.equal(ops[2].entry.description, 'Design');
  assert.equal(ops[2].entry.stop, null);
  const blank = planIdle(IdleAction.START_NEW_ENTRY, { ...entry, description: '' }, period, at(50));
  assert.equal(blank[1].entry.description, 'Idle');
});
