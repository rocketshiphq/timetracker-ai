'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Controller } = require('../src/main/controller');
const { ApiError } = require('../src/core/queue');
const { Store } = require('../src/main/store');
const { IdleService } = require('../src/main/services');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// An in-memory "server" behind the controller's API interface.
function fakeServer() {
  const srv = { down: false, entries: [], nextId: 100, calls: [] };
  const guard = () => { if (srv.down) throw new ApiError('network', 'offline'); };
  srv.api = {
    baseURL: 'https://tracker.example.com',
    executor() {
      return {
        create: async (e) => { guard(); srv.calls.push('create'); const row = { id: srv.nextId++, tag_ids: [], ...e, duration: e.stop ? 1 : -1 }; srv.entries.push(row); return row; },
        stop: async (ws, id, at) => { guard(); srv.calls.push('stop'); return Object.assign(srv.entries.find((x) => x.id === id), { stop: at }); },
        update: async (ws, id, patch, base) => { guard(); srv.calls.push(['update', patch, base]); return Object.assign(srv.entries.find((x) => x.id === id), patch); },
        delete: async (ws, id) => { guard(); srv.calls.push('delete'); srv.entries = srv.entries.filter((x) => x.id !== id); },
      };
    },
    entries: async () => { guard(); return srv.entries.filter((e) => e.stop); },
    running: async () => { guard(); return srv.entries.filter((e) => !e.stop); },
    createTag: async (_wid, name) => ({ id: 13, name }),
  };
  return srv;
}

function memoryStore() {
  const queue = new Map(), snapshot = new Map();
  return {
    loadQueue: (key) => structuredClone(queue.get(JSON.stringify(key))),
    saveQueue: (key, value) => queue.set(JSON.stringify(key), structuredClone(value)),
    loadSnapshot: (key) => structuredClone(snapshot.get(JSON.stringify(key))),
    saveSnapshot: (key, value) => snapshot.set(JSON.stringify(key), structuredClone(value)),
  };
}

function make(srv, store = memoryStore()) {
  const c = new Controller({ store });
  const key = [srv.api.baseURL, 1];
  if (!store.loadSnapshot(key)) store.saveSnapshot(key, { user: { id: 1 }, workspaceId: 7, workspaceIds: [7] });
  c.api = srv.api;
  c.s.connected = true;
  c._activateAccount(1);
  c.verifiedApi = c.api;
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
  await c.startTimer({ description: 'A', project_id: 3, start: '2026-10-22T09:00:00.000Z' });
  await assert.rejects(c.startTimer({ description: 'Missing project' }), /Not recorded/);
  assert.equal(c.running.length, 1);
  await c.startTimer({ description: 'B', project_id: 3, start: '2026-10-22T10:00:00.000Z' });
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
  await c.startTimer({ description: 'Offline', project_id: 3 });
  await c.stopTimer();
  assert.equal(c.queue.count, 2, 'stop stays separate after the create was attempted');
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

test('offline relaunch restores confirmed state and pending changes for saved credentials', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-windows-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir, { encrypt: (token) => token, decrypt: (token) => token });
  const srv = fakeServer();
  const original = make(srv, store);
  store.saveCredentials({ base: srv.api.baseURL, token: 'test-user', userId: 1 });
  await original.startTimer({ project_id: 3, description: 'Confirmed' });
  srv.down = true;
  await original.updateEntry(original.current.id, { description: 'Queued edit' });
  const pendingId = await original.startTimer({ project_id: 3, description: 'Queued start' });
  await original.stopTimer(undefined, pendingId);

  const offline = new Controller({ store, fetchImpl: async () => { throw new Error('offline'); } });
  offline._startLive = () => {};
  await offline.init();
  t.after(() => offline.stop());
  assert.equal(offline.state.online, false);
  assert.equal(offline.state.queueCount, 2);
  assert.deepEqual(offline.state.entries.map((entry) => [entry.description, Boolean(entry.stop)]).sort(),
    [['Queued edit', false], ['Queued start', true]]);
  await offline.startTimer({ project_id: 3, description: 'Created after relaunch' });
  assert.equal(offline.state.queueCount, 3);
});

test('legacy credentials and queue without a verified owner stay untouched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-windows-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir, { encrypt: (token) => token, decrypt: (token) => token });
  const legacy = '{"items":[{"op":{"type":"stop","workspaceId":7,"id":2,"at":"2026-10-22T10:00:00Z"}}]}\n';
  fs.writeFileSync(path.join(dir, 'queue.json'), legacy);
  store.saveCredentials({ base: 'https://tracker.example.com', token: 'test-user' });
  const c = new Controller({ store, fetchImpl: async () => { throw new Error('offline'); } });
  c._startLive = () => {};
  await c.init();
  t.after(() => c.stop());
  await assert.rejects(c.startTimer(), /confirm access to this workspace/);
  assert.equal(c.state.queueCount, 0);
  assert.equal(c.state.legacyQueue, true);
  assert.equal(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'), legacy);
});

