// Time entry data layer: cache, optimistic updates, offline queue and sync with the server.
import { api, get, post, patch, del, ApiError } from './api.js';
import { state, emit, on, projectById } from './state.js';
import { OfflineQueue, newTempId, isTempId, nextQueuedAt, resolveId } from './queue.js';
import { browserQueueStorage } from './offline.js';
import { endMs, isRunning, startMs, baseFor, parseKept, toPatch, withProjectAssignmentDefault, withoutImportMirrors } from './entries.js';
import { addDays, startOfDayMs, dayKey } from './time.js';
import { missingRequired, requiredMessage } from './required.js';

export const cache = new Map();   // id -> entry (non-deleted)
export const queue = new OfflineQueue(browserQueueStorage);
let lastSyncEpoch = 0;
let replaying = false;
let stopReplay = null;
let runningRequest = 0;
const stopRequests = new Map();
const settledStops = new Map();

const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const ws = () => state.wid;

export function entriesList() { return withoutImportMirrors([...cache.values()]); }
export function entriesInRange(loMs, hiMs, now = Date.now()) {
  return entriesList().filter((e) => startMs(e) < hiMs && endMs(e, now) > loMs);
}
export function latestStopMs(beforeMs = Infinity) {
  let best = null;
  for (const e of cache.values()) {
    if (isRunning(e)) continue;
    const t = Date.parse(e.stop);
    if (t <= beforeMs && (best === null || t > best)) best = t;
  }
  return best;
}

function assertRequired(fields, wid = ws()) {
  const workspace = state.session?.workspaces.find((w) => w.id === wid);
  const msg = requiredMessage(missingRequired(workspace?.required_fields || [], fields));
  if (msg) throw new ApiError(msg, 400);
}
/** Apply entries pushed from the server (live stream) or fetched elsewhere. */
export function applyRemote(list) { merge(list); }

function stopPrefix() { return `tt.stop.${state.user?.id}.`; }
function stopKey(entry) { return `${stopPrefix()}${entry.workspace_id}.${entry.id}`; }

function pendingStops() {
  const intents = new Map();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(stopPrefix())) continue;
      const intent = JSON.parse(localStorage.getItem(key));
      if (intent?.entry && intent.userId === state.user?.id && key === stopKey(intent.entry)) intents.set(key, intent);
    }
  } catch { /* Browser storage can be unavailable. */ }
  return intents;
}
export function hasPendingStops() { return pendingStops().size > 0; }

export async function hasUnsyncedChanges() {
  return state.syncing || stopRequests.size > 0 || hasPendingStops() ||
    (await queue.size()) > 0 || (await browserQueueStorage.load()).length > 0;
}

function stoppedLocally(entry, stop) {
  const end = Math.max(Date.parse(stop), startMs(entry));
  return { ...entry, stop: iso(end), duration: Math.floor((end - startMs(entry)) / 1000), _pendingStop: true };
}

function restorePendingStops() {
  for (const [key, intent] of pendingStops()) {
    const entry = cache.get(intent.entry.id) || intent.entry;
    if (settledStops.has(key)) continue;
    if (isRunning(entry)) cache.set(entry.id, stoppedLocally(entry, intent.stop));
    else if (!entry._pendingStop) settledStops.set(key, entry);
  }
  refreshCurrent();
  emit('entries');
}

function staleStop(entry) {
  const settled = settledStops.get(stopKey(entry));
  return settled && (entry.at < settled.at || (isRunning(entry) && (!entry.at || entry.at === settled.at)));
}

