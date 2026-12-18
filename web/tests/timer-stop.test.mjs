import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../js/state.js';
import { groupByDay } from '../js/entries.js';

class MemoryStorage {
  values = new Map();
  get length() { return this.values.size; }
  key(i) { return [...this.values.keys()][i] ?? null; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

const workspace = { id: 9, required_fields: [] };
const session = { user: { id: 7 }, workspaces: [workspace] };
const entry = {
  id: 42, user_id: 7, workspace_id: 9, description: 'Writing', stop: null, duration: -1,
  start: '2026-11-25T11:00:00Z', at: '2026-11-25T11:00:01.000000Z',
};
const click = '2026-11-25T12:00:00Z';
const expired = () => new Response('Invalid IAP credentials: empty token', { status: 401 });
const json = (body) => Response.json(body);

test('new timers and manual entries let the server apply the selected project billing default', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const data = await import('../js/data.js?project-billing');
  const requests = [];
  globalThis.fetch = async (path, options) => {
    assert.equal(options.method, 'POST');
    const url = new URL(path, 'https://time.example.com');
    assert.equal(url.pathname, '/api/v9/workspaces/9/offline-replay/v1');
    assert.equal(url.searchParams.get('expected_user_id'), '7');
    assert.match(url.searchParams.get('offline_id'), /^tmp-[a-f0-9]{32}$/);
    const body = JSON.parse(options.body);
    requests.push(body);
    return json({
      ...entry, ...body, id: 100 + requests.length,
      billable: body.billable ?? body.project_id === 20,
    });
  };
  const at = Date.parse(entry.start);
  assert.equal((await data.startTimer({ project_id: 20 }, at)).billable, true);
  assert.equal((await data.createEntry({ project_id: 21 }, at, at + 60000)).billable, false);
  assert.equal((await data.startTimer({ project_id: 20, billable: false }, at)).billable, false);
  await assert.rejects(data.startTimer({}, at), /Not recorded/);
  await assert.rejects(data.createEntry({}, at, at + 60000), /Not recorded/);
  assert.deepEqual(requests.map((body) => [body.project_id, body.billable]), [
    [20, undefined], [21, undefined], [20, false],
  ]);
});

test('a denied Stop freezes its entry and recovers after reload for the same account and workspace', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: 88, online: true });
  const firstTab = await import('../js/data.js?first-stop-tab');
  firstTab.applyRemote([{ ...entry }]);
  let requests = 0;
  let finishRequest;
  const rejectedStop = new Promise((resolve) => { finishRequest = resolve; });
  globalThis.fetch = async (path, options) => {
    assert.equal(options.method, 'PATCH');
    assert.equal(new URL(path, 'https://tracker.test').pathname, '/api/v9/workspaces/9/time_entries/42/stop');
    requests++;
    return rejectedStop;
  };
  const stopped = Promise.all([
    firstTab.stopTimer(Date.parse(click)),
    firstTab.stopTimer(Date.parse(click) + 7000),
  ]);
  await Promise.resolve();
  assert.equal(state.current, null);
  assert.equal(firstTab.cache.get(entry.id).stop, click);
  assert.equal(firstTab.hasPendingStops(), true);
  assert.equal(await firstTab.hasUnsyncedChanges(), true);
  await firstTab.replayPendingStops(session);
  assert.equal(requests, 1);
  finishRequest(expired());
  const [first, second] = await stopped;
  assert.equal(requests, 1);
  assert.equal(first.stop, click);
  assert.equal(second.stop, click);
  assert.equal(first.duration, 3600);
  assert.equal(state.current, null);
  assert.equal(state.pending, 1);
  assert.equal(firstTab.hasPendingStops(), true);

  const nextTab = await import('../js/data.js?reloaded-stop-tab');
  const differentAccount = { ...session, user: { id: 8 } };
  let remoteRunning = [entry];
  globalThis.fetch = async (path, options) => {
    assert.equal(options.method, 'GET');
    if (path === '/tt/v1/session') return json(differentAccount);
    if (path === '/api/v9/me/time_entries/running') return json(remoteRunning);
    return json([entry]);
  };
  await nextTab.initData();
  assert.equal(nextTab.cache.get(entry.id).stop, click);
  assert.equal(state.current, null);
  assert.equal(nextTab.hasPendingStops(), true);

  const next = { ...entry, id: 43, start: '2026-11-25T12:01:00Z', at: '2026-11-25T12:01:01.000000Z' };
  remoteRunning = [next, entry];
  nextTab.applyRemote([next, { ...entry }]);
  await nextTab.loadCurrent();
  assert.equal(state.current.id, next.id);
  globalThis.fetch = async (_path, options) => {
    assert.equal(options.method, 'PUT');
    return json({ ...entry, description: 'Updated task' });
  };
  await nextTab.updateEntry(entry.id, { description: 'Updated task' });
  assert.equal(nextTab.cache.get(entry.id).stop, click);
  assert.equal(state.current.id, next.id);

  const completed = { ...entry, stop: click, duration: 3600, at: '2026-11-25T12:03:00.000000Z' };
  globalThis.fetch = async (path, options) => {
    assert.equal(options.method, 'PATCH');
    const url = new URL(path, 'https://tracker.test');
    assert.equal(url.searchParams.get('at'), click);
    assert.equal(url.searchParams.get('expected_user_id'), String(session.user.id));
    return json(completed);
  };
  await nextTab.replayPendingStops(session);
  assert.equal(nextTab.hasPendingStops(), false);
  assert.equal(state.pending, 0);
  assert.equal(state.current.id, next.id);
  assert.equal(nextTab.cache.get(entry.id).stop, click);
  nextTab.applyRemote([{ ...entry }]);
  assert.equal(nextTab.cache.get(entry.id).stop, click);
  assert.equal(state.current.id, next.id);
});