test('a verified account records new time while legacy and held queues stay untouched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-windows-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const saved = Buffer.from('{"items":[{"op":{"type":"create","tempId":-1,"entry":{"description":"Unowned"}}}]}\n');
  const heldPath = path.join(dir, 'queue.json.held-earlier');
  fs.writeFileSync(heldPath, saved);
  assert.equal(store.hasLegacyQueue(), true);
  const legacyPath = path.join(dir, 'queue.json');
  fs.writeFileSync(legacyPath, saved);

  const srv = fakeServer();
  const c = make(srv, store);
  t.after(() => c.stop());
  assert.equal(c.state.legacyQueue, true);
  assert.deepEqual(c.state.entries, []);
  await c.startTimer({ description: 'Verified account', project_id: 3 });
  assert.deepEqual(srv.entries.map((entry) => entry.description), ['Verified account']);
  assert.deepEqual(fs.readFileSync(legacyPath), saved);
  assert.deepEqual(fs.readFileSync(heldPath), saved);
});

test('a different account cannot see or replay old queued time and its cache', async () => {
  const old = fakeServer();
  const c = make(old);
  await c.startTimer({ project_id: 3, description: 'Old confirmed entry' });
  old.down = true;
  await c.startTimer({ project_id: 3, description: 'Old pending entry' });
  const oldQueue = c.queue;
  const newer = fakeServer();
  c.api = newer.api;
  const originalGeneration = c.state.accountGeneration;
  c._activateAccount(2);
  assert.ok(c.state.accountGeneration > originalGeneration);
  c.verifiedApi = c.api;
  await c.refresh();
  assert.deepEqual(c.state.entries, []);
  assert.equal(c.state.queueCount, 0);
  assert.equal(oldQueue.count, 1);
  assert.deepEqual(newer.calls, []);
});

test('a discard confirmation cannot drop the next operation after the original one syncs', async () => {
  const srv = fakeServer(), c = make(srv);
  const executor = srv.api.executor();
  let firstCanSync = false;
  srv.api.executor = () => ({ ...executor, create: (entry) => {
    if (entry.description === 'First' && firstCanSync) return executor.create(entry);
    throw new ApiError('http', `Cannot sync ${entry.description}`, 409);
  } });
  await c.startTimer({ project_id: 3, description: 'First' });
  await c.startTimer({ project_id: 3, description: 'Second' });
  const firstConfirmation = c.state.blockedOperationId;
  assert.match(firstConfirmation, /^[0-9a-f-]{36}$/);
  firstCanSync = true;
  await c.refresh();
  const secondConfirmation = c.state.blockedOperationId;
  assert.notEqual(firstConfirmation, secondConfirmation);
  assert.equal(await c.discardBlocked(firstConfirmation), false);
  assert.equal(c.queue.count, 1);
  assert.equal(c.state.entries.find((entry) => entry.id < 0).description, 'Second');
  assert.equal(await c.discardBlocked(secondConfirmation), true);
  assert.equal(c.queue.count, 0);
});

test('replay retains the queued operation when the verified session lost its workspace', async () => {
  const srv = fakeServer(), c = make(srv);
  srv.down = true;
  await c.startTimer({ project_id: 3, description: 'Previously accepted workspace' });
  srv.down = false;
  Object.assign(c.api, {
    projects: async () => [], tags: async () => [], clients: async () => [], preferences: async () => ({}),
  });
  await c.bootstrap({ user: { id: 1, default_workspace_id: 7 }, workspaces: [{ id: 8 }] });
  assert.equal(c.state.workspaceId, 8);
  assert.equal(c.state.queueCount, 1);
  assert.deepEqual(c.state.entries, []);
  assert.match(c.state.syncError, /no longer has access/);
  assert.deepEqual(srv.calls, []);
});

test('a stop recorded during create waits for the returned server ID', async () => {
  const srv = fakeServer(), c = make(srv);
  const executor = srv.api.executor();
  let releaseCreate;
  const waiting = new Promise((resolve) => { releaseCreate = resolve; });
  srv.api.executor = () => ({ ...executor, create: async (entry) => {
    assert.equal(entry.stop, null);
    await waiting;
    return executor.create(entry);
  } });
  const pending = c.startTimer({ project_id: 3, description: 'In flight' });
  const tempId = c.current.id;
  await c.stopTimer(undefined, tempId);
  assert.equal(c.queue.count, 2);
  releaseCreate();
  assert.equal(await pending, 100);
  assert.deepEqual(srv.calls, ['create', 'stop']);
  assert.ok(c.state.entries[0].stop);
});