function merge(list) {
  const intents = pendingStops();
  for (const e of list) {
    if (e.user_id && state.user && e.user_id !== state.user.id) continue;
    const key = stopKey(e);
    const existing = cache.get(e.id);
    // A stop response can arrive before a read or stream event carrying an older running snapshot.
    if (staleStop(e) || (existing?.at && e.at && e.at < existing.at)) continue;
    for (const key of ['source', 'created_with']) {
      if (e[key] === undefined && existing?.[key] !== undefined) e[key] = existing[key];
    }
    const intent = intents.get(key);
    if (intent && (e.server_deleted_at || !isRunning(e))) settledStops.set(key, e);
    if (e.server_deleted_at) cache.delete(e.id);
    else if (intent && isRunning(e)) cache.set(e.id, stoppedLocally(e, intent.stop));
    else cache.set(e.id, e);
  }
  refreshCurrent();
  emit('entries');
}
export function refreshCurrent() {
  const running = [...cache.values()].filter(isRunning).sort((a, b) =>
    startMs(b) - startMs(a) || Number(isTempId(b.id)) - Number(isTempId(a.id)) ||
    String(b.id).localeCompare(String(a.id), undefined, { numeric: true }));
  const cur = running[0] || null;
  const changed = running.length !== state.running.length || running.some((entry, i) => entry !== state.running[i]);
  state.running = running;
  state.current = cur;
  if (changed) emit('current');
  return cur;
}

/** Load entries between two day keys (inclusive) from the server into the cache. */
export async function loadRange(startKey, endKey) {
  try {
    const rows = await get('/api/v9/me/time_entries', { start_date: startKey, end_date: endKey, meta: true, include_import_mirrors: true, include_overlaps: true });
    // Drop cached non-running server entries that no longer overlap the range.
    const lo = startOfDayMs(startKey, state.tz), hi = startOfDayMs(addDays(endKey, 1), state.tz);
    const ids = new Set(rows.map((r) => r.id));
    for (const [id, e] of cache) if (!isTempId(id) && !ids.has(id) && !isRunning(e) && !e._pendingStop && startMs(e) < hi && (startMs(e) >= lo || endMs(e) > lo)) cache.delete(id);
    merge(rows);
    return true;
  } catch (e) { if (e.network) return false; throw e; }
}
export async function loadHistory() {
  try {
    const rows = await get('/api/v9/me/time_entries', { before: iso(Date.now() + 86400000), meta: true, include_import_mirrors: true });
    merge(rows);
  } catch (e) { if (!e.network) throw e; }
}
export async function loadCurrent() {
  const request = ++runningRequest;
  const userId = state.user?.id;
  const before = new Map([...cache].filter(([id, e]) => isRunning(e) && !isTempId(id)));
  try {
    const rows = await get('/api/v9/me/time_entries/running');
    if (request !== runningRequest || userId !== state.user?.id || rows.some((e) => e.user_id && e.user_id !== userId)) return;
    const ids = new Set(rows.map((e) => e.id));
    for (const [id, e] of before) {
      if (!ids.has(id) && cache.get(id) === e) cache.delete(id);
    }
    merge(rows.filter((e) => cache.has(e.id) || !before.has(e.id)).map((e) => decorate(e)));
  } catch (e) { if (!e.network) throw e; }
}

/** Incremental sync of changes made elsewhere (other devices). */
export async function syncSince() {
  if (!state.online || replaying) return;
  const t0 = Math.floor(Date.now() / 1000);
  try {
    const rows = await get('/api/v9/me/time_entries', { since: lastSyncEpoch || t0 - 30, meta: true });
    lastSyncEpoch = t0 - 10;
    if (rows && rows.length) merge(rows);
    if (state.syncFailed) { state.syncFailed = false; }
  } catch (e) {
    if (e.network) { state.online = false; emit('sync'); }
  }
}

// ------------------------------------------------------------------------------ queue plumbing
async function updatePending() {
  state.pending = (await queue.size()) + pendingStops().size;
  emit('sync');
}
function isNetwork(e) { return e instanceof ApiError && e.network; }

function applyIdMap(idMap) {
  for (const [tmp, real] of Object.entries(idMap)) {
    const e = cache.get(tmp);
    if (e) { cache.delete(tmp); cache.set(real, { ...e, id: real }); }
    emit('entry-id', { previous: tmp, id: real });
  }
}

