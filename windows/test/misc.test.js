'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PomodoroMachine, Phase, Effect } = require('../src/core/pomodoro');
const { SSEParser } = require('../src/core/sse');
const { parseConnectUrl, connectUrlFromArgv } = require('../src/core/connect');
const { normalizeBase, basicAuth, ApiClient } = require('../src/core/api');
const { OfflineQueue } = require('../src/core/queue');
const E = require('../src/core/entries');

const MIN = 60000;

test('pomodoro: focus -> break -> awaiting focus', () => {
  const p = new PomodoroMachine({ focusMinutes: 25, breakMinutes: 5 });
  assert.deepEqual(p.start(0), [Effect.START_FOCUS_ENTRY]);
  assert.deepEqual(p.tick(24 * MIN), []);
  assert.equal(p.remaining(20 * MIN), 5 * MIN);
  assert.deepEqual(p.tick(25 * MIN), [Effect.PLAY_SOUND, Effect.NOTIFY_FOCUS_COMPLETE, Effect.STOP_ENTRY]);
  assert.equal(p.phase, Phase.ON_BREAK);
  assert.equal(p.completedFocus, 1);
  assert.deepEqual(p.tick(30 * MIN), [Effect.PLAY_SOUND, Effect.NOTIFY_BREAK_COMPLETE]);
  assert.equal(p.phase, Phase.AWAITING_FOCUS);
  assert.deepEqual(p.advance(31 * MIN), [Effect.START_FOCUS_ENTRY]);
});

test('pomodoro: trackBreaks, auto-start focus, manual stop', () => {
  const p = new PomodoroMachine({ focusMinutes: 1, breakMinutes: 1, trackBreaks: true, autoStartFocus: true });
  p.start(0, true);
  assert.deepEqual(p.tick(MIN), [Effect.PLAY_SOUND, Effect.NOTIFY_FOCUS_COMPLETE, Effect.STOP_ENTRY, Effect.START_BREAK_ENTRY]);
  assert.deepEqual(p.tick(2 * MIN), [Effect.PLAY_SOUND, Effect.NOTIFY_BREAK_COMPLETE, Effect.STOP_ENTRY, Effect.START_FOCUS_ENTRY]);
  assert.equal(p.phase, Phase.FOCUS);
  assert.deepEqual(p.stop(), [Effect.STOP_ENTRY]);
  assert.equal(p.phase, Phase.IDLE);
  assert.deepEqual(p.stop(), []);
});

test('pomodoro: skip focus into break without auto-start', () => {
  const p = new PomodoroMachine({ autoStartBreak: false });
  p.start(0);
  assert.deepEqual(p.tick(25 * MIN).includes(Effect.STOP_ENTRY), true);
  assert.equal(p.phase, Phase.AWAITING_BREAK);
  assert.deepEqual(p.advance(26 * MIN), []);
  assert.equal(p.phase, Phase.ON_BREAK);
});

test('SSE parser handles chunk boundaries, comments and ids', () => {
  const p = new SSEParser();
  assert.deepEqual(p.push(': keep-alive\n\nevent: time_entries\nid: 12.5\nda'), []);
  const evs = p.push('ta: [{"id":1}]\n\nevent: ping\ndata: x\r\n\r\n');
  assert.equal(evs.length, 2);
  assert.deepEqual(evs[0], { name: 'time_entries', data: '[{"id":1}]', id: '12.5' });
  assert.equal(evs[1].name, 'ping');
  assert.equal(evs[1].data, 'x');
});

