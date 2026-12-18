import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.js';

const S = { ...c.DEFAULT_SETTINGS, remindersEnabled: true, idleEnabled: true, idleMinutes: 5, stopAtDayEnd: true };
const running = (startIso) => ({ id: 1, start: startIso, stop: null, duration: -1 });

test('the recovery picker offers active projects from the saved workspace', () => {
  const projects = [
    { id: 1, workspace_id: 7, name: 'Client A' },
    { id: 2, workspace_id: 12, name: 'Client B' },
    { id: 3, workspace_id: 12, name: 'Client archive', active: false },
    { id: 4, workspace_id: 12, name: 'Client template', template: true },
    { id: 5, workspace_id: 12, name: 'Internal' },
    { id: 6, name: 'Client without workspace' },
  ];
  assert.deepEqual(c.filterPickerProjects(projects, ' CLIENT ', '12').map((p) => p.id), [2]);
  assert.deepEqual(c.filterPickerProjects(projects, 'client').map((p) => p.id), [1, 2, 6]);
  assert.deepEqual(c.filterPickerProjects(projects, 'client', 99), []);
  assert.deepEqual(c.filterPickerProjects(projects, 'client', 99, true).map((p) => p.id), [1, 2]);
  assert.deepEqual(c.filterPickerProjects(projects, 'Client A', 12, true), []);
});

test('formatDuration', () => {
  assert.equal(c.formatDuration(0), '0:00:00');
  assert.equal(c.formatDuration(65), '0:01:05');
  assert.equal(c.formatDuration(3725), '1:02:05');
  assert.equal(c.formatDuration(360000), '100:00:00');
  assert.equal(c.formatDuration(-5), '0:00:00');
  assert.equal(c.formatDuration('x'), '0:00:00');
});

test('formatBadge', () => {
  assert.equal(c.formatBadge(65 * 60), '1:05');
  assert.equal(c.formatBadge(5 * 60 + 59), '0:05');
  assert.equal(c.formatBadge(0), '0:00');
});

test('entrySeconds / totalSeconds handle running entries', () => {
  const now = Date.parse('2026-10-22T10:00:00Z');
  assert.equal(c.entrySeconds(running('2026-10-22T09:00:00Z'), now), 3600);
  assert.equal(c.entrySeconds({ duration: 120 }, now), 120);
  assert.equal(c.entrySeconds(running('2026-10-22T11:00:00Z'), now), 0);
  assert.equal(c.totalSeconds([{ duration: 60 }, running('2026-10-22T09:59:00Z')], now), 120);
  assert.equal(c.isRunning(running('2026-10-22T09:00:00Z')), true);
  assert.equal(c.isRunning({ duration: 5, stop: '2026-10-22T09:00:00Z' }), false);
});

test('buildClickUpDescription', () => {
  assert.equal(c.buildClickUpDescription('86abc', 'Fix  the\n login'), '[86abc] Fix the login');
  assert.equal(c.buildClickUpDescription('86abc', ''), '[86abc]');
  assert.equal(c.buildClickUpDescription('', 'Only title'), 'Only title');
});

test('extractClickUpTaskId', () => {
  assert.equal(c.extractClickUpTaskId('https://app.clickup.com/t/86abc'), '86abc');
  assert.equal(c.extractClickUpTaskId('https://app.clickup.com/t/9012345/ABC-123'), 'ABC-123');
  assert.equal(c.extractClickUpTaskId('https://app.clickup.com/9012345/v/l/6-1-1?p=86xyz'), '86xyz');
  assert.equal(c.extractClickUpTaskId('https://app.clickup.com/9012345/home'), null);
  assert.equal(c.extractClickUpTaskId('not a url'), null);
});

test('entryMatchesTask', () => {
  assert.equal(c.entryMatchesTask({ description: '[86abc] Fix' }, '86abc'), true);
  assert.equal(c.entryMatchesTask({ description: '[86abcd] Fix' }, '86abc'), false);
  assert.equal(c.entryMatchesTask(null, '86abc'), false);
});