test('missing project cannot stop an existing timer as part of an idle replacement', async () => {
  const srv = fakeServer(), c = make(srv);
  const id = await c.startTimer({ project_id: 3 });
  await assert.rejects(c.applyIdlePlan([
    { op: 'stop', id, at: Date.now() },
    { op: 'create', entry: { description: 'Unassigned' } },
  ]), /Timer still running/);
  c.s.projects = [{ id: 8, workspace_id: 9876 }];
  await assert.rejects(c.startTimer({ project_id: 8 }), /Not recorded/);
  await assert.rejects(c.applyIdlePlan([
    { op: 'stop', id, at: Date.now() },
    { op: 'create', entry: { project_id: 8 } },
  ]), /Timer still running/);
  assert.equal(c.current.id, id);
  assert.equal(c.queue.count, 0);
  assert.deepEqual(srv.calls, ['create']);
});

test('failed local stop does not change the running entry or leave an in-memory operation', async () => {
  const store = memoryStore();
  const srv = fakeServer(), c = make(srv, store);
  await c.startTimer({ project_id: 3 });
  store.saveQueue = () => { throw new Error('disk full'); };
  await assert.rejects(c.stopTimer(), /could not save/);
  assert.equal(c.current.stop, null);
  assert.equal(c.queue.count, 0);
  assert.deepEqual(srv.calls, ['create']);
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
  await c.createEntry({ description: 'Manual', project_id: 3, start: '2026-10-22T08:00:00.000Z', stop: '2026-10-22T09:00:00.000Z' });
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
  await c.startTimer({ description: 'Deep work', project_id: 3, start: '2026-10-22T08:00:00.000Z' });
  const cur = c.current;
  const idleStart = Date.parse('2026-10-22T08:30:00.000Z');
  const now = Date.parse('2026-10-22T09:00:00.000Z');
  await c.applyIdlePlan(planIdle('discardAndContinue', cur, { start: idleStart, end: now }, now));
  const first = srv.entries.find((e) => e.stop);
  assert.equal(first.stop, '2026-10-22T08:30:00.000Z');
  assert.equal(c.current.description, 'Deep work');
  assert.equal(c.current.start, '2026-10-22T09:00:00.000Z');
});

test('an idle prompt cannot modify a timer with the same temporary ID in a different account', async () => {
  const srv = fakeServer(), c = make(srv);
  const start = '2026-10-22T08:00:00.000Z';
  const cutoff = Date.parse('2026-10-22T08:30:00Z');
  const now = Date.parse('2026-10-22T09:00:00Z');
  const idle = new IdleService({ controller: c, onPrompt: () => {}, now: () => now });
  srv.down = true;
  const oldId = await c.startTimer({ project_id: 3, description: 'First account', start });
  idle._handle({ type: 'returned', period: { start: cutoff } });

  const newer = fakeServer();
  newer.down = true;
  c.api = newer.api;
  c.verifiedApi = c.api;
  c.store.saveSnapshot([newer.api.baseURL, 2], { user: { id: 2 }, workspaceId: 7, workspaceIds: [7] });
  c._activateAccount(2);
  const newId = await c.startTimer({ project_id: 3, description: 'Second account', start });
  assert.equal(newId, oldId);
  assert.deepEqual(await idle.resolve('discardAndContinue'), []);
  assert.deepEqual(c.running.map((entry) => entry.description), ['Second account']);
  assert.equal(c.queue.count, 1);
});

test('an idle prompt still stops its timer after pending replay assigns a server ID', async () => {
  const srv = fakeServer(), c = make(srv);
  const cutoff = Date.parse('2026-10-22T08:30:00Z');
  const idle = new IdleService({ controller: c, onPrompt: () => {}, now: () => Date.parse('2026-10-22T09:00:00Z') });
  srv.down = true;
  await c.startTimer({ project_id: 3, description: 'Queued', start: '2026-10-22T08:00:00.000Z' });
  assert.ok(c.current.id < 0);
  idle._handle({ type: 'returned', period: { start: cutoff } });
  srv.down = false;
  await c.flush();
  const id = c.current.id;
  assert.ok(id > 0);
  assert.deepEqual(await idle.resolve('discard'), [{ op: 'stop', id, at: cutoff }]);
  assert.equal(srv.entries[0].stop, new Date(cutoff).toISOString());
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
    store: { ...memoryStore(), saveCredentials: ({ token }) => { saved.push(token); return 'encrypted'; } },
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
  validations[0].resolve(Response.json({ user: { id: 1 } }));
  assert.equal(await older, false);
  assert.deepEqual(saved, []);
  validations[1].resolve(Response.json({ user: { id: 1 } }));
  assert.equal(await newer, true);
  assert.deepEqual(saved, ['newer']);

  c.s.connected = false;
  const manual = connect('older-manual', false);
  const work = connect('newer-work', true);
  validations[3].resolve(Response.json({ user: { id: 1 } }));
  assert.equal(await work, true);
  validations[2].resolve(Response.json({ user: { id: 1 } }));
  assert.equal(await manual, false);
  assert.deepEqual(saved, ['newer', 'newer-work']);
});

test('a split response arriving after switching accounts is ignored', async () => {
  const srv = fakeServer(), c = make(srv);
  const original = { id: 7, workspace_id: 7, start: '2026-01-10T12:00:00Z', stop: null };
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
