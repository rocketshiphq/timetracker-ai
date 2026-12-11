'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Controller } = require('../src/main/controller');
const { ApiError } = require('../src/core/queue');

// An in-memory "server" behind the controller's API interface.
function fakeServer() {
  const srv = { down: false, entries: [], nextId: 100, calls: [] };
  const guard = () => { if (srv.down) throw new ApiError('network', 'offline'); };
  srv.api = {
    executor() {
      return {
        create: async (e) => { guard(); srv.calls.push('create'); const row = { id: srv.nextId++, tag_ids: [], ...e, duration: e.stop ? 1 : -1 }; srv.entries.push(row); return row; },
        stop: async (ws, id, at) => { guard(); srv.calls.push('stop'); srv.entries.find((x) => x.id === id).stop = at; },
        update: async (ws, id, patch, base) => { guard(); srv.calls.push(['update', patch, base]); Object.assign(srv.entries.find((x) => x.id === id), patch); },
        delete: async (ws, id) => { guard(); srv.calls.push('delete'); srv.entries = srv.entries.filter((x) => x.id !== id); },
      };
    },
    entries: async () => { guard(); return srv.entries.filter((e) => e.stop); },
    running: async () => { guard(); return srv.entries.filter((e) => !e.stop); },
    createTag: async (_wid, name) => ({ id: 13, name }),
  };
  return srv;
}

function make(srv) {
  let disk = null;
  const store = { loadQueue: () => disk, saveQueue: (q) => { disk = JSON.parse(JSON.stringify(q)); } };
  const c = new Controller({ store });
  c.api = srv.api; c.s.connected = true; c.s.workspaceId = 7; c.s.user = { id: 1 };
  return c;
}

test('start creates a running entry (optimistic, then server id)', async () => {
  const srv = fakeServer(); const c = make(srv);
  await c.startTimer({ description: 'Work', project_id: 3 });
  assert.equal(srv.entries.length, 1);
  assert.equal(c.current.description, 'Work');
  assert.equal(srv.entries[0].billable, true);
  assert.ok(c.current.id >= 100, 'temp id replaced by the server id');
  assert.equal(c.queue.count, 0);
});

test('parallel starts and an explicit stop leave other timers running', async () => {
  const srv = fakeServer(); const c = make(srv);
  await c.startTimer({ description: 'A', start: '2026-10-22T09:00:00.000Z' });
  await c.startTimer({ description: 'B', start: '2026-10-22T10:00:00.000Z' });
  const a = srv.entries.find((e) => e.description === 'A');
  assert.equal(a.stop, null);
  assert.deepEqual(c.running.map((e) => e.description), ['B', 'A']);
  await c.stopTimer();
  assert.equal(c.running.length, 2, 'ambiguous stop leaves both timers alone');
  await c.stopTimer(Date.parse('2026-10-22T11:00:00.000Z'), a.id);
  assert.deepEqual(c.running.map((e) => e.description), ['B']);
  assert.equal(a.stop, '2026-10-22T11:00:00.000Z');
});

test('toggle: stop when running, otherwise continue the last entry', async () => {
  const srv = fakeServer(); const c = make(srv);
  await c.startTimer({ description: 'Focus', project_id: 5, billable: false });
  await c.toggleTimer();
  assert.equal(c.current, null);
  const original = srv.entries[0];
  await c.toggleTimer();
  assert.equal(c.current.description, 'Focus');
  assert.equal(c.current.project_id, 5);
  assert.equal(c.current.billable, true);
  assert.equal(original.billable, false);
});

test('offline: everything is queued locally and replays in order when the network returns', async () => {
  const srv = fakeServer(); const c = make(srv);
  srv.down = true;
  await c.startTimer({ description: 'Offline' });
  await c.stopTimer();
  assert.equal(c.queue.count, 1, 'start+stop coalesce into one completed create');
  assert.equal(srv.entries.length, 0);
  assert.equal(c.state.online, false);
  assert.ok(c.state.entries[0].id < 0);
  srv.down = false;
  await c.flush();
  assert.equal(c.queue.count, 0);
  assert.equal(srv.entries.length, 1);
  assert.ok(srv.entries[0].stop);
  assert.ok(c.state.entries[0].id >= 100);
  c.stop();
});

test('edit sends only changed fields with the server value as _base', async () => {
  const srv = fakeServer(); const c = make(srv);
  await c.startTimer({ description: 'Old', project_id: 1 });
  await c.stopTimer();
  const id = c.state.entries[0].id;
  await c.updateEntry(id, { description: 'New', project_id: 1 });
  const upd = srv.calls.find((x) => Array.isArray(x) && x[0] === 'update');
  assert.deepEqual(upd[1], { description: 'New' });
  assert.deepEqual(upd[2], { description: 'Old' });
});

test('delete while offline removes locally and replays later; manual entry validation', async () => {
  const srv = fakeServer(); const c = make(srv);
  await c.createEntry({ description: 'Manual', start: '2026-10-22T08:00:00.000Z', stop: '2026-10-22T09:00:00.000Z' });
  assert.equal(srv.entries[0].billable, true);
  await assert.rejects(c.createEntry({ description: 'bad', start: '2026-10-22T09:00:00.000Z', stop: '2026-10-22T08:00:00.000Z' }), /after the start/);
  srv.down = true;
  await c.deleteEntry(c.state.entries[0].id);
  assert.equal(c.state.entries.length, 0);
  assert.equal(srv.entries.length, 1);
  srv.down = false;
  await c.flush();
  assert.equal(srv.entries.length, 0);
});

