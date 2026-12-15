'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { OfflineQueue, ApiError, buildBase, effectivePatch } = require('../src/core/queue');

const E = (o = {}) => ({ workspace_id: 7, description: 'x', project_id: null, task_id: null, tag_ids: [], billable: false, start: '2026-10-22T09:00:00Z', stop: null, ...o });

function fakeExec(script = {}) {
  const calls = [];
  let nextId = 1000;
  return {
    calls,
    create: async (e) => { calls.push(['create', e]); if (script.create) await script.create(e); return { id: nextId++, ...e }; },
    stop: async (ws, id, at) => { calls.push(['stop', id, at]); if (script.stop) await script.stop(id); return {}; },
    update: async (ws, id, patch, base) => { calls.push(['update', id, patch, base]); if (script.update) await script.update(id); return {}; },
    delete: async (ws, id) => { calls.push(['delete', id]); if (script.delete) await script.delete(id); },
  };
}

test('temp ids are negative and decrease', () => {
  const q = new OfflineQueue();
  assert.equal(q.allocateTempId(), -1);
  assert.equal(q.allocateTempId(), -2);
});

test('start then stop while offline coalesces into one completed create', () => {
  const q = new OfflineQueue();
  const t = q.allocateTempId();
  q.enqueue({ type: 'create', tempId: t, entry: E() });
  q.enqueue({ type: 'stop', id: t, workspaceId: 7, at: '2026-10-22T10:00:00Z' });
  assert.equal(q.count, 1);
  assert.equal(q.items[0].op.entry.stop, '2026-10-22T10:00:00Z');
});

test('edit of an unsent temp entry merges into the create; delete removes everything', () => {
  const q = new OfflineQueue();
  const t = q.allocateTempId();
  q.enqueue({ type: 'create', tempId: t, entry: E() });
  q.enqueue({ type: 'update', id: t, workspaceId: 7, patch: { description: 'renamed', billable: true }, base: {} });
  assert.equal(q.count, 1);
  assert.equal(q.items[0].op.entry.description, 'renamed');
  assert.equal(q.items[0].op.entry.billable, true);
  q.enqueue({ type: 'delete', id: t, workspaceId: 7 });
  assert.equal(q.count, 0);
});

test('consecutive updates of a real entry merge and keep the earliest _base', () => {
  const q = new OfflineQueue();
  q.enqueue({ type: 'update', id: 5, workspaceId: 7, patch: { description: 'b' }, base: { description: 'a' } });
  q.enqueue({ type: 'update', id: 5, workspaceId: 7, patch: { description: 'c', billable: true }, base: { description: 'b', billable: false } });
  assert.equal(q.count, 1);
  assert.deepEqual(q.items[0].op.patch, { description: 'c', billable: true });
  assert.deepEqual(q.items[0].op.base, { description: 'a', billable: false });
});

test('delete of a real entry drops its pending updates/stops', () => {
  const q = new OfflineQueue();
  q.enqueue({ type: 'update', id: 5, workspaceId: 7, patch: { description: 'b' }, base: { description: 'a' } });
  q.enqueue({ type: 'stop', id: 5, workspaceId: 7, at: 'x' });
  q.enqueue({ type: 'delete', id: 5, workspaceId: 7 });
  assert.deepEqual(q.items.map((i) => i.op.type), ['delete']);
});

test('replay sends in order, remaps temp ids and sends _base on edits', async () => {
  const q = new OfflineQueue();
  const t = q.allocateTempId();
  q.enqueue({ type: 'create', tempId: t, entry: E() });
  // a later op that targets the temp id after it has been sent (idMap known) must be remapped
  q.enqueue({ type: 'update', id: 55, workspaceId: 7, patch: { description: 'n' }, base: { description: 'o' } });
  q.enqueue({ type: 'delete', id: 56, workspaceId: 7 });
  const ex = fakeExec();
  const created = [];
  const r = await q.replay(ex, (tmp, e) => created.push([tmp, e.id]));
  assert.deepEqual(r, { status: 'synced', sent: 3, remaining: 0 });
  assert.deepEqual(ex.calls.map((c) => c[0]), ['create', 'update', 'delete']);
  assert.deepEqual(ex.calls[1].slice(2), [{ description: 'n' }, { description: 'o' }]);
  assert.deepEqual(created, [[t, 1000]]);
  assert.equal(q.resolve(t), 1000);
  assert.equal(q.count, 0);
});

test('ops queued against a temp id after the create was sent are remapped', async () => {
  const q = new OfflineQueue();
  const t = q.allocateTempId();
  q.enqueue({ type: 'create', tempId: t, entry: E() });
  const ex = fakeExec();
  await q.replay(ex);
  q.enqueue({ type: 'stop', id: t, workspaceId: 7, at: 'later' });
  const ex2 = fakeExec();
  await q.replay(ex2);
  assert.deepEqual(ex2.calls[0], ['stop', 1000, 'later']);
});