test('replay keeps a legacy offline draft that was saved before projects were required', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const data = await import('../js/data.js?legacy-offline-project');
  await data.queue.push({
    type: 'create', tempId: 'tmp-legacy', wid: workspace.id,
    body: { description: 'Previously saved work', start: entry.start, stop: click },
  });
  const attemptedWrites = [];
  globalThis.fetch = async (path, { method }) => {
    if (method !== 'GET') attemptedWrites.push(method);
    return json([]);
  };
  await data.replayQueue();
  assert.deepEqual(attemptedWrites, []);
  assert.equal((await data.queue.list())[0].body.description, 'Previously saved work');
  assert.equal(state.pendingProject, true);
});

test('a legacy draft is restored online, repaired in place, and replays with the same receipt after a lost response', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const tempId = 'tmp-legacy-browser-0';
  const requiredSession = { ...session, workspaces: [{ ...workspace, required_fields: ['description', 'tags'] }] };
  state.session = requiredSession;
  const draft = { ...entry, id: tempId, project_id: null, description: '', stop: click, duration: 3600, _local: true };
  localStorage.setItem('tt.entries.7', JSON.stringify([draft]));
  localStorage.setItem('tt.queue', JSON.stringify([
    { type: 'create', tempId, wid: workspace.id, body: {
      description: draft.description, start: draft.start, stop: draft.stop, duration: draft.duration,
    } },
    { type: 'update', id: 44, wid: workspace.id, userId: 7, body: { description: 'Independent edit' } },
    { type: 'update', id: tempId, wid: workspace.id, body: { description: 'Pending edit' }, base: { description: draft.description } },
  ]));
  const writes = [];
  let recorded;
  globalThis.fetch = async (path, { method, body }) => {
    const url = new URL(path, 'https://tracker.test');
    if (method === 'GET') {
      if (url.pathname === '/tt/v1/session') return json(requiredSession);
      return json([]);
    }
    const payload = JSON.parse(body);
    writes.push({ method, payload, url });
    if (method === 'PUT') {
      assert.match(url.pathname, /time_entries\/44$/);
      return json({ ...entry, id: 44, description: payload.description });
    }
    assert.equal(method, 'POST');
    assert.match(url.pathname, /workspaces\/9\/offline-replay\/v1$/);
    assert.equal(url.searchParams.get('expected_user_id'), '7');
    if (recorded) return json(recorded);
    recorded = { ...entry, ...payload, id: 80 };
    throw new Error('lost response after commit');
  };

  const data = await import('../js/data.js?legacy-project-online-reload');
  await data.initData();
  assert.equal(data.cache.get(tempId)?.description, 'Pending edit');
  assert.equal(state.pendingProject, true);
  assert.deepEqual(writes.map(({ method, payload }) => [method, payload.description]), [['PUT', 'Independent edit']]);
  await assert.rejects(data.updateEntry(tempId, { project_id: 20, task_id: null }), /tags/i);
  await data.updateEntry(tempId, { project_id: 20, task_id: null, tag_ids: [4], description: 'Final edit' });
  const pending = await data.queue.list();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].tempId, tempId);
  assert.equal(pending[0].body.project_id, 20);
  assert.deepEqual(pending[0].body.tag_ids, [4]);
  assert.equal(pending[0].body.description, 'Final edit');
  assert.equal(pending[0].body.stop, click);
  assert.equal(state.pendingProject, false);

  await data.replayQueue();
  assert.equal(state.online, false);
  assert.equal(await data.queue.size(), 1);

  const reopened = await import('../js/data.js?legacy-project-after-lost-response');
  state.online = true;
  await reopened.initData();
  assert.deepEqual(writes.map(({ method }) => method), ['PUT', 'POST', 'POST']);
  const receipt = writes[1].url.searchParams.get('offline_id');
  assert.match(receipt, /^tmp-[0-9a-f]{32}$/);
  assert.equal(writes[2].url.searchParams.get('offline_id'), receipt);
  assert.deepEqual(writes[1].payload, writes[2].payload);
  assert.equal(reopened.cache.has(tempId), false);
  assert.equal(await reopened.queue.size(), 0);
});

