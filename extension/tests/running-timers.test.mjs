import test from 'node:test';
import assert from 'node:assert/strict';
import { createTag, getRunning } from '../lib/api.js';
import { queuedEntries } from '../lib/offline.js';
import { doEdit, doStart, doStop, getCachedTimers, getQueue, replayQueue } from '../lib/sync.js';

const running = (id) => ({ id, workspace_id: 7, start: '2026-11-27T09:00:00Z', duration: -1, stop: null });

function mockChrome(t, initial = {}) {
  const storage = { settings: { token: 'test-token', serverUrl: 'http://localhost:8765' }, wid: 7, ...initial };
  const chrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    async get(keys) {
      const names = Array.isArray(keys) ? keys : [keys];
      return structuredClone(Object.fromEntries(names.map((key) => [key, storage[key]])));
    },
    async set(values) { Object.assign(storage, structuredClone(values)); },
  } } };
  t.after(() => { globalThis.chrome = chrome; });
}

test('read all running timers and fall back only if the list endpoint is unavailable', async (t) => {
  mockChrome(t);
  let status = 200;
  let detail = 'Failure';
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    requested.push(path);
    if (path.endsWith('/current')) return Response.json(running(2));
    return Response.json(status === 200 ? [running(2), running(1)] : { detail }, { status });
  });

  assert.deepEqual((await getRunning()).map((entry) => entry.id), [2, 1]);
  status = 404;
  assert.deepEqual((await getRunning()).map((entry) => entry.id), [2]);
  status = 422;
  detail = [{ type: 'int_parsing', loc: ['path', 'te_id'], input: 'running' }];
  assert.deepEqual((await getRunning()).map((entry) => entry.id), [2]);
  detail = [{ type: 'int_parsing', loc: ['query', 'limit'] }];
  await assert.rejects(getRunning(), { status: 422 });
  status = 401;
  await assert.rejects(getRunning(), { status: 401 });
  assert.equal(requested.filter((path) => path.endsWith('/current')).length, 2);
});

test('stopping an older timer sends its ID and leaves the other active', async (t) => {
  const older = running(1), newer = running(2);
  mockChrome(t, { runningTimers: [newer, older] });
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(new URL(url).pathname, '/api/v9/workspaces/7/time_entries/1/stop');
    assert.equal(request.method, 'PATCH');
    return Response.json({ ...older, duration: 60, stop: '2026-11-27T09:01:00Z' });
  });

  await doStop(older);
  assert.deepEqual(await getCachedTimers(), [newer]);
});

test('queued starts can coexist and stopping one offline leaves the others running', async (t) => {
  mockChrome(t, { current: running(1) });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline'); });
  await assert.rejects(doStart({ description: 'Without project' }), /Not recorded/);
  assert.deepEqual(await getQueue(), []);
  const [first, second] = await Promise.all([doStart({ description: 'A', project_id: 3 }), doStart({ description: 'B', project_id: 3 })]);
  assert.deepEqual((await getCachedTimers()).map((entry) => entry.id), [second.entry.id, first.entry.id, 1]);

  await doStop(first.entry);
  await replayQueue();
  assert.deepEqual((await getCachedTimers()).map((entry) => entry.id), [second.entry.id, 1]);
});

test('a project can be assigned to a previously queued unassigned entry before sending it', async (t) => {
  const original = { ...running('local-legacy'), workspace_id: 12 };
  mockChrome(t, { runningTimers: [original], offlineQueue: [
    { op: 'start', localId: original.id, body: { ...original, description: 'Work before upgrade' } },
  ] });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'POST') requests.push({ path: new URL(url).pathname, body: JSON.parse(request.body) });
    if (request.method === 'GET') return Response.json([]);
    return Response.json({ ...original, id: 8, project_id: 3 });
  });
  assert.equal((await replayQueue()).remaining, 1);
  assert.equal(requests.length, 0);
  await doEdit(original, { project_id: 3 });
  await replayQueue();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/v9/workspaces/12/time_entries');
  assert.equal(requests[0].body.workspace_id, 12);
  assert.equal(requests[0].body.project_id, 3);
  assert.equal(requests[0].body.description, 'Work before upgrade');
  assert.deepEqual(await getQueue(), []);
});