test('relaunch skips a create whose server ID was already saved', async () => {
  let saved;
  const queue = new OfflineQueue({ save: (snapshot) => { saved = structuredClone(snapshot); } });
  const tempId = queue.allocateTempId();
  queue.enqueue({ type: 'create', tempId, entry: E() });
  queue.enqueue({ type: 'delete', id: 8, workspaceId: 7 });
  let checkpoint;
  await queue.replay(fakeExec(), () => { checkpoint = saved; });
  const relaunched = new OfflineQueue({ load: () => checkpoint });
  assert.equal(relaunched.resolve(tempId), 1000);
  relaunched.enqueue({ type: 'stop', id: tempId, workspaceId: 7, at: '2026-10-22T10:00:00Z' });

  const executor = fakeExec();
  assert.equal((await relaunched.replay(executor)).status, 'synced');
  assert.deepEqual(executor.calls, [['delete', 8], ['stop', 1000, '2026-10-22T10:00:00Z']]);
});

test('a confirmed create can rebuild its snapshot if storage failed before queue removal', async () => {
  let disk;
  const persistence = { load: () => structuredClone(disk), save: (snapshot) => { disk = structuredClone(snapshot); } };
  const queue = new OfflineQueue(persistence);
  const tempId = queue.allocateTempId();
  queue.enqueue({ type: 'create', tempId, entry: E() });
  const executor = fakeExec();
  await assert.rejects(queue.replay(executor, null, { onApplied: () => { throw new Error('disk full'); } }), /disk full/);
  assert.equal(queue.resolve(tempId), 1000);
  assert.equal(queue.count, 1);
  const relaunched = new OfflineQueue(persistence);
  const restored = [];
  await relaunched.replay(executor, null, { onApplied: (op, reply) => restored.push([op.tempId, reply.id]) });
  assert.deepEqual(restored, [[tempId, 1000]]);
  assert.equal(executor.calls.length, 1);
});

test('transient failure keeps items and reports offline; later replay succeeds', async () => {
  const q = new OfflineQueue();
  q.enqueue({ type: 'delete', id: 1, workspaceId: 7 });
  q.enqueue({ type: 'delete', id: 2, workspaceId: 7 });
  let down = true;
  const ex = fakeExec({ delete: async () => { if (down) throw new ApiError('network', 'offline'); } });
  let r = await q.replay(ex);
  assert.equal(r.status, 'offline');
  assert.equal(r.remaining, 2);
  assert.equal(q.items[0].attempts, 1);
  down = false;
  r = await q.replay(ex);
  assert.equal(r.status, 'synced');
  assert.equal(r.sent, 2);
});

test('5xx transient, 400 permanent, 401 flagged unauthorized', async () => {
  for (const [err, status, unauth] of [[new ApiError('http', 'boom', 503), 'offline', false], [new ApiError('http', 'bad', 400), 'failed', false], [new ApiError('unauthorized', 'no', 403), 'failed', true]]) {
    const q = new OfflineQueue();
    q.enqueue({ type: 'delete', id: 1, workspaceId: 7 });
    const r = await q.replay(fakeExec({ delete: async () => { throw err; } }));
    assert.equal(r.status, status);
    assert.equal(!!r.unauthorized, unauth);
  }
});

test('delete of an already-deleted entry (404) counts as done', async () => {
  const q = new OfflineQueue();
  q.enqueue({ type: 'delete', id: 1, workspaceId: 7 });
  const r = await q.replay(fakeExec({ delete: async () => { throw new ApiError('http', 'gone', 404); } }));
  assert.equal(r.status, 'synced');
});

test('persistence round-trip keeps items, idMap and temp counter', async () => {
  let disk = null;
  const q = new OfflineQueue({ save: (o) => { disk = JSON.parse(JSON.stringify(o)); } });
  const t = q.allocateTempId();
  q.enqueue({ type: 'create', tempId: t, entry: E() });
  await q.replay(fakeExec({ create: async () => { throw new ApiError('network', 'x'); } }));
  const q2 = new OfflineQueue({ load: () => disk });
  assert.equal(q2.count, 1);
  assert.equal(q2.allocateTempId(), -2);
  assert.equal(q2.items[0].attempts, 1);
});

test('buildBase records server values for only the patched fields', () => {
  const server = { description: 'old', project_id: 3, billable: false, tag_ids: [1], start: 's', stop: 'e', extra: 1 };
  assert.deepEqual(buildBase(server, { description: 'new', billable: true }), { description: 'old', billable: false });
  assert.deepEqual(buildBase(server, { project_id: null }), { project_id: 3 });
  assert.deepEqual(buildBase({}, { description: 'x' }), { description: null });
});

test('effectivePatch drops unchanged fields', () => {
  assert.deepEqual(effectivePatch({ description: 'a', billable: true, tag_ids: [1] }, { description: 'a', billable: false, tag_ids: [1] }), { billable: false });
});