test('connect URL parsing', () => {
  assert.deepEqual(parseConnectUrl('timetracker://connect?token=abc&base=https%3A%2F%2Fapi.example.com%2F'), { action: 'connect', token: 'abc', base: 'https://api.example.com' });
  assert.deepEqual(parseConnectUrl('timetracker://connect?token=abc&base=http://127.0.0.1:8811'), { action: 'connect', token: 'abc', base: 'http://127.0.0.1:8811' });
  assert.equal(parseConnectUrl('timetracker://connect?token=abc'), null);
  assert.equal(parseConnectUrl('timetracker://connect?token=abc&base=http://evil.example.com'), null); // plain http only for localhost
  assert.equal(parseConnectUrl('https://x'), null);
  assert.deepEqual(parseConnectUrl('timetracker://show'), { action: 'show' });
  assert.equal(connectUrlFromArgv(['app.exe', '--flag', 'timetracker://connect?token=a&base=b']), 'timetracker://connect?token=a&base=b');
  assert.equal(connectUrlFromArgv(['app.exe']), null);
});

test('base URL normalisation and basic auth', () => {
  assert.equal(normalizeBase('timetracker-api.example.com/'), 'https://timetracker-api.example.com');
  assert.throws(() => normalizeBase('http://example.com'));
  assert.throws(() => normalizeBase(''));
  assert.equal(basicAuth('tok'), 'Basic ' + Buffer.from('tok:api_token').toString('base64'));
});

test('ApiClient: sends _base on PUT, maps 403 to unauthorized, network errors to transient', async () => {
  const seen = [];
  const mk = (resp) => new ApiClient({ baseURL: 'https://h', token: 't', fetchImpl: async (url, init) => { seen.push({ url, init }); if (resp instanceof Error) throw resp; return resp; } });
  const ok = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
  await mk(ok({ id: 1 })).updateEntry(7, 9, { description: 'n' }, { description: 'o' });
  const sent = JSON.parse(seen[0].init.body);
  assert.equal(seen[0].init.method, 'PUT');
  assert.deepEqual(sent._base, { description: 'o' });
  assert.equal(sent.description, 'n');
  assert.equal(seen[0].init.headers.Authorization, basicAuth('t'));
  await assert.rejects(mk(ok('Incorrect username and/or password', 403)).session(), (e) => e.isUnauthorized);
  await assert.rejects(mk(new Error('fetch failed')).session(), (e) => e.isTransient);
  await assert.rejects(mk(ok('bad', 400)).session(), (e) => !e.isTransient && e.status === 400);
  await assert.rejects(mk(ok({ detail: 'Not recorded. Choose a project and try again.' }, 400)).session(),
    { message: 'Server error 400: Not recorded. Choose a project and try again.' });
  await mk(ok({ id: 2 })).createEntry({ workspace_id: 7, description: 'd', start: '2026-10-22T09:00:00Z', stop: null });
  assert.equal(JSON.parse(seen.at(-1).init.body).duration, -1);
});

test('a create with a lost response retries the same scoped request after relaunch', async () => {
  const requests = [];
  const api = new ApiClient({ baseURL: 'https://tracker.example.com', token: 'test',
    fetchImpl: async (target, options) => {
      requests.push([target, options.body]);
      if (requests.length === 1) throw new Error('response lost');
      if (options.method === 'POST') return Response.json({ id: 64, workspace_id: 7, user_id: 22 });
      return Response.json({ id: 64 });
    } });
  let disk;
  const persistence = { load: () => structuredClone(disk), save: (snapshot) => { disk = structuredClone(snapshot); } };
  const queue = new OfflineQueue(persistence);
  const tempId = queue.allocateTempId();
  queue.enqueue({ type: 'create', tempId, entry: { workspace_id: 7, start: '2026-10-22T09:00:00Z' } });
  assert.equal((await queue.replay(api.executor(22))).status, 'offline');
  const relaunched = new OfflineQueue(persistence);
  relaunched.enqueue({ type: 'stop', id: tempId, workspaceId: 7, at: '2026-10-22T09:05:00Z' });
  assert.equal((await relaunched.replay(api.executor(22))).status, 'synced');
  assert.deepEqual(requests[0], requests[1]);
  const route = new URL(requests[0][0]);
  assert.equal(route.pathname, '/api/v9/workspaces/7/offline-replay/v1');
  assert.equal(route.searchParams.get('operation'), 'create');
  assert.equal(route.searchParams.get('expected_user_id'), '22');
  assert.match(route.searchParams.get('offline_id'), /^tmp-[0-9a-f]{32}$/);
  assert.equal(new URL(requests[2][0]).pathname, '/api/v9/workspaces/7/time_entries/64');
});

