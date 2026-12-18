import test from 'node:test';
import assert from 'node:assert/strict';
import * as entries from '../js/entries.js';

const native = {
  id: 20000000094, workspace_id: 1100001, user_id: 13301794, source: 'timetracker',
  project_id: 150000409, task_id: null, description: 'Parallel test', billable: true, tag_ids: [2, 1],
  start: '2026-11-09T09:00:00Z', stop: '2026-11-09T10:00:00Z', duration: 3600,
};
const imported = { ...native, id: 4618400254, source: 'toggl-import', tag_ids: [1, 2] };

test('incremental cache counts imported/native pairs once and retains originals when the import changes or disappears', async () => {
  if (!globalThis.navigator) globalThis.navigator = { onLine: true };
  const { cache, applyRemote, entriesList } = await import('../js/data.js');
  const { state } = await import('../js/state.js');
  const previous = [...cache.entries()], previousUser = state.user;
  cache.clear(); state.user = { id: native.user_id };
  try {
    applyRemote([native]);
    assert.deepEqual(entriesList().map((e) => e.id), [native.id]);
    applyRemote([imported]);
    assert.deepEqual(entriesList().map((e) => e.id), [imported.id]);
    assert.equal(cache.size, 2);
    applyRemote([{ ...imported, description: 'Different work' }]);
    assert.equal(entriesList().length, 2);
    applyRemote([imported]);
    applyRemote([{ ...imported, server_deleted_at: '2026-11-17T12:00:00Z' }]);
    assert.deepEqual(entriesList().map((e) => e.id), [native.id]);
  } finally {
    cache.clear(); for (const [id, e] of previous) cache.set(id, e);
    state.user = previousUser;
  }
});

test('mirror matching is exact, provenance-specific, order-independent and idempotent', () => {
  const collapse = entries.withoutImportMirrors;
  assert.deepEqual(collapse([native, imported]), [imported]);
  assert.deepEqual(collapse([imported, native]), [imported]);
  assert.deepEqual(collapse(collapse([native, imported])), [imported]);
  assert.deepEqual(collapse([native, { ...imported, start: '2026-11-09T10:00:00+01:00' }]), [
    { ...imported, start: '2026-11-09T10:00:00+01:00' },
  ]);
  for (const change of [
    { description: 'Other' }, { project_id: 2 }, { task_id: 9 }, { billable: false }, { tag_ids: [] },
    { user_id: 1 }, { workspace_id: 2 }, { start: '2026-11-09T09:01:00Z' },
    { stop: '2026-11-09T10:01:00Z' }, { duration: 3599 }, { stop: null, duration: -1 },
    { source: 'unknown' }, { source: undefined }, { source: null }, { server_deleted_at: '2026-11-17T12:00:00Z' },
  ]) {
    const rows = [native, { ...imported, ...change }];
    assert.deepEqual(collapse(rows), rows);
  }
  for (const extra of [{ ...native, id: native.id + 1 }, { ...imported, id: imported.id + 1 },
    { ...native, id: native.id + 1, source: null }]) {
    const rows = [native, imported, extra];
    assert.deepEqual(collapse(rows), rows);
  }
});

