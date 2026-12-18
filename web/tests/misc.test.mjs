import test from 'node:test';
import assert from 'node:assert/strict';
import { reminderBanner, shouldNotify, leaveDatesWith } from '../js/reminders.js';
import { mapShortcut, nextView } from '../js/shortcuts.js';
import { idleStart, planIdleChoice } from '../js/idle.js';
import { newPomodoro, remainingMs, isPhaseOver, nextPhase, formatRemaining } from '../js/pomodoro.js';
import { groupByDay, suggestDescriptions, triggerToken, quickSearch, validateRange, secondsOf } from '../js/entries.js';

test('reminder banner states', () => {
  assert.equal(reminderBanner({ state: 'ok' }), null);
  assert.equal(reminderBanner({ state: 'on_leave' }), null);
  const due = reminderBanner({ state: 'due', date: '2026-09-14', hours: 2, deadline: '2026-09-15T10:00:00Z', deadline_label: '12 PM CET', consequence: 'half day of leave', half_day_threshold_hours: 3.5 });
  assert.equal(due.title, 'A quick time check for 14 September');
  assert.equal(due.text, 'You’ve logged 2 hours for Monday. If there’s more time to add, please enter it by noon CET on Tuesday.');
  assert.match(due.leave, /already logged leave or asked your lead for an exception/);
  const od = reminderBanner({ state: 'overdue', date: '2026-09-14', hours: 0, deadline_label: '2 PM IST' });
  assert.match(od.leave, /took the whole day off, record a full day/);
  assert.match(od.leave, /asked your lead for an exception/);
  assert.doesNotMatch(od.text, /by 2 PM/);
  assert.match(reminderBanner({ state: 'overdue', hours: 3.5, logged_seconds: 12599 }).text, /3:29:59/);
});
test('notification schedule', () => {
  const prefs = { reminder_enabled: true, reminder_interval_minutes: 60, reminder_from: '09:00', reminder_to: '17:00', reminder_weekdays: [1, 2, 3, 4, 5] };
  const mon10 = Date.UTC(2026, 8, 14, 8, 0); // 10:00 Madrid Monday
  const base = { prefs, nowMs: mon10, tz: 'Europe/Madrid', running: false, lastNotifiedMs: 0 };
  assert.equal(shouldNotify(base), true);
  assert.equal(shouldNotify({ ...base, running: true }), false);
  assert.equal(shouldNotify({ ...base, lastNotifiedMs: mon10 - 30 * 60000 }), false);
  assert.equal(shouldNotify({ ...base, lastNotifiedMs: mon10 - 61 * 60000 }), true);
  assert.equal(shouldNotify({ ...base, nowMs: Date.UTC(2026, 8, 14, 5, 0) }), false, 'before 09:00');
  assert.equal(shouldNotify({ ...base, nowMs: Date.UTC(2026, 8, 14, 16, 0) }), false, 'after 17:00');
  assert.equal(shouldNotify({ ...base, nowMs: Date.UTC(2026, 8, 19, 8, 0) }), false, 'Saturday');
  assert.equal(shouldNotify({ ...base, prefs: { ...prefs, reminder_enabled: false } }), false);
  assert.equal(shouldNotify({ ...base, prefs: { ...prefs, reminder_weekdays: [7] }, nowMs: Date.UTC(2026, 8, 20, 8, 0) }), true, 'Sunday as 7');
  assert.deepEqual(leaveDatesWith(['2026-09-15'], '2026-09-14', true), ['2026-09-14', '2026-09-15']);
  assert.deepEqual(leaveDatesWith(['2026-09-15'], '2026-09-15', false), []);
});
test('shortcut mapping', () => {
  const ev = (key, extra = {}) => ({ key, target: { tagName: 'BODY' }, ...extra });
  assert.deepEqual(mapShortcut(ev('n')), { action: 'new' });
  assert.deepEqual(mapShortcut(ev('3')), { action: 'favorite', index: 2 });
  assert.equal(mapShortcut(ev('0')), null);
  assert.equal(mapShortcut(ev('n', { target: { tagName: 'INPUT' } })), null, 'typing in a field');
  assert.equal(mapShortcut(ev('n', { target: { tagName: 'DIV', isContentEditable: true } })), null);
  assert.equal(mapShortcut(ev('n'), { enabled: false }), null);
  assert.equal(mapShortcut(ev('n'), { dialogOpen: true }), null);
  assert.deepEqual(mapShortcut(ev('k', { metaKey: true }), { enabled: false }), { action: 'quicksearch' });
  assert.deepEqual(mapShortcut(ev('K', { ctrlKey: true, target: { tagName: 'INPUT' } })), { action: 'quicksearch' });
  assert.equal(mapShortcut(ev('s', { metaKey: true })), null, 'browser combos are left alone');
  assert.deepEqual(mapShortcut(ev('?', { shiftKey: true })), { action: 'help' });
  assert.equal(nextView('list'), 'week'); assert.equal(nextView('week'), 'day'); assert.equal(nextView('day'), 'list');
});
test('idle logic', () => {
  assert.equal(idleStart({ lastInputMs: 1000, nowMs: 1000 + 4 * 60000, idleMinutes: 5 }), null);
  assert.equal(idleStart({ lastInputMs: 1000, nowMs: 1000 + 5 * 60000, idleMinutes: 5 }), 1000);
  const c = { idleStartMs: 100, nowMs: 900 };
  assert.deepEqual(planIdleChoice('keep', c), []);
  assert.deepEqual(planIdleChoice('discard', c), [{ op: 'stop', at: 100 }]);
  assert.deepEqual(planIdleChoice('discard_continue', c), [{ op: 'stop', at: 100 }, { op: 'start_copy', at: 900 }]);
  assert.deepEqual(planIdleChoice('discard_continue', { ...c, needsProject: true }), [
    { op: 'assign_project' }, { op: 'stop', at: 100 }, { op: 'start_copy', at: 900 },
  ]);
  assert.deepEqual(planIdleChoice('add_entry', c), [{ op: 'split', at: 100 }, { op: 'stop', at: 900, target: 'second' }]);
});
test('pomodoro', () => {
  const p = newPomodoro({ pomodoro_focus_minutes: 25, pomodoro_break_minutes: 5 }, 0);
  assert.equal(remainingMs(p, 60000), 24 * 60000);
  assert.equal(isPhaseOver(p, 25 * 60000), true); assert.equal(isPhaseOver(p, 25 * 60000 - 1), false);
  const b = nextPhase(p, 25 * 60000);
  assert.equal(b.phase, 'break'); assert.equal(b.cycles, 1); assert.equal(remainingMs(b, 25 * 60000), 5 * 60000);
  assert.equal(nextPhase(b, 0).phase, 'focus');
  assert.equal(formatRemaining(61000), '01:01'); assert.equal(formatRemaining(0), '00:00');
});
const E = (id, start, stop, extra = {}) => ({ id, start, stop, duration: stop ? (Date.parse(stop) - Date.parse(start)) / 1000 : -1, description: '', ...extra });
test('group by day with totals', () => {
  const g = groupByDay([
    E(1, '2026-09-14T07:00:00Z', '2026-09-14T09:00:00Z'), E(2, '2026-09-14T10:00:00Z', '2026-09-14T10:30:00Z'), E(3, '2026-09-15T07:00:00Z', '2026-09-15T08:00:00Z'),
    E(4, '2026-09-14T22:30:00Z', '2026-09-14T23:00:00Z'),
  ], 'Europe/Madrid');
  assert.deepEqual(g.map((d) => d.key), ['2026-09-15', '2026-09-14']);
  assert.equal(g[0].slices.length, 2, '22:30Z is already the 15th in Madrid');
  assert.equal(g[1].seconds, 9000);
});
test('local day slices preserve entry identity and clip at the loaded week or DST boundaries', () => {
  const overnight = E(7, '2026-11-15T17:30:00Z', '2026-11-15T20:00:00Z');
  const exactMidnight = E(8, '2026-11-15T18:00:00Z', '2026-11-15T18:30:00Z');
  const g = groupByDay([overnight, exactMidnight], 'Asia/Kolkata', 0, '2026-11-16', '2026-11-22');
  assert.deepEqual(g.map((d) => [d.key, d.seconds]), [['2026-11-16', 5400]]);
  assert.equal(g[0].slices[0].entry, overnight);
  assert.equal(g[0].slices[0].start, Date.parse('2026-11-15T18:30:00Z'));

  const running = E(9, '2026-10-24T21:00:00Z', null);
  const slices = groupByDay([running], 'Europe/Madrid', Date.parse('2026-10-26T00:00:00Z'));
  assert.deepEqual(slices.map((d) => [d.key, d.seconds]), [['2026-10-26', 3600], ['2026-10-25', 90000], ['2026-10-24', 3600]]);
  assert.ok(slices.every((d) => d.slices[0].entry === running));
});
test('running entry seconds use now', () => {
  assert.equal(secondsOf(E(1, '2026-09-14T07:00:00Z', null), Date.parse('2026-09-14T07:10:00Z')), 600);
});
test('description suggestions and tokens', () => {
  const es = [E(1, '2026-09-14T07:00:00Z', '2026-09-14T08:00:00Z', { description: 'Write docs', project_id: 5 }), E(2, '2026-09-15T07:00:00Z', '2026-09-15T08:00:00Z', { description: 'Write docs', project_id: 5 }), E(3, '2026-09-13T07:00:00Z', '2026-09-13T08:00:00Z', { description: 'Weekly sync' })];
  assert.equal(suggestDescriptions(es, 'wr').length, 1);
  assert.equal(suggestDescriptions(es, 'W').length, 2);
  assert.equal(suggestDescriptions(es, 'W')[0].id, 2, 'most recent first');
  assert.deepEqual(triggerToken('fix bug @acm'), { kind: 'project', query: 'acm', index: 8 });
  assert.deepEqual(triggerToken('#'), { kind: 'tag', query: '', index: 0 });
  assert.equal(triggerToken('email me@x.com'), null);
  assert.equal(triggerToken('plain'), null);
});
test('quick search', () => {
  const r = quickSearch('acme', { entries: [E(1, '2026-09-14T07:00:00Z', '2026-09-14T08:00:00Z', { description: 'Acme report' })], projects: [{ id: 9, name: 'Acme Apps' }], actions: [{ label: 'Stop timer' }] });
  assert.deepEqual(r.map((x) => x.type), ['project', 'entry']);
  assert.equal(quickSearch('', { actions: [{ label: 'Stop timer' }, { label: 'Go to Reports' }] }).length, 2);
  assert.equal(quickSearch('stop', { actions: [{ label: 'Stop timer' }, { label: 'Go to Reports' }] }).length, 1);
});
test('validateRange', () => {
  const now = Date.parse('2026-09-14T10:00:00Z');
  assert.match(validateRange(NaN, null), /start/);
  assert.match(validateRange(1000, 1000), /after/);
  assert.match(validateRange(2000, 1000), /after/);
  assert.equal(validateRange(1000, 2000), null);
  assert.match(validateRange(now + 3600000, null, { allowFuture: false, now }), /future/);
  assert.equal(validateRange(now + 3600000, now + 7200000, { now }), null);
});