test('legacy recovery preserves a possibly recorded draft without blocking a durable stop', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: false });
  const data = await import('../js/data.js?legacy-project-and-real-stop');
  const tempId = 'tmp-possibly-recorded';
  const draft = { ...entry, id: tempId, project_id: null, stop: click, duration: 3600, _local: true };
  await data.queue.push({
    type: 'create', tempId, wid: workspace.id, userId: session.user.id,
    body: { description: draft.description, start: draft.start, stop: draft.stop },
  });
  const running = { ...entry, start: '2026-11-25T10:00:00Z' };
  const writes = [];
  data.applyRemote([draft, running]);
  await data.stopTimer(Date.parse(click), running.id);
  state.online = true;
  globalThis.fetch = async (path, { method }) => {
    if (method === 'GET') {
      if (path === '/tt/v1/session') return json(session);
      assert.match(path, /start_date=/);
      return json([{ ...draft, id: 70 }]);
    }
    writes.push(method);
    const url = new URL(path, 'https://tracker.test');
    assert.equal(url.searchParams.get('expected_user_id'), '7');
    return json({ ...running, stop: click, duration: 7200 });
  };
  await assert.rejects(data.updateEntry(tempId, { project_id: 20 }), /already a server entry/);
  assert.equal((await data.queue.list())[0].body.project_id, undefined);
  assert.deepEqual(writes, []);
  await data.replayPendingStops(session);
  assert.deepEqual(writes, ['PATCH']);
  assert.equal(data.hasPendingStops(), false);
  assert.equal(await data.queue.size(), 1);
});

test('another account cannot restore or write a legacy draft', async () => {
  globalThis.localStorage = new MemoryStorage();
  const otherSession = { ...session, user: { id: 8 } };
  Object.assign(state, { user: otherSession.user, session: otherSession, wid: workspace.id, online: true });
  const tempId = 'tmp-legacy-other-account';
  localStorage.setItem('tt.entries.7', JSON.stringify([{ ...entry, id: tempId, _local: true }]));
  localStorage.setItem('tt.queue', JSON.stringify([{ type: 'create', tempId, wid: workspace.id,
    body: { start: entry.start, project_id: 20, description: 'Another account' } }]));
  globalThis.fetch = async (_path, { method }) => {
    assert.equal(method, 'GET');
    return json([]);
  };
  const data = await import('../js/data.js?legacy-project-other-account');
  await data.initData();
  assert.equal(data.cache.has(tempId), false);
  assert.equal(await data.queue.size(), 1);
});