test('matchProject is case-insensitive, most specific context first, ignores archived', () => {
  const projects = [
    { id: 1, name: 'Acme Apps', active: true },
    { id: 2, name: 'internal', active: true },
    { id: 3, name: 'Old', active: false },
  ];
  assert.equal(c.matchProject(['Sprint list', 'ACME apps', 'Internal'], projects).id, 1);
  assert.equal(c.matchProject(['  Internal  '], projects).id, 2);
  assert.equal(c.matchProject(['Old'], projects), null);
  assert.equal(c.matchProject([], projects), null);
  assert.equal(c.pickProjectForTask(['Nope'], projects, 99), 99);
  assert.equal(c.pickProjectForTask(['internal'], projects, 99), 2);
  assert.equal(c.pickProjectForTask(['Nope'], projects, null), null);
});

test('inReminderWindow respects weekdays and from/to', () => {
  const mon10 = new Date(2026, 9, 19, 10, 0); // Mon 19 Oct 2026
  const mon8 = new Date(2026, 9, 19, 8, 59);
  const mon17 = new Date(2026, 9, 19, 17, 0);
  const sat10 = new Date(2026, 9, 24, 10, 0);
  assert.equal(c.inReminderWindow(mon10, S), true);
  assert.equal(c.inReminderWindow(mon8, S), false);
  assert.equal(c.inReminderWindow(mon17, S), false);
  assert.equal(c.inReminderWindow(sat10, S), false);
  assert.equal(c.isoWeekday(new Date(2026, 9, 25)), 7);
});

test('shouldRemind', () => {
  const now = new Date(2026, 9, 19, 10, 0);
  const base = { now, settings: S, hasRunning: false, lastReminderMs: null };
  assert.equal(c.shouldRemind(base), true);
  assert.equal(c.shouldRemind({ ...base, hasRunning: true }), false);
  assert.equal(c.shouldRemind({ ...base, settings: { ...S, remindersEnabled: false } }), false);
  assert.equal(c.shouldRemind({ ...base, lastReminderMs: now.getTime() - 30 * 60000 }), false);
  assert.equal(c.shouldRemind({ ...base, lastReminderMs: now.getTime() - 60 * 60000 }), true);
});

test('nextReminderTime', () => {
  const t1 = c.nextReminderTime(new Date(2026, 9, 19, 9, 10), S);
  assert.deepEqual([t1.getDate(), t1.getHours(), t1.getMinutes()], [19, 10, 0]);
  const t2 = c.nextReminderTime(new Date(2026, 9, 19, 16, 30), S); // after last slot 16:00 -> next day
  assert.deepEqual([t2.getDate(), t2.getHours()], [20, 9]);
  const t3 = c.nextReminderTime(new Date(2026, 9, 23, 17, 30), S); // Fri evening -> Monday
  assert.deepEqual([t3.getDate(), t3.getHours()], [26, 9]);
  assert.equal(c.nextReminderTime(new Date(2026, 9, 19), { ...S, remindersWeekdays: [] }), null);
  const t4 = c.nextReminderTime(new Date(2026, 9, 19, 9, 0), { ...S, remindersInterval: 30 });
  assert.deepEqual([t4.getHours(), t4.getMinutes()], [9, 0]);
});

test('shouldStopAtDayEnd', () => {
  const entry = running(new Date(2026, 9, 19, 14, 0).toISOString());
  const at = (h, m = 0) => new Date(2026, 9, 19, h, m);
  assert.equal(c.shouldStopAtDayEnd({ now: at(16, 59), settings: S, entry }), false);
  assert.equal(c.shouldStopAtDayEnd({ now: at(17, 0), settings: S, entry }), true);
  assert.equal(c.shouldStopAtDayEnd({ now: at(17, 1), settings: S, entry, lastStopDay: '2026-10-19' }), false);
  assert.equal(c.shouldStopAtDayEnd({ now: at(18), settings: { ...S, stopAtDayEnd: false }, entry }), false);
  assert.equal(c.shouldStopAtDayEnd({ now: at(18), settings: S, entry: null }), false);
  // a timer started after day end is the user's own choice; leave it alone
  assert.equal(c.shouldStopAtDayEnd({ now: at(18), settings: S, entry: running(at(17, 30).toISOString()) }), false);
  assert.equal(c.dayKey(at(9)), '2026-10-19');
});