async function send(op, idMap) {
  const wid = op.wid;
  const id = resolveId(op.id, idMap);
  switch (op.type) {
    case 'create': return post(`/api/v9/workspaces/${wid}/time_entries`, op.body);
    case 'update': return putEntry(`/api/v9/workspaces/${wid}/time_entries/${id}`, op.base ? { ...op.body, _base: op.base } : op.body);
    case 'stop': return requestStop(wid, id, op.stop, op.userId);
    case 'delete': return del(`/api/v9/workspaces/${wid}/time_entries/${id}`);
    default: throw new Error(`unknown op ${op.type}`);
  }
}

/** PUT an entry; reports fields where the server kept a newer value from another device. */
async function putEntry(path, body) {
  const res = await api('PUT', path, body, { raw: true });
  const kept = parseKept(res.headers.get('X-TT-Merge-Kept-Server'));
  if (kept.length) emit('merge-kept', kept);
  return res.json();
}

export async function replayQueue() {
  if (!hasPendingStops()) await replayQueuedOperations();
}

async function replayQueuedOperations(before) {
  if (replaying || !state.online || !(await queue.size()) || replaying) return;
  if (before == null && hasPendingStops()) return;
  replaying = true; state.syncing = true; emit('sync');
  let res;
  try {
    res = await queue.replay(send, (op) => before == null ? !hasPendingStops() : op.queuedAt <= before);
    applyIdMap(res.idMap);
    for (const f of res.failed) emit('toast-error', `Could not sync an offline change: ${f.error}`);
    if (res.remaining && !res.sessionExpired && !res.paused) state.online = false;
  } finally {
    replaying = false; state.syncing = false;
    await updatePending();
  }
  if (before != null) return res;
  try {
    await loadCurrent();
    await loadRange(addDays(todayK(), -14), todayK()).catch(() => {});
    emit('entries');
  } catch { /* ignore */ }
}
const todayK = () => dayKey(Date.now(), state.tz);

async function enqueue(op) {
  await queue.push({ wid: ws(), ...(op.type === 'stop' ? { userId: state.user?.id } : {}), ...op });
  await updatePending();
}

function goOffline(e) {
  if (isNetwork(e) && state.online) { state.online = false; emit('sync'); }
}

// ------------------------------------------------------------------------------ build bodies
function baseBody(f) {
  const b = {
    description: f.description || '', project_id: f.project_id ?? null, task_id: f.task_id ?? null,
    tag_ids: f.tag_ids || [],
    created_with: f.created_with === 'duplicate' ? 'duplicate' : 'timetracker-web',
  };
  if (f.billable != null || b.project_id == null) b.billable = f.billable ?? true;
  return b;
}
function localEntry(id, body, startMsV, stopMsV) {
  const running = stopMsV == null;
  return {
    id, workspace_id: ws(), project_id: body.project_id ?? null, task_id: body.task_id ?? null,
    billable: body.billable ?? !!projectById(body.project_id)?.billable,
    start: iso(startMsV), stop: running ? null : iso(stopMsV), duration: running ? -Math.floor(startMsV / 1000) : Math.round((stopMsV - startMsV) / 1000),
    description: body.description || '', tag_ids: body.tag_ids || [], tags: (body.tag_ids || []).map((t) => (state.tags.find((x) => x.id === t) || {}).name).filter(Boolean),
    user_id: state.user.id, source: 'timetracker', created_with: body.created_with, server_deleted_at: null, _local: true,
  };
}
function decorate(e, createdSource) {
  if (e.source === undefined) e.source = cache.get(e.id)?.source !== undefined ? cache.get(e.id).source : createdSource;
  if (e.created_with === undefined && cache.get(e.id)?.created_with !== undefined) e.created_with = cache.get(e.id).created_with;
  const p = e.project_id ? projectById(e.project_id) : null;
  if (p) { e.project_name = p.name; e.project_color = p.color; e.client_name = p.client_name; }
  return e;
}