test('legacy standalone changes without an owner stay queued under a different sign-in', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const held = [
    { type: 'update', id: 21, wid: workspace.id, body: { description: 'Unconfirmed edit' } },
    { type: 'delete', id: 22, wid: workspace.id },
  ];
  localStorage.setItem('tt.queue', JSON.stringify([...held,
    { type: 'update', id: 23, wid: workspace.id, userId: 7, body: { description: 'My edit' } },
  ]));
  const data = await import('../js/data.js?hold-ownerless-server-ops');
  const sent = [];
  globalThis.fetch = async (path, { method }) => {
    if (method === 'GET') return json([]);
    sent.push([method, path]);
    return json({ ...entry, id: 23 });
  };
  await data.replayQueue();
  assert.deepEqual(sent, [['PUT', '/api/v9/workspaces/9/time_entries/23']]);
  assert.deepEqual(await data.queue.list(), held);
});

test('verified legacy creates with a project use an account-bound receipt and keep it through an interrupted replay', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const tempId = 'tmp-legacy-owned-assigned';
  const draft = { ...entry, id: tempId, project_id: 20, _local: true };
  localStorage.setItem('tt.entries.7', JSON.stringify([draft]));
  localStorage.setItem('tt.queue', JSON.stringify([{ type: 'create', tempId, wid: workspace.id,
    body: { start: draft.start, project_id: draft.project_id, description: draft.description } }]));
  let lookups = 0;
  let allowWrite = false;
  const receiptIds = [];
  globalThis.fetch = async (path, { method }) => {
    const url = new URL(path, 'https://tracker.test');
    if (method === 'GET') {
      if (url.searchParams.get('start_date') === entry.start) lookups++;
      return json([]);
    }
    assert.equal(method, 'POST');
    assert.match(url.pathname, /workspaces\/9\/offline-replay\/v1$/);
    assert.equal(url.searchParams.get('expected_user_id'), '7');
    receiptIds.push(url.searchParams.get('offline_id'));
    if (!allowWrite) throw new Error('lost acknowledgement');
    return json({ ...entry, id: 82, project_id: 20 });
  };

  const first = await import('../js/data.js?legacy-owned-assigned');
  await first.initData();
  assert.equal(await first.queue.size(), 1);
  assert.equal(JSON.parse(localStorage.getItem('tt.queue'))[0].userId, 7);
  assert.equal(lookups, 1);

  allowWrite = true;
  state.online = true;
  const reopened = await import('../js/data.js?legacy-owned-assigned-reopen');
  await reopened.initData();
  assert.equal(await reopened.queue.size(), 0);
  assert.equal(lookups, 1);
  assert.deepEqual(receiptIds, [receiptIds[0], receiptIds[0]]);
  assert.match(receiptIds[0], /^tmp-[0-9a-f]{32}$/);
});

test('a denied Stop reports a storage failure and a normal permission error restores a running timer', async () => {
  globalThis.localStorage = new MemoryStorage();
  localStorage.setItem = () => { throw new Error('storage is disabled'); };
  Object.assign(state, { user: session.user, session, online: true });
  const data = await import('../js/data.js?failed-stop-storage');
  data.applyRemote([{ ...entry }]);
  globalThis.fetch = async () => expired();
  await assert.rejects(data.stopTimer(Date.parse(click)), /could not be saved on this device/);
  assert.equal(state.current.id, entry.id);
  assert.equal(data.hasPendingStops(), false);
  globalThis.localStorage = new MemoryStorage();
  globalThis.fetch = async () => {
    assert.equal(state.current, null);
    assert.equal(data.hasPendingStops(), true);
    return new Response('Workspace membership required', { status: 403 });
  };
  await assert.rejects(data.stopTimer(Date.parse(click)), /Workspace membership required/);
  assert.equal(state.current.id, entry.id);
  assert.equal(data.hasPendingStops(), false);
});