test('a rejected completed draft retains its payload until its project is corrected', async (t) => {
  const draft = { op: 'start', localId: 'local-rejected', body: {
    workspace_id: 12, project_id: 3, description: 'Saved offline', tag_ids: [4], billable: true,
    start: '2026-11-27T09:00:00.000Z', stop: '2026-11-27T09:30:00.000Z',
  } };
  mockChrome(t, { offlineQueue: [draft] });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'GET') return Response.json([]);
    const body = JSON.parse(request.body);
    requests.push({ path: new URL(url).pathname, body });
    if (body.project_id === 3) return Response.json({ detail: 'Project not found' }, { status: 400 });
    return Response.json({ ...body, id: 9 });
  });

  assert.deepEqual(await replayQueue(), { remaining: 1, synced: 0 });
  const [saved] = await getQueue();
  assert.deepEqual(saved.body, draft.body);
  const [recoverable] = queuedEntries([saved]);
  assert.equal(recoverable.validationError, 'Project not found');
  assert.equal(recoverable.workspace_id, 12);
  await replayQueue();
  assert.equal(requests.length, 1);

  await doEdit(recoverable, { project_id: 5 });
  await replayQueue();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], {
    path: '/api/v9/workspaces/12/time_entries',
    body: { ...draft.body, project_id: 5, duration: 1800, created_with: 'time-tracker-extension' },
  });
  assert.deepEqual(await getQueue(), []);
});

test('a forbidden draft keeps its dependent operations while another workspace syncs', async (t) => {
  const start = '2026-11-27T09:00:00.000Z';
  const stop = '2026-11-27T09:30:00.000Z';
  const draft = { op: 'start', localId: 'local-forbidden', body: {
    workspace_id: 12, project_id: 3, description: 'Saved offline', tag_ids: [4], billable: true, start, stop,
  } };
  const dependent = { op: 'edit', target: draft.localId, workspace_id: 12,
    patch: { description: 'Edited offline' }, base: { description: 'Saved offline' } };
  const other = { op: 'start', localId: 'local-other', body: { workspace_id: 7, project_id: 5, start } };
  const otherStop = { op: 'stop', target: other.localId, workspace_id: 7, start, stop };
  mockChrome(t, { offlineQueue: [draft, dependent, other, otherStop] });
  const requests = [];
  let otherWorkspaceReachable = false;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'GET') return Response.json([]);
    const path = new URL(url).pathname;
    const body = JSON.parse(request.body);
    requests.push({ path, body });
    if (path.includes('/12/')) return Response.json({ detail: 'Workspace access denied' }, { status: 403 });
    if (!otherWorkspaceReachable) return Response.json({ detail: 'Try again' }, { status: 503 });
    return Response.json({ ...body, id: body.project_id === 5 ? 8 : 9 });
  });

  assert.deepEqual(await replayQueue(), { remaining: 4, synced: 0 });
  const rejected = { ...draft, validationError: 'Workspace access denied' };
  assert.deepEqual(await getQueue(), [rejected, dependent, other, otherStop]);

  otherWorkspaceReachable = true;
  assert.deepEqual(await replayQueue(), { remaining: 2, synced: 2 });
  assert.deepEqual(await getQueue(), [rejected, dependent]);
  await replayQueue();
  assert.deepEqual(requests.map(({ path }) => path), [
    '/api/v9/workspaces/12/time_entries',
    '/api/v9/workspaces/7/time_entries',
    '/api/v9/workspaces/7/time_entries',
    '/api/v9/workspaces/7/time_entries/8',
  ]);

  await doEdit(queuedEntries([rejected])[0], { project_id: 6, workspace_id: 7, tag_ids: [] });
  await replayQueue();
  assert.deepEqual(requests.slice(4), [
    { path: '/api/v9/workspaces/7/time_entries',
      body: { ...draft.body, workspace_id: 7, project_id: 6, tag_ids: [], duration: 1800, created_with: 'time-tracker-extension' } },
    { path: '/api/v9/workspaces/7/time_entries/9', body: { ...dependent.patch, _base: dependent.base } },
  ]);
  assert.deepEqual(await getQueue(), []);
});

test('creating a tag uses the selected entry workspace', async (t) => {
  mockChrome(t);
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(new URL(url).pathname, '/api/v9/workspaces/12/tags');
    assert.equal(request.method, 'POST');
    assert.deepEqual(JSON.parse(request.body), { name: 'AI' });
    return Response.json({ id: 1, name: 'AI', workspace_id: 12 });
  });
  assert.equal((await createTag('AI', 12)).name, 'AI');
});
