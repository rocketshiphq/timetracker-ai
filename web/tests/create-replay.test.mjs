import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../js/state.js';

const wid = 9;
const userId = 7;
const start = '2026-11-25T11:00:00Z';
const fields = { project_id: 20, description: 'Writing' };
const replayPath = '/api/v9/workspaces/9/offline-replay/v1';

function reset() {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const user = { id: userId };
  Object.assign(state, { user, wid, online: true, session: { user, workspaces: [{ id: wid }] } });
}

function requestUrl(path) {
  return new URL(path, 'https://tracker.test');
}

for (const kind of ['timer', 'manual entry']) {
  test(`${kind} replays a committed create with the original receipt after losing the response`, async () => {
    reset();
    const data = await import(`../js/data.js?lost-${kind}`);
    const receipts = new Map();
    const requests = [];
    const legacyChecks = [];
    globalThis.fetch = async (path, { method, body }) => {
      const url = requestUrl(path);
      if (method === 'GET') {
        if (url.searchParams.get('start_date') === start) legacyChecks.push(url);
        return Response.json([...receipts.values()]);
      }
      const receipt = url.searchParams.get('offline_id');
      const payload = JSON.parse(body);
      requests.push({ path: url.pathname, receipt, owner: url.searchParams.get('expected_user_id'), payload });
      if (!receipts.has(receipt)) {
        receipts.set(receipt, { ...payload, id: receipts.size + 42, user_id: userId, workspace_id: wid });
      }
      if (requests.length === 1) {
        if (kind === 'timer') throw new TypeError('Connection closed');
        return Response.json({ detail: 'Gateway timeout' }, { status: 504 });
      }
      return Response.json(receipts.get(receipt));
    };

    const at = Date.parse(start);
    const draft = kind === 'timer' ? await data.startTimer(fields, at) : await data.createEntry(fields, at, at + 60000);
    const queued = JSON.parse(localStorage.getItem('tt.queue'));
    assert.equal(queued.length, 1);
    assert.equal(queued[0].receiptId, draft.id);
    assert.match(draft.id, /^tmp-[0-9a-f]{32}$/);
    assert.equal(requests[0].path, replayPath);
    assert.equal(requests[0].owner, String(userId));
    assert.equal(requests[0].receipt, draft.id);

    state.online = true;
    const reopened = await import(`../js/data.js?reopened-${kind}`);
    await reopened.initData();
    assert.deepEqual(requests, [requests[0], requests[0]]);
    assert.equal(legacyChecks.length, 0);
    assert.equal(receipts.size, 1);
    assert.equal(await reopened.queue.size(), 0);
    assert.equal(reopened.cache.has(draft.id), false);
    assert.equal(reopened.cache.has(42), true);
  });
}

test('ambiguous legacy create holds its dependent edit while unrelated writes sync', async () => {
  reset();
  const data = await import('../js/data.js?ambiguous-legacy');
  const legacy = { type: 'create', tempId: 'tmp-legacy', wid, userId, body: { ...fields, start, duration: -1 } };
  const dependent = { type: 'update', id: legacy.tempId, wid, userId, body: { description: 'Draft edit' } };
  await data.queue.push(legacy);
  await data.queue.push(dependent);
  await data.queue.push({ type: 'update', id: 43, wid, userId, body: { description: 'Other edit' } });
  state.online = false;
  const unrelated = await data.startTimer(fields, Date.parse(start) + 60000);
  state.online = true;

  const writes = [];
  globalThis.fetch = async (path, { method, body }) => {
    const url = requestUrl(path);
    if (method === 'GET') {
      return Response.json(url.searchParams.get('start_date') === start ?
        [{ ...legacy.body, user_id: userId, workspace_id: wid, id: 42 }] : []);
    }
    writes.push([method, url.pathname, url.searchParams.get('offline_id')]);
    return Response.json({ ...JSON.parse(body), user_id: userId, workspace_id: wid, id: method === 'PUT' ? 43 : 44 });
  };
  await data.replayQueue();
  assert.deepEqual(writes, [
    ['PUT', '/api/v9/workspaces/9/time_entries/43', null],
    ['POST', replayPath, unrelated.id],
  ]);
  assert.deepEqual((await data.queue.list()).map(({ queuedAt, ...op }) => op), [legacy, dependent]);
  assert.equal(state.online, true);
});

test('a deleted receipt leaves later creates free to sync and does not recreate the deleted entry', async () => {
  reset();
  const data = await import('../js/data.js?gone');
  state.online = false;
  const first = await data.startTimer(fields, Date.parse(start));
  const next = await data.startTimer(fields, Date.parse(start) + 60000);
  state.online = true;
  const sent = [];
  globalThis.fetch = async (path, { method, body }) => {
    if (method === 'GET') return Response.json([]);
    const id = requestUrl(path).searchParams.get('offline_id');
    sent.push(id);
    if (id === first.id) return Response.json({ detail: 'Gone' }, { status: 410 });
    return Response.json({ ...JSON.parse(body), id: 44, user_id: userId, workspace_id: wid });
  };
  await data.replayQueue();
  assert.deepEqual(sent, [first.id, next.id]);
  assert.deepEqual((await data.queue.list()).map(op => op.tempId), [first.id]);
  await data.deleteEntry(first.id);
  await data.replayQueue();
  assert.equal(await data.queue.size(), 0);
});

test('deleting a conflicting legacy draft never deletes a same-time server row', async () => {
  reset();
  const data = await import('../js/data.js?legacy-delete');
  const id = 'tmp-legacy';
  await data.queue.push({ type: 'create', tempId: id, wid, userId, body: { ...fields, start, duration: -1 } });
  await data.queue.push({ type: 'update', id, wid, userId, body: { description: 'Local' } });
  data.cache.set(id, { id, workspace_id: wid, user_id: userId, ...fields, start, duration: -1 });
  await data.deleteEntry(id);
  const writes = [];
  globalThis.fetch = async (path, { method }) => {
    if (method !== 'GET') writes.push(method);
    return Response.json([{ id: 123, user_id: userId, workspace_id: wid, ...fields, start }]);
  };
  await data.replayQueue();
  assert.deepEqual(writes, []);
  assert.equal(await data.queue.size(), 0);
});

test('legacy draft deletion survives cache eviction and leaves other accounts untouched', async () => {
  reset();
  const data = await import('../js/data.js?evicted');
  const id = 'tmp-pre-owner';
  const entry = { id, _local: true, user_id: userId, workspace_id: wid, ...fields, start, duration: -1 };
  data.cache.set(id, entry);
  await data.queue.push({ type: 'create', tempId: id, wid, body: { ...fields, start, duration: -1 } });
  await data.queue.push({ type: 'stop', id, wid, stop: start });
  await data.queue.push({ type: 'update', id, wid, userId: 8, body: { description: 'Other owner' } });
  await assert.rejects(data.deleteEntry(id), /verify this draft/);
  assert.equal(await data.queue.size(), 3);
  localStorage.setItem('tt.entries.7', JSON.stringify([entry]));
  await data.deleteEntry(id);
  localStorage.setItem('tt.entries.7', '[]');
  const reopened = await import('../js/data.js?evicted-reopened');
  assert.deepEqual((await reopened.queue.list()).map(op => op.userId), [8]);
});
