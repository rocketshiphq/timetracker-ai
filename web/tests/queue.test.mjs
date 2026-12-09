import test from 'node:test';
import assert from 'node:assert/strict';
import { OfflineQueue, newTempId, isTempId, resolveId, syncState } from '../js/queue.js';

const mem = () => { let data = []; return { load: () => JSON.parse(JSON.stringify(data)), save: (d) => { data = JSON.parse(JSON.stringify(d)); }, get data() { return data; } }; };
const netErr = () => Object.assign(new Error('offline'), { network: true });

test('temp ids', () => {
  const a = newTempId(), b = newTempId();
  assert.notEqual(a, b); assert.ok(isTempId(a)); assert.ok(!isTempId(12));
  assert.equal(resolveId(a, { [a]: 99 }), 99); assert.equal(resolveId(5, {}), 5); assert.equal(resolveId(a, {}), a);
});
test('queue persists and replays in order with id mapping', async () => {
  const st = mem(); const q = new OfflineQueue(st);
  const t = newTempId();
  await q.push({ type: 'create', tempId: t, body: { d: 1 } });
  await q.push({ type: 'stop', id: t, stop: 'x' });
  assert.equal(st.data.length, 2);
  assert.equal(await new OfflineQueue(st).size(), 2, 'a new instance sees persisted ops');
  const seen = [];
  const res = await q.replay(async (op, idMap) => { seen.push([op.type, resolveId(op.id, idMap)]); return op.type === 'create' ? { id: 555 } : {}; });
  assert.deepEqual(seen, [['create', undefined], ['stop', 555]]);
  assert.equal(res.idMap[t], 555); assert.equal(res.remaining, 0); assert.equal(st.data.length, 0);
});
test('network failure keeps remaining ops; other errors drop only that op', async () => {
  const st = mem(); const q = new OfflineQueue(st);
  await q.push({ type: 'a' }); await q.push({ type: 'b' }); await q.push({ type: 'c' });
  let calls = 0;
  let r = await q.replay(async (op) => { calls++; if (op.type === 'a') throw new Error('400 bad'); if (op.type === 'b') throw netErr(); return {}; });
  assert.equal(calls, 2); assert.equal(r.failed.length, 1); assert.equal(r.failed[0].op.type, 'a'); assert.equal(r.remaining, 2);
  r = await q.replay(async () => ({}));
  assert.equal(r.remaining, 0); assert.equal(r.done.length, 2);
});
test('expired sessions preserve the rejected operation and all later operations', async () => {
  const q = new OfflineQueue(mem());
  await q.push({ type: 'stop', id: 100 });
  await q.push({ type: 'delete', id: 200 });

  const seen = [];
  const r = await q.replay(async (op) => {
    seen.push(op.type);
    throw Object.assign(new Error('Sign in again'), { sessionExpired: true });
  });

  assert.deepEqual(seen, ['stop']);
  assert.equal(r.sessionExpired, true);
  assert.equal(r.remaining, 2);
  assert.deepEqual(r.failed, []);
  assert.deepEqual((await q.list()).map((op) => op.type), ['stop', 'delete']);
});
for (const retryFlag of ['network', 'sessionExpired']) {
  test(`replay after ${retryFlag} uses persisted server ids for pending operations`, async () => {
    const st = mem();
    const q = new OfflineQueue(st);
    const tempId = newTempId();
    await q.push({ type: 'create', tempId, body: {} });
    await q.push({ type: 'stop', id: tempId });
    await q.push({ type: 'update', id: tempId, body: { description: 'Updated' } });

    const interrupted = await q.replay(async (op) => {
      if (op.type === 'create') return { id: 555 };
      throw Object.assign(new Error('Replay interrupted'), { [retryFlag]: true });
    });
    assert.equal(interrupted.idMap[tempId], 555);
    assert.equal(interrupted.remaining, 2);

    const seen = [];
    const resumed = await new OfflineQueue(st).replay(async (op, idMap) => {
      seen.push([op.type, resolveId(op.id, idMap)]);
    });
    assert.deepEqual(seen, [['stop', 555], ['update', 555]]);
    assert.deepEqual(resumed.failed, []);
    assert.equal(resumed.remaining, 0);
  });
}
test('syncState', () => {
  assert.equal(syncState({ online: false, pending: 0 }).key, 'offline');
  assert.match(syncState({ online: false, pending: 2 }).label, /2 queued/);
  assert.equal(syncState({ online: true, pending: 1 }).key, 'syncing');
  assert.equal(syncState({ online: true, pending: 0, syncing: true }).label, 'Syncing');
  assert.equal(syncState({ online: true, pending: 0 }).label, 'Synced');
});