test('idle plan application: discard and continue cuts at idle start and starts a copy now', async () => {
  const srv = fakeServer(); const c = make(srv);
  const { planIdle } = require('../src/core/idle');
  await c.startTimer({ description: 'Deep work', start: '2026-10-22T08:00:00.000Z' });
  const cur = c.current;
  const idleStart = Date.parse('2026-10-22T08:30:00.000Z');
  const now = Date.parse('2026-10-22T09:00:00.000Z');
  await c.applyIdlePlan(planIdle('discardAndContinue', cur, { start: idleStart, end: now }, now));
  const first = srv.entries.find((e) => e.stop);
  assert.equal(first.stop, '2026-10-22T08:30:00.000Z');
  assert.equal(c.current.description, 'Deep work');
  assert.equal(c.current.start, '2026-10-22T09:00:00.000Z');
});

test('creating a tag refreshes the shared choices for the draft', async () => {
  const c = make(fakeServer());
  assert.deepEqual(await c.createTag(' AI '), { id: 13, name: 'AI' });
  assert.deepEqual(c.state.tags, [{ id: 13, name: 'AI' }]);
});

test('superseded work sign-in cannot save credentials after a newer attempt starts', async () => {
  const { workSignInGeneration } = require('../src/core/connect');
  const workSignIn = workSignInGeneration();
  const validations = [];
  const saved = [];
  const c = new Controller({
    store: { loadQueue: () => null, saveQueue: () => {}, saveCredentials: ({ token }) => { saved.push(token); return 'encrypted'; } },
    fetchImpl: (_url, options) => new Promise((resolve) => validations.push({ resolve, headers: options.headers })),
  });
  c.start = async () => {};
  const connect = (token, usesWorkAccount) => {
    workSignIn.advance();
    const current = workSignIn.freshnessCheck();
    return c.connect({
      base: 'https://tracker.example.com',
      token,
      canConnect: () => current() && (!usesWorkAccount || !c.state.connected),
    });
  };

  const older = connect('older', true);
  const newer = connect('newer', true);
  assert.equal(validations.length, 2);
  validations[0].resolve(new Response('{}'));
  assert.equal(await older, false);
  assert.deepEqual(saved, []);
  validations[1].resolve(new Response('{}'));
  assert.equal(await newer, true);
  assert.deepEqual(saved, ['newer']);

  c.s.connected = false;
  const manual = connect('older-manual', false);
  const work = connect('newer-work', true);
  validations[3].resolve(new Response('{}'));
  assert.equal(await work, true);
  validations[2].resolve(new Response('{}'));
  assert.equal(await manual, false);
  assert.deepEqual(saved, ['newer', 'newer-work']);
});

test('a split response arriving after switching accounts is ignored', async () => {
  const srv = fakeServer(), c = make(srv);
  const original = { id: 7, workspace_id: 1, start: '2026-01-10T12:00:00Z', stop: null };
  c.s.entries = [original];
  let finish;
  srv.api.splitEntry = () => new Promise((resolve) => { finish = resolve; });
  const pending = c.splitEntry(7, '2026-01-10T12:02:00Z');
  c.api = fakeServer().api;
  c.s.entries = [];
  finish([original]);
  await pending;
  assert.deepEqual(c.s.entries, []);
});

test('autocomplete combines live entries with older history in the current workspace', async () => {
  const srv = fakeServer();
  const c = make(srv);
  c.now = () => Date.parse('2026-12-10T12:00:00Z');
  const recent = { id: 1, workspace_id: 7, description: 'Design review', start: '2026-12-01T10:00:00Z' };
  c.s.entries = [recent, { ...recent, id: 2, description: 'Design deleted', server_deleted_at: '2026-12-03' }];
  let requests = 0;
  c.api.entries = async (start, end) => {
    requests++;
    assert.equal(start, '2026-08-12T12:00:00.000Z');
    assert.equal(end, '2026-11-26T12:00:00.000Z');
    const older = { ...recent, id: 3, description: 'design review ', start: '2026-11-03T10:00:00Z' };
    return [older, { ...older, id: 4, description: 'Design notes' },
      { ...older, id: 5, workspace_id: 8, description: 'Design from another workspace' }];
  };
  const titles = (results) => results.map((item) => item.description);
  const [results, editing] = await Promise.all([
    c.suggestEntryDescriptions('DES'), c.suggestEntryDescriptions('design n', 4),
  ]);
  assert.deepEqual(titles(results), ['Design review', 'Design notes']);
  assert.deepEqual(titles(editing), []);
  assert.equal(requests, 1);
  c.s.online = false;
  assert.deepEqual(titles(await c.suggestEntryDescriptions('des')), ['Design review']);
  assert.equal(requests, 1);
});

test('autocomplete drops results that arrive after an account switch', async () => {
  const c = make(fakeServer());
  let resolve;
  c.api.entries = () => new Promise((done) => { resolve = done; });
  const suggestions = c.suggestEntryDescriptions('old');
  c.api = fakeServer().api;
  c.s.user = { id: 2 };
  resolve([{ id: 1, workspace_id: 7, description: 'Old account entry' }]);
  assert.deepEqual(await suggestions, []);
});