test('offline real-entry Stop keeps its account scope and its place between an edit and a new Start', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: false });
  const data = await import('../js/data.js?offline-real-stop');
  data.applyRemote([{ ...entry }]);
  await data.updateEntry(entry.id, { description: 'Edit while offline' });
  await data.stopTimer(Date.parse(click));
  assert.equal(data.cache.get(entry.id).stop, click);
  assert.equal(state.pending, 2);
  await data.startTimer({ description: 'Next timer', project_id: 20 }, Date.parse(click) + 5000);
  assert.equal(state.pending, 3);

  const completed = { ...entry, stop: click, duration: 3600, at: '2026-11-25T12:03:00.000000Z' };
  const next = { ...entry, id: 43, description: 'Next timer' };
  const writes = [];
  globalThis.fetch = async (path, { method }) => {
    if (method === 'GET') return json(path.endsWith('/running') ? [next] : [completed, next]);
    writes.push(method);
    if (method === 'PUT') return json({ ...entry, description: 'Edit while offline' });
    if (method === 'PATCH') {
      assert.equal(new URL(path, 'https://tracker.test').searchParams.get('at'), click);
      return json(completed);
    }
    return json(next);
  };
  state.online = true;
  await data.replayPendingStops({ ...session, user: { id: 8 } });
  assert.deepEqual(writes, []);
  await data.replayPendingStops(session);
  assert.deepEqual(writes, ['PUT', 'PATCH']);
  await data.replayQueue();
  assert.deepEqual(writes, ['PUT', 'PATCH', 'POST']);
  assert.equal(state.pending, 0);
  assert.equal(state.current.id, next.id);
});

test('a revoked workspace releases its pending stop without sending a write', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, online: false });
  const data = await import('../js/data.js?revoked-workspace-stop');
  data.applyRemote([{ ...entry }]);
  await data.stopTimer(Date.parse(click));
  state.online = true;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return expired(); };
  await data.replayPendingStops({ ...session, workspaces: [] });
  assert.equal(requests, 0);
  assert.equal(data.hasPendingStops(), false);
  assert.equal(state.pending, 0);
});

test('two starts remain active and stopping the older one preserves the newer one and counts both durations', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true, tz: 'UTC' });
  const data = await import('../js/data.js?parallel-starts');
  const older = { ...entry, source: 'timetracker' };
  const newer = { ...older, id: 43 };
  const stops = [];
  const create = [older, newer];
  globalThis.fetch = async (path, { method }) => {
    if (method === 'POST') return json(create.shift());
    if (method === 'GET') {
      assert.match(path, /time_entries\/running$/);
      return json([newer, older]);
    }
    const url = new URL(path, 'https://tracker.test');
    const id = Number(url.pathname.split('/').at(-2));
    assert.equal(url.searchParams.get('at'), click);
    stops.push(id);
    return json({ ...older, id, stop: click, duration: 3600, at: '2026-11-25T12:00:00.100000Z' });
  };
  await data.startTimer({ description: older.description, project_id: 20 }, Date.parse(older.start));
  await data.startTimer({ description: newer.description, project_id: 21 }, Date.parse(newer.start));
  await data.loadCurrent();
  assert.deepEqual(state.running.map((e) => e.id), [newer.id, older.id]);
  assert.equal(state.current.id, newer.id);

  await data.stopTimer(Date.parse(click), older.id);
  assert.deepEqual(stops, [older.id]);
  assert.deepEqual(state.running.map((e) => e.id), [newer.id]);
  await data.stopTimer(Date.parse(click), newer.id);
  assert.deepEqual(stops, [older.id, newer.id]);
  assert.deepEqual(state.running, []);
  assert.equal(groupByDay(data.entriesList(), 'UTC')[0].seconds, 7200);
});

test('a running snapshot requested before a start cannot evict the new timer', async () => {
  globalThis.localStorage = new MemoryStorage();
  Object.assign(state, { user: session.user, session, wid: workspace.id, online: true });
  const data = await import('../js/data.js?parallel-refresh');
  data.applyRemote([{ ...entry }]);
  const newer = { ...entry, id: 43, start: '2026-11-25T11:30:00Z' };
  let sendSnapshot;
  const snapshot = new Promise((resolve) => { sendSnapshot = resolve; });
  globalThis.fetch = async (_path, { method }) => method === 'GET' ? snapshot : json(newer);
  const loading = data.loadCurrent();
  await data.startTimer({ project_id: 20 }, Date.parse(newer.start));
  sendSnapshot(json([entry]));
  await loading;
  assert.deepEqual(state.running.map((e) => e.id), [newer.id, entry.id]);
});