test('dayEndStopTime clamps between start and now', () => {
  const entry = running(new Date(2026, 9, 19, 14, 0).toISOString());
  const stop = c.dayEndStopTime(new Date(2026, 9, 19, 17, 40), S, entry);
  assert.deepEqual([stop.getHours(), stop.getMinutes()], [17, 0]);
  const early = c.dayEndStopTime(new Date(2026, 9, 19, 16, 0), S, entry);
  assert.equal(early.getHours(), 16);
});

test('decideIdle: idle then back prompts when entry started before idle began', () => {
  const entry = running('2026-10-22T09:00:00Z');
  const t0 = Date.parse('2026-10-22T10:00:00Z');
  const a = c.decideIdle({ state: 'idle', nowMs: t0, prev: { idleSince: null }, entry, settings: S });
  assert.equal(a.idleSince, t0 - 5 * 60000);
  assert.equal(a.prompt, false);
  const back = c.decideIdle({ state: 'active', nowMs: t0 + 20 * 60000, prev: { idleSince: a.idleSince }, entry, settings: S });
  assert.equal(back.prompt, true);
  assert.equal(back.idleSince, null);
  assert.equal(back.idleSeconds, 25 * 60);
});

test('decideIdle: locked starts now; no timer, disabled, or brief idle do not prompt', () => {
  const entry = running('2026-10-22T09:00:00Z');
  const t0 = Date.parse('2026-10-22T10:00:00Z');
  assert.equal(c.decideIdle({ state: 'locked', nowMs: t0, prev: {}, entry, settings: S }).idleSince, t0);
  assert.equal(c.decideIdle({ state: 'idle', nowMs: t0, prev: {}, entry: null, settings: S }).idleSince, null);
  assert.equal(c.decideIdle({ state: 'idle', nowMs: t0, prev: {}, entry, settings: { ...S, idleEnabled: false } }).idleSince, null);
  assert.equal(c.decideIdle({ state: 'active', nowMs: t0 + 30000, prev: { idleSince: t0 }, entry, settings: S }).prompt, false);
  // idle->locked keeps the earlier idle start
  assert.equal(c.decideIdle({ state: 'locked', nowMs: t0 + 1000, prev: { idleSince: t0 }, entry, settings: S }).idleSince, t0);
  // timer started during idle (e.g. other device) -> no prompt
  assert.equal(c.decideIdle({ state: 'active', nowMs: t0 + 600000, prev: { idleSince: t0 }, entry: running(new Date(t0 + 1000).toISOString()), settings: S }).prompt, false);
});

test('suggestions: unique, case-insensitive, excludes exact', () => {
  const entries = [
    { description: 'Write report' }, { description: 'write report' }, { description: 'Weekly review' },
    { description: '' }, { description: 'Review PR' },
  ];
  assert.deepEqual(c.filterSuggestions(entries, 'review').map((e) => e.description), ['Weekly review', 'Review PR']);
  assert.deepEqual(c.filterSuggestions(entries, 'write report'), []);
  assert.deepEqual(c.filterSuggestions(entries, ''), []);
});

test('normalizeServerUrl / parseHHMM', () => {
  assert.equal(c.normalizeServerUrl(' http://localhost:8765// '), 'http://localhost:8765');
  assert.equal(c.parseHHMM('09:30'), 570);
  assert.equal(c.parseHHMM('bad', 5), 5);
});