test('an older server does not cause a pending create to fall back to an unscoped request', async () => {
  const requests = [];
  const api = new ApiClient({ baseURL: 'https://tracker.example.com', token: 'test',
    fetchImpl: async (target) => {
      requests.push(new URL(target).pathname);
      return Response.json({ detail: 'Not Found' }, { status: 404 });
    } });
  const queue = new OfflineQueue();
  const tempId = queue.allocateTempId();
  queue.enqueue({ type: 'create', tempId, entry: { workspace_id: 7, start: '2026-10-22T09:00:00Z' } });
  const outcome = await queue.replay(api.executor(22));
  assert.equal(outcome.unavailable, true);
  assert.equal(queue.count, 1);
  assert.deepEqual(requests, ['/api/v9/workspaces/7/offline-replay/v1']);
});

const z = 'Europe/Madrid';
const ent = (id, start, stop, extra = {}) => ({ id, start, stop, description: `e${id}`, ...extra });

test('day range, grouping and totals', () => {
  const entries = [
    ent(1, '2026-10-22T06:00:00Z', '2026-10-22T07:00:00Z'),
    ent(2, '2026-10-21T21:30:00Z', '2026-10-21T22:30:00Z'),       // 23:30 Madrid on the 21st
    ent(3, '2026-10-22T08:00:00Z', null),
    ent(4, '2026-10-22T05:00:00Z', '2026-10-22T05:30:00Z', { server_deleted_at: '2026-10-22T05:31:00Z' }),
  ];
  const now = Date.parse('2026-10-22T09:00:00Z');
  const today = E.entriesForDay(entries, now, z);
  assert.deepEqual(today.map((e) => e.id), [3, 1]);
  assert.equal(E.totalSeconds(today, now), 3600 + 3600);
});

test('autocomplete: distinct, recent first, filtered', () => {
  const entries = [ent(1, '2026-10-20T09:00:00Z', null, { description: 'Design review', project_id: 2 }), ent(2, '2026-10-21T09:00:00Z', null, { description: 'design review' }), ent(3, '2026-10-22T09:00:00Z', null, { description: 'Standup' }), ent(4, '2026-10-22T10:00:00Z', null, { description: '' })];
  assert.deepEqual(E.suggestDescriptions(entries, '').map((s) => s.description), ['Standup', 'design review']);
  assert.deepEqual(E.suggestDescriptions(entries, 'des').map((s) => s.description), ['design review']);
  assert.deepEqual(E.suggestDescriptions(entries, 'standup'), []);
});

test('mergeChanges applies upserts and deletions', () => {
  const list = [ent(1, '2026-10-22T06:00:00Z', null), ent(2, '2026-10-22T07:00:00Z', null)];
  const out = E.mergeChanges(list, [{ ...ent(2, '2026-10-22T07:00:00Z', null), server_deleted_at: 'x' }, ent(3, '2026-10-22T08:00:00Z', null)]);
  assert.deepEqual(out.map((e) => e.id), [3, 1]);
});

test('work sign-in return accepts only the one-time code and challenge', () => {
  const code = 'c'.repeat(43);
  const challenge = 'h'.repeat(43);
  const callback = `timetracker://work-sign-in?code=${code}&challenge=${challenge}`;
  assert.deepEqual(parseConnectUrl(callback), { action: 'work-sign-in', code, challenge });
  assert.equal(parseConnectUrl(callback + '&base=https://example.com'), null);
  assert.equal(parseConnectUrl(callback + '&verifier=' + 'v'.repeat(43)), null);
  assert.equal(parseConnectUrl(callback + '&token=personal-api-token'), null);
  assert.equal(parseConnectUrl(callback.replace('code=', 'challenge=')), null);
});
