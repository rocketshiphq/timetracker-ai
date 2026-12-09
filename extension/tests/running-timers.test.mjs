import test from 'node:test';
import assert from 'node:assert/strict';
import { createTag, getRunning } from '../lib/api.js';
import { doStart, doStop, getCachedTimers, replayQueue } from '../lib/sync.js';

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
  const [first, second] = await Promise.all([doStart({ description: 'A' }), doStart({ description: 'B' })]);
  assert.deepEqual((await getCachedTimers()).map((entry) => entry.id), [second.entry.id, first.entry.id, 1]);

  await doStop(first.entry);
  await replayQueue();
  assert.deepEqual((await getCachedTimers()).map((entry) => entry.id), [second.entry.id, 1]);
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