// ------------------------------------------------------------------------------ operations
/** Start an independent timer now or at the requested time. */
export async function startTimer(fields = {}, startAt = Date.now()) {
  const body = { ...baseBody(fields), start: iso(startAt), duration: -1 };
  if (state.online) {
    try {
      const e = await post(`/api/v9/workspaces/${ws()}/time_entries`, body);
      merge([decorate(e, 'timetracker')]);
      return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  const tmp = newTempId();
  const le = decorate(localEntry(tmp, body, startAt, null));
  cache.set(tmp, le);
  await enqueue({ type: 'create', tempId: tmp, body });
  refreshCurrent(); emit('entries');
  return le;
}

function requestStop(wid, id, stop, userId) {
  const query = new URLSearchParams();
  if (stop) query.set('at', stop);
  if (userId != null) query.set('expected_user_id', userId);
  const suffix = query.size ? `?${query}` : '';
  return patch(`/api/v9/workspaces/${wid}/time_entries/${id}/stop${suffix}`);
}

function acceptStop(key, entry) {
  if (staleStop(entry)) return;
  merge([decorate(entry)]);
  settledStops.set(key, entry);
}

function retryableStop(err) {
  return err.sessionExpired || isNetwork(err) || err.status === 409 || err.status >= 500;
}

function rejectPendingStop(key, entry, removeEntry) {
  localStorage.removeItem(key);
  const projected = cache.get(entry.id);
  if (!projected?._pendingStop) return;
  if (removeEntry) {
    settledStops.set(key, entry);
    cache.delete(entry.id);
  } else {
    const { _pendingStop, ...running } = projected;
    cache.set(entry.id, { ...running, stop: null, duration: -Math.floor(startMs(running) / 1000) });
  }
  refreshCurrent();
  emit('entries');
}

export function replayPendingStops(session) {
  if (!stopReplay && state.online && hasPendingStops()) {
    stopReplay = syncPendingStops(session).finally(() => { stopReplay = null; });
  }
  return stopReplay;
}

async function syncPendingStops(session) {
  try {
    session ||= await get('/tt/v1/session');
    const userId = session?.user?.id;
    if (userId == null || userId !== state.user?.id || !Array.isArray(session.workspaces)) return;
    const intents = [...pendingStops()].sort(([, a], [, b]) => a.queuedAt - b.queuedAt);
    for (const [key, { entry, stop, queuedAt }] of intents) {
      if (userId !== state.user?.id) break;
      if (!session.workspaces.some((w) => w.id === entry.workspace_id)) {
        rejectPendingStop(key, entry, true);
        emit('toast-error', 'Could not sync a timer stop because you no longer have access to its workspace.');
        continue;
      }
      if (stopRequests.has(key)) break;
      if (queuedAt != null) {
        const previous = await replayQueuedOperations(queuedAt);
        if (!state.online || replaying || previous?.sessionExpired) break;
      }
      let result;
      try {
        result = await requestStop(entry.workspace_id, entry.id, stop, userId);
      } catch (err) {
        if (retryableStop(err)) throw err;
        rejectPendingStop(key, entry, err.status === 404);
        emit('toast-error', `Could not sync a timer stop: ${err.message}`);
        continue;
      }
      acceptStop(key, result);
      localStorage.removeItem(key);
    }
  } catch (err) {
    goOffline(err);
    if (!err.sessionExpired && !isNetwork(err) && err.status !== 409) emit('toast-error', `Could not sync a timer stop: ${err.message}`);
  } finally {
    await updatePending();
  }
}

async function stopCurrent(cur, at, key, userId) {
  const stop = iso(Math.max(at, startMs(cur)));
  if (!isTempId(cur.id)) {
    let intent;
    try {
      intent = JSON.parse(localStorage.getItem(key));
      if (!intent) {
        const next = { userId, entry: cur, stop, queuedAt: nextQueuedAt() };
        localStorage.setItem(key, JSON.stringify(next));
        intent = next;
      }
    } catch { /* A signed-in stop can still succeed when browser storage is disabled. */ }
    const saveError = () => new ApiError('The timer stop could not be saved on this device. Reconnect and try again.', 0);
    if (state.user?.id !== userId) return null;
    if (intent) {
      restorePendingStops();
      void updatePending();
      if (!state.online || await queue.size()) {
        await updatePending();
        return cache.get(cur.id);
      }
    }
    if (!state.online) throw saveError();
    let entry;
    try {
      entry = await requestStop(cur.workspace_id, cur.id, intent?.stop || stop, userId);
    } catch (err) {
      if (intent) {
        if (retryableStop(err)) {
          goOffline(err);
          await updatePending();
          return state.user?.id === userId ? cache.get(cur.id) : null;
        }
        rejectPendingStop(key, cur, err.status === 404);
        await updatePending();
        throw err;
      }
      goOffline(err);
      if (err.sessionExpired || isNetwork(err)) throw saveError();
      throw err;
    }
    if (state.user?.id === userId) acceptStop(key, entry);
    if (intent) {
      localStorage.removeItem(key);
      await updatePending();
    }
    return entry;
  }
  const local = { ...cur, stop, duration: Math.floor((Date.parse(stop) - startMs(cur)) / 1000) };
  cache.set(cur.id, local);
  await enqueue({ type: 'stop', id: cur.id, wid: cur.workspace_id, stop });
  refreshCurrent(); emit('entries');
  return local;
}

export async function stopTimer(at = Date.now(), id = state.current?.id) {
  const cur = cache.get(id);
  if (!cur) return null;
  const key = stopKey(cur);
  if (stopRequests.has(key)) return stopRequests.get(key);
  if (pendingStops().has(key)) {
    restorePendingStops();
    return cache.get(cur.id);
  }
  if (!isRunning(cur)) return cur;
  assertRequired(cur, cur.workspace_id);
  const userId = state.user?.id;
  const request = Promise.resolve().then(() => stopCurrent(cur, at, key, userId));
  stopRequests.set(key, request);
  try { return await request; } finally { stopRequests.delete(key); }
}

/** Manual / back-dated entry. */
export async function createEntry(fields, startAt, stopAt) {
  assertRequired(fields);
  const body = { ...baseBody(fields), start: iso(startAt), stop: iso(stopAt), duration: Math.round((stopAt - startAt) / 1000) };
  if (state.online) {
    try {
      const e = await post(`/api/v9/workspaces/${ws()}/time_entries`, body);
      if (body.created_with === 'duplicate') e.created_with = 'duplicate';
      cache.set(e.id, decorate(e, 'timetracker')); emit('entries'); return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  const tmp = newTempId();
  const le = decorate(localEntry(tmp, body, startAt, stopAt));
  cache.set(tmp, le);
  await enqueue({ type: 'create', tempId: tmp, body });
  emit('entries');
  return le;
}

/** changes may include description, project_id, task_id, tag_ids, billable, start (iso), stop (iso), duration. */
export async function updateEntry(id, changes) {
  const body = withProjectAssignmentDefault(changes);
  const old = cache.get(id);
  const base = baseFor(changes, old && old._serverBase, old);
  const optimistic = decorate({ ...old, ...changes });
  if (body._billable_on_assignment && !old?.project_id && !old?.billable && !('billable' in changes)) {
    optimistic.billable = !!projectById(changes.project_id)?.billable;
  }
  optimistic._serverBase = { ...(old && old._serverBase), ...Object.fromEntries(Object.entries(base).filter(([k]) => !(old && old._serverBase && k in old._serverBase))) };
  if (changes.start || changes.stop) {
    const s = Date.parse(optimistic.start);
    if (optimistic.stop) optimistic.duration = Math.round((Date.parse(optimistic.stop) - s) / 1000);
  }
  if (changes.tag_ids) optimistic.tags = changes.tag_ids.map((t) => (state.tags.find((x) => x.id === t) || {}).name).filter(Boolean);
  if (state.online && !isTempId(id)) {
    try {
      const e = await putEntry(`/api/v9/workspaces/${old ? old.workspace_id : ws()}/time_entries/${id}`, { ...body, _base: base });
      merge([decorate({ ...e, project_name: optimistic.project_name })]);
      return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  cache.set(id, optimistic);
  await enqueue({ type: 'update', id, body, base });
  refreshCurrent(); emit('entries');
  return optimistic;
}

export async function deleteEntry(id) {
  const old = cache.get(id);
  if (state.online && !isTempId(id)) {
    try { await del(`/api/v9/workspaces/${old ? old.workspace_id : ws()}/time_entries/${id}`); cache.delete(id); refreshCurrent(); emit('entries'); return old; }
    catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  cache.delete(id);
  await enqueue({ type: 'delete', id });
  refreshCurrent(); emit('entries');
  return old;
}

/** Recreate a deleted entry (undo). */
export async function restoreEntry(old) {
  if (cache.has(old.id)) return cache.get(old.id);
  if (old.source === 'toggl-import') {
    const rows = [...cache.values()];
    const projected = new Set(withoutImportMirrors([...rows, old]).map((e) => e.id));
    const mirror = rows.find((e) => e.source === 'timetracker' && !projected.has(e.id) &&
      withoutImportMirrors([old, e]).length === 1);
    if (mirror) return mirror;
  }
  const fields = { description: old.description, project_id: old.project_id, task_id: old.task_id, tag_ids: old.tag_ids,
    billable: old.billable, created_with: old.created_with === 'duplicate' ? 'duplicate' : undefined };
  if (isRunning(old)) return startTimer(fields, startMs(old));
  return createEntry(fields, startMs(old), Date.parse(old.stop));
}

export async function bulkPatch(ids, changes) {
  const ops = toPatch(withProjectAssignmentDefault(changes));
  const res = await patch(`/api/v9/workspaces/${ws()}/time_entries/${ids.join(',')}`, ops);
  await syncSince();
  const rows = await get('/api/v9/me/time_entries', { since: Math.floor(Date.now() / 1000) - 5, meta: true }).catch(() => []);
  merge(rows);
  return res;
}
export async function bulkDelete(ids) {
  const olds = ids.map((i) => cache.get(i)).filter(Boolean);
  for (const id of ids) { try { await deleteEntry(id); } catch (e) { emit('toast-error', e.message); } }
  return olds;
}

export async function duplicateEntry(id, startIsoV) {
  const e = await post(`/tt/v1/workspaces/${ws()}/time_entries/${id}/duplicate`, { start: startIsoV, billable: true });
  cache.set(e.id, decorate({ ...e, created_with: 'duplicate' }, 'timetracker')); emit('entries'); return e;
}
export async function splitEntry(id, atMs) {
  const wid = cache.get(id)?.workspace_id ?? ws();
  const res = await post(`/tt/v1/workspaces/${wid}/time_entries/${id}/split`, { at: iso(atMs) });
  merge(res.map((e) => decorate(e, e.id !== id ? 'timetracker' : undefined)));
  return res;
}

export function entryFields(e) {
  return { description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids || [] };
}

const PERSIST_KEY = () => `tt.entries.${state.user ? state.user.id : 0}`;
let persistTimer = null;
function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      const list = [...cache.values()].filter((e) => !e._pendingStop).sort((a, b) => startMs(b) - startMs(a)).slice(0, 600);
      localStorage.setItem(PERSIST_KEY(), JSON.stringify(list));
    } catch { /* quota or disabled: offline restore is best effort */ }
  }, 1500);
}
function restorePersisted() {
  try {
    for (const e of JSON.parse(localStorage.getItem(PERSIST_KEY()) || '[]')) if (!cache.has(e.id)) cache.set(e.id, e);
    refreshCurrent(); emit('entries');
  } catch { /* ignore */ }
}

export async function initData() {
  on('entries', persistSoon);
  restorePendingStops();
  await updatePending();
  if (!state.online) restorePersisted();
  await loadCurrent().catch(() => {});
  if (!state.online) restorePersisted();
  else if (state.pending) {
    await replayPendingStops();
    await replayQueue();
  }
  lastSyncEpoch = Math.floor(Date.now() / 1000) - 10;
}
export { iso };