test('editing a legacy entry preserves unknown provenance instead of treating it as a native test copy', async () => {
  if (!globalThis.navigator) globalThis.navigator = { onLine: true };
  const { cache, applyRemote, entriesList, updateEntry } = await import('../js/data.js');
  const { state } = await import('../js/state.js');
  const previous = [...cache.entries()], previousUser = state.user, previousOnline = state.online, previousFetch = globalThis.fetch;
  const legacy = { ...native }; delete legacy.source;
  cache.clear(); state.user = { id: native.user_id }; state.online = true;
  try {
    applyRemote([legacy, imported]);
    globalThis.fetch = async () => new Response(JSON.stringify(legacy),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
    await updateEntry(legacy.id, { description: legacy.description });
    assert.equal(cache.get(legacy.id).source, undefined);
    assert.equal(entriesList().length, 2);
    applyRemote([{ ...native, source: null }]);
    assert.equal(cache.get(native.id).source, null);
    assert.equal(entriesList().length, 2);
  } finally {
    globalThis.fetch = previousFetch; state.online = previousOnline; state.user = previousUser;
    cache.clear(); for (const [id, e] of previous) cache.set(id, e);
  }
});

test('undoing deletion of an imported mirror reuses the surviving native record', async () => {
  if (!globalThis.navigator) globalThis.navigator = { onLine: true };
  const { cache, applyRemote, entriesList, restoreEntry } = await import('../js/data.js');
  const { state } = await import('../js/state.js');
  const previous = [...cache.entries()], previousUser = state.user, previousOnline = state.online, previousFetch = globalThis.fetch;
  let creates = 0;
  cache.clear(); state.user = { id: native.user_id }; state.online = true;
  try {
    globalThis.fetch = async () => {
      creates++;
      return new Response(JSON.stringify({ ...native, id: native.id + 1 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    applyRemote([native, imported]);
    applyRemote([{ ...imported, server_deleted_at: '2026-11-17T12:00:00Z' }]);
    assert.equal((await restoreEntry(imported)).id, native.id);
    assert.equal(creates, 0);
    assert.equal(cache.size, 1);
    assert.equal(entriesList().length, 1);
    applyRemote([imported]);
    assert.equal(entriesList().length, 1);
    assert.equal((await restoreEntry(imported)).id, imported.id);
    assert.equal(creates, 0);
    assert.equal(cache.size, 2);
  } finally {
    globalThis.fetch = previousFetch; state.online = previousOnline; state.user = previousUser;
    cache.clear(); for (const [id, e] of previous) cache.set(id, e);
  }
});

test('an explicit Duplicate remains counted through an edit and a metadata refresh', async () => {
  if (!globalThis.navigator) globalThis.navigator = { onLine: true };
  const { cache, applyRemote, entriesList, duplicateEntry, updateEntry } = await import('../js/data.js');
  const { state } = await import('../js/state.js');
  const previous = [...cache.entries()], previousUser = state.user, previousOnline = state.online, previousFetch = globalThis.fetch;
  const copy = { ...native, id: native.id + 1 }; delete copy.source;
  cache.clear(); state.user = { id: native.user_id }; state.online = true;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(copy),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
    applyRemote([native, imported]);
    await duplicateEntry(imported.id);
    assert.equal(entriesList().length, 2);
    assert.equal(entriesList().reduce((n, row) => n + row.duration, 0), 7200);
    await updateEntry(copy.id, { description: copy.description });
    assert.equal(entriesList().length, 2);
    applyRemote([{ ...copy, source: 'timetracker', created_with: 'duplicate' }]);
    assert.equal(entriesList().length, 2);
  } finally {
    globalThis.fetch = previousFetch; state.online = previousOnline; state.user = previousUser;
    cache.clear(); for (const [id, e] of previous) cache.set(id, e);
  }
});

test('Undo preserves an intentional Duplicate when restoring it beside an imported/native pair', async () => {
  if (!globalThis.navigator) globalThis.navigator = { onLine: true };
  const { cache, applyRemote, entriesList, restoreEntry } = await import('../js/data.js');
  const { state } = await import('../js/state.js');
  const previous = [...cache.entries()], previousUser = state.user, previousOnline = state.online, previousFetch = globalThis.fetch;
  const deliberate = { ...native, id: native.id + 1, created_with: 'duplicate' };
  cache.clear(); state.user = { id: native.user_id }; state.online = true;
  try {
    let body;
    globalThis.fetch = async (_url, opts) => {
      assert.equal(_url.split('?')[0], '/api/v9/workspaces/' + native.workspace_id + '/offline-replay/v1');
      body = JSON.parse(opts.body);
      return new Response(JSON.stringify({ ...native, id: native.id + 2 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    applyRemote([native, imported, deliberate]);
    assert.equal(entriesList().length, 2);
    applyRemote([{ ...deliberate, server_deleted_at: '2026-11-17T12:00:00Z' }]);
    assert.equal(entriesList().length, 1);
    await restoreEntry(deliberate);
    assert.equal(body.created_with, 'duplicate');
    assert.equal(entriesList().length, 2);
    assert.equal(entriesList().reduce((n, row) => n + row.duration, 0), 7200);
  } finally {
    globalThis.fetch = previousFetch; state.online = previousOnline; state.user = previousUser;
    cache.clear(); for (const [id, e] of previous) cache.set(id, e);
  }
});
