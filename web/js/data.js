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
export const projectRequiredMessage = 'Not recorded. Choose a project and try again.';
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
  const pending = await queue.list();
  state.pending = pending.length + pendingStops().size;
  state.pendingProject = pending.some(needsProject);
  emit('sync');
}
function isNetwork(e) { return e instanceof ApiError && e.network; }
const needsProject = (op) => op.type === 'create' && !op.body?.project_id;

function applyIdMap(idMap) {
  for (const [tmp, real] of Object.entries(idMap)) {
    const e = cache.get(tmp);
    if (e) { cache.delete(tmp); cache.set(real, { ...e, id: real }); }
    emit('entry-id', { previous: tmp, id: real });
  }
}

const receiptIdPattern = /^tmp-[0-9a-f]{32}$/;
async function createWithReceipt(op, userId) {
  let response;
  try {
    response = await post(`/api/v9/workspaces/${op.wid}/offline-replay/v1`, op.body, {
      raw: true,
      query: { expected_user_id: userId, operation: 'create', offline_id: op.receiptId },
    });
  } catch (err) {
    if (err.status >= 500) err.network = true;
    throw err;
  }
  let entry;
  try {
    entry = await response.json();
  } catch {
    throw new ApiError('The saved entry response was interrupted.', 0, true);
  }
  if (!Number.isSafeInteger(entry?.id) || entry.id <= 0 ||
      entry.user_id !== userId || entry.workspace_id !== op.wid) {
    throw new ApiError('The server could not confirm the saved entry.', 409);
  }
  return entry;
}

async function safeReceiptId(op, userId) {
  // The old web writer had no receipt. Keep the draft if a server entry may be its original write.
  const start = Date.parse(op.body.start);
  if (!Number.isFinite(start)) throw new ApiError('The original start time could not be verified.', 400);
  const second = Math.floor(start / 1000) * 1000;
  const rows = await get('/api/v9/me/time_entries', { start_date: iso(second), end_date: iso(second + 1000) });
  if (state.user?.id !== userId || !Array.isArray(rows) || rows.some((entry) => entry.user_id !== userId)) {
    throw new ApiError('The original entry could not be verified. Reopen Time Tracker and try again.', 409);
  }
  if (rows.some((entry) => entry.workspace_id === op.wid && !entry.server_deleted_at)) {
    const error = new ApiError('There is already a server entry at this start time. Review it before retrying the saved draft.', 409);
    error.deferCreate = true;
    throw error;
  }
  // A retry or another tab must use the same receipt even if the local acknowledgement was lost.
  if (receiptIdPattern.test(op.receiptId)) return op.receiptId;
  if (receiptIdPattern.test(op.tempId)) return op.tempId;
  const key = new TextEncoder().encode(JSON.stringify([userId, op.wid, op.tempId]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', key));
  return 'tmp-' + [...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function send(op, idMap, userId) {
  const wid = op.wid;
  const id = resolveId(op.id, idMap);
  switch (op.type) {
    case 'create':
      try {
        if (!op.receiptId) {
          const receiptId = await safeReceiptId(op, userId);
          const prepared = { ...op, receiptId, userId };
          if (!await queue.replaceCreate(op, prepared)) {
            throw new ApiError('The saved entry changed. Reopen it and try again.', 409);
          }
          op = prepared;
        }
        if (state.user?.id !== userId) throw new ApiError('The signed-in account changed. Reopen Time Tracker.', 409);
        return await createWithReceipt(op, userId);
      } catch (err) {
        // A deleted receipt cannot succeed again. Preserve any local edits for
        // review without blocking independent timers or recreating a deleted row.
        if (err.status === 410 && op.receiptId) err.deferCreate = true;
        if (err.deferCreate && state.user?.id === userId) err.verifiedOwner = userId;
        err.keepQueued = true;
        throw err;
      }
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
  const userId = state.user?.id;
  if (userId == null || replaying || !state.online || !(await queue.size()) || replaying || state.user?.id !== userId) return;
  if (before == null && hasPendingStops()) return;
  replaying = true; state.syncing = true; emit('sync');
  let res;
  try {
    const persisted = persistedEntries(userId);
    // A standalone legacy mutation has no proof of ownership. Only a verified
    // parent create can attribute an old dependent edit when remapping its ID.
    const unownedMutation = (op) => op.type !== 'create' && op.userId !== userId;
    const unownedCreate = (op) => op.type === 'create' && !ownsQueuedCreate(op, userId, persisted);
    const heldCreates = new Set((await queue.list()).filter((op) =>
      needsProject(op) || unownedCreate(op)).map((op) => op.tempId));
    res = await queue.replay((op, idMap) => send(op, idMap, userId),
      (op) => state.user?.id === userId && (before == null ? !hasPendingStops() : op.queuedAt <= before),
      (op) => unownedMutation(op) || unownedCreate(op) || heldCreates.has(op.tempId ?? op.id));

    if (state.user?.id !== userId) return;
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
  await queue.push({ wid: ws(), userId: state.user?.id, ...op });
  await updatePending();
}

function goOffline(e) {
  if (isNetwork(e) && state.online) { state.online = false; emit('sync'); }
}

// ------------------------------------------------------------------------------ build bodies
function baseBody(f) {
  if (!f.project_id) throw new ApiError(projectRequiredMessage, 400);
  const b = {
    description: f.description || '', project_id: f.project_id ?? null, task_id: f.task_id ?? null,
    tag_ids: f.tag_ids || [],
    created_with: f.created_with === 'duplicate' ? 'duplicate' : 'timetracker-web',
  };
  if (f.billable != null) b.billable = f.billable;
  return b;
}
function localEntry(id, body, startMsV, stopMsV, wid = ws()) {
  const running = stopMsV == null;
  return {
    id, workspace_id: wid, project_id: body.project_id ?? null, task_id: body.task_id ?? null,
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
export async function startTimer(fields = {}, startAt = Date.now(), wid = ws()) {
  const userId = state.user?.id;
  const body = { ...baseBody(fields), start: iso(startAt), duration: -1 };
  const tmp = newTempId();
  const op = { type: 'create', tempId: tmp, wid, userId, receiptId: tmp, body };
  if (state.online) {
    try {
      const e = await createWithReceipt(op, userId);
      if (state.user?.id !== userId) throw new ApiError('Account changed. Reopen the timer.', 409);
      merge([decorate(e, 'timetracker')]);
      return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  if (state.user?.id !== userId) throw new ApiError('Account changed. Reopen the timer.', 409);
  const le = decorate(localEntry(tmp, body, startAt, null, wid));
  cache.set(tmp, le);
  await enqueue(op);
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
export async function createEntry(fields, startAt, stopAt, wid = ws()) {
  const userId = state.user?.id;
  const body = { ...baseBody(fields), start: iso(startAt), stop: iso(stopAt), duration: Math.round((stopAt - startAt) / 1000) };
  assertRequired(fields, wid);
  const tmp = newTempId();
  const op = { type: 'create', tempId: tmp, wid, userId, receiptId: tmp, body };
  if (state.online) {
    try {
      const e = await createWithReceipt(op, userId);
      if (state.user?.id !== userId) throw new ApiError('Account changed. Reopen Time Tracker.', 409);
      if (body.created_with === 'duplicate') e.created_with = 'duplicate';
      cache.set(e.id, decorate(e, 'timetracker')); emit('entries'); return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  if (state.user?.id !== userId) throw new ApiError('Account changed. Reopen Time Tracker.', 409);
  const le = decorate(localEntry(tmp, body, startAt, stopAt, wid));
  cache.set(tmp, le);
  await enqueue(op);
  emit('entries');
  return le;
}

function entryProjection(old, changes, base) {
  const { _billable_on_assignment: applyBillingDefault, ...fields } = changes;
  const optimistic = decorate({ ...old, ...fields });
  if (applyBillingDefault && !old?.project_id && !old?.billable && !('billable' in fields)) {
    optimistic.billable = !!projectById(fields.project_id)?.billable;
  }
  optimistic._serverBase = { ...base, ...old?._serverBase };
  if ((fields.start || fields.stop) && optimistic.stop) {
    optimistic.duration = Math.round((Date.parse(optimistic.stop) - Date.parse(optimistic.start)) / 1000);
  }
  if (fields.tag_ids) optimistic.tags = fields.tag_ids.map((id) => state.tags.find((t) => t.id === id)?.name).filter(Boolean);
  return optimistic;
}

const createEditFields = ['description', 'project_id', 'task_id', 'tag_ids', 'tags', 'billable', 'start', 'stop', 'duration'];
function applyCreateEdit(original, edit) {
  const fields = Object.fromEntries(createEditFields.filter((key) => key in edit).map((key) => [key, edit[key]]));
  const body = { ...original, ...fields };
  if ('stop' in fields && fields.stop) {
    body.duration = Math.round((Date.parse(fields.stop) - Date.parse(body.start)) / 1000);
  } else if ('duration' in fields || 'start' in fields) {
    const elapsed = body.duration ?? (original.stop && Math.round((Date.parse(original.stop) - Date.parse(original.start)) / 1000));
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      body.duration = elapsed;
      body.stop = iso(Date.parse(body.start) + elapsed * 1000);
    }
  }
  if ('duration' in fields && fields.duration < 0) delete body.stop;
  if ('tag_ids' in fields && !('tags' in fields)) delete body.tags;
  return body;
}

/** changes may include description, project_id, task_id, tag_ids, billable, start (iso), stop (iso), duration. */
export async function updateEntry(id, changes) {
  const body = withProjectAssignmentDefault(changes);
  const old = cache.get(id);
  if (old?.project_id && 'project_id' in changes && !changes.project_id) {
    throw new ApiError(projectRequiredMessage, 400);
  }
  const base = baseFor(changes, old && old._serverBase, old);
  const optimistic = entryProjection(old, body, base);
  if (old && isTempId(id) && !old.project_id && body.project_id) {
    const userId = state.user?.id;
    const original = (await queue.list()).find((op) =>
      needsProject(op) && op.tempId === id && op.wid === old.workspace_id);
    if (original) {
      if (userId == null || state.user?.id !== userId || !ownsQueuedCreate(original, userId, persistedEntries(userId))) {
        throw new ApiError('The account for this offline entry could not be verified.', 409);
      }
      if (!state.online) throw new ApiError('Reconnect to verify this saved entry before assigning its project.', 0);
      const session = await get('/tt/v1/session');
      if (session?.user?.id !== userId || state.user?.id !== userId ||
          !session.workspaces?.some((w) => w.id === original.wid)) {
        throw new ApiError('This offline entry belongs to a different account or workspace.', 409);
      }
      const receiptId = await safeReceiptId(original, userId);
      if (state.user?.id !== userId) throw new ApiError('The signed-in account changed. Reopen Time Tracker.', 409);
      const pending = await queue.list();
      if (state.user?.id !== userId) throw new ApiError('The signed-in account changed. Reopen Time Tracker.', 409);
      const dependents = pending.filter((op) => op.id === id && op.wid === original.wid &&
        (op.userId == null || op.userId === userId));
      if (dependents.some((op) => op.type === 'delete')) {
        throw new ApiError('This draft was deleted. Reopen Time Tracker to see the saved changes.', 409);
      }
      const folded = dependents.filter((op) => op.type === 'update' || op.type === 'stop');
      const projected = folded.reduce((create, op) =>
        applyCreateEdit(create, op.type === 'stop' ? { stop: op.stop } : op.body), original.body);
      const create = applyCreateEdit(projected, { task_id: null, ...body });
      if (!create.billable && !('billable' in body) && !folded.some((op) => op.body && 'billable' in op.body)) {
        delete create.billable;
      }
      if (create.stop || create.duration >= 0) assertRequired(create, original.wid);
      const recovered = { ...original, body: create, userId, receiptId };
      const entry = entryFromQueuedCreate(recovered);
      if (!entry) throw new ApiError('The saved entry has an invalid time range.', 400);
      if (!await queue.replaceCreate(original, recovered, folded)) {
        throw new ApiError('The saved entry changed. Reopen it and try again.', 409);
      }
      if (state.user?.id !== userId) return entry;
      cache.set(id, entry);
      refreshCurrent(); emit('entries');
      await updatePending();
      return entry;
    }
  }
  if (state.online && !isTempId(id)) {
    try {
      const e = await putEntry(`/api/v9/workspaces/${old ? old.workspace_id : ws()}/time_entries/${id}`, { ...body, _base: base });
      merge([decorate({ ...e, project_name: optimistic.project_name })]);
      return e;
    } catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  cache.set(id, optimistic);
  await enqueue({ type: 'update', id, wid: old?.workspace_id ?? ws(), body, base });
  refreshCurrent(); emit('entries');
  return optimistic;
}

export async function deleteEntry(id) {
  const old = cache.get(id);
  if (isTempId(id) && old) {
    const userId = state.user?.id;
    const draft = (await queue.list()).find(op => op.type === 'create' && op.tempId === id &&
      op.wid === old.workspace_id && !op.receiptId);
    if (draft) {
      // Check ownership while the legacy account snapshot still contains the draft.
      // Discard only local work. No receipt means we cannot identify a server row.
      if (userId == null || state.user?.id !== userId || replaying ||
          !ownsQueuedCreate(draft, userId, persistedEntries(userId)) ||
          !await queue.discardDraft(draft, userId)) {
        throw new ApiError('Could not verify this draft. Reopen Time Tracker and try again.', 409);
      }
      if (state.user?.id === userId) {
        cache.delete(id);
        await updatePending();
        refreshCurrent(); emit('entries');
      }
      return old;
    }
  }
  if (state.online && !isTempId(id)) {
    try { await del(`/api/v9/workspaces/${old ? old.workspace_id : ws()}/time_entries/${id}`); cache.delete(id); refreshCurrent(); emit('entries'); return old; }
    catch (err) { if (!isNetwork(err)) throw err; goOffline(err); }
  }
  cache.delete(id);
  await enqueue({ type: 'delete', id, wid: old?.workspace_id ?? ws() });
  refreshCurrent(); emit('entries');
  return old;
}

/** Recreate a deleted entry (undo). */
export async function restoreEntry(old, projectId = old.project_id) {
  if (cache.has(old.id)) return cache.get(old.id);
  if (old.source === 'toggl-import') {
    const rows = [...cache.values()];
    const projected = new Set(withoutImportMirrors([...rows, old]).map((e) => e.id));
    const mirror = rows.find((e) => e.source === 'timetracker' && !projected.has(e.id) &&
      withoutImportMirrors([old, e]).length === 1);
    if (mirror) return mirror;
  }
  const fields = { description: old.description, project_id: projectId, task_id: old.task_id, tag_ids: old.tag_ids,
    billable: old.billable, created_with: old.created_with === 'duplicate' ? 'duplicate' : undefined };
  if (isRunning(old)) return startTimer(fields, startMs(old), old.workspace_id);
  return createEntry(fields, startMs(old), Date.parse(old.stop), old.workspace_id);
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

export async function duplicateEntry(id, startIsoV, projectId) {
  const wid = cache.get(id)?.workspace_id ?? ws();
  const e = await post(`/tt/v1/workspaces/${wid}/time_entries/${id}/duplicate`, { start: startIsoV, project_id: projectId, billable: true });
  cache.set(e.id, decorate({ ...e, created_with: 'duplicate' }, 'timetracker')); emit('entries'); return e;
}
export async function splitEntry(id, atMs, projectId) {
  const wid = cache.get(id)?.workspace_id ?? ws();
  const res = await post(`/tt/v1/workspaces/${wid}/time_entries/${id}/split`, { at: iso(atMs), project_id: projectId });
  merge(res.map((e) => decorate(e, e.id !== id ? 'timetracker' : undefined)));
  return res;
}

export function entryFields(e) {
  return { description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids || [] };
}

const entriesKey = (userId) => `tt.entries.${userId ?? 0}`;
let persistTimer = null;
function persistSoon() {
  clearTimeout(persistTimer);
  const userId = state.user?.id;
  persistTimer = setTimeout(() => {
    if (userId !== state.user?.id) return;
    try {
      const list = [...cache.values()].filter((e) => !e._pendingStop && e.user_id === userId)
        .sort((a, b) => startMs(b) - startMs(a)).slice(0, 600);
      localStorage.setItem(entriesKey(userId), JSON.stringify(list));
    } catch { /* quota or disabled: offline restore is best effort */ }
  }, 1500);
}
function persistedEntries(userId) {
  try {
    const rows = JSON.parse(localStorage.getItem(entriesKey(userId)) || '[]');
    return rows.filter((entry) => entry.user_id === userId);
  } catch { return []; }
}

function ownsQueuedCreate(op, userId, persisted) {
  // Before the queue recorded its owner, the local draft's account-specific cache was the only ownership record.
  return op.userId === userId || (op.userId == null && persisted.some((entry) =>
    entry._local && entry.id === op.tempId && entry.workspace_id === op.wid));
}

function entryFromQueuedCreate({ body, tempId, wid }) {
  const start = Date.parse(body?.start);
  if (!Number.isFinite(start)) return null;
  const stop = body.stop ? Date.parse(body.stop) : Number.isFinite(body.duration) && body.duration >= 0 ?
    start + body.duration * 1000 : null;
  if (stop != null && !Number.isFinite(stop)) return null;
  return decorate(localEntry(tempId, body, start, stop, wid));
}

async function restoreQueuedEntries() {
  const userId = state.user?.id;
  const pending = await queue.list();
  if (userId == null || userId !== state.user?.id) return;
  const persisted = persistedEntries(userId);
  if (!state.online) {
    for (const entry of persisted) if (!isTempId(entry.id) && !cache.has(entry.id)) cache.set(entry.id, entry);
  }
  for (const op of pending) {
    if (op.userId != null && op.userId !== userId) continue;
    if (op.type === 'create') {
      if (!ownsQueuedCreate(op, userId, persisted) || !state.session?.workspaces.some((w) => w.id === op.wid)) continue;
      const entry = entryFromQueuedCreate(op);
      if (entry) cache.set(entry.id, entry);
      continue;
    }
    const entry = cache.get(op.id);
    if (!isTempId(op.id) || !entry || entry.workspace_id !== op.wid) continue;
    if (op.type === 'update') cache.set(op.id, entryProjection(entry, op.body, op.base || {}));
    if (op.type === 'stop') {
      const { _pendingStop, ...stopped } = stoppedLocally(entry, op.stop);
      cache.set(op.id, stopped);
    }
    if (op.type === 'delete') cache.delete(op.id);
  }
  restorePendingStops();
}

export async function initData() {
  on('entries', persistSoon);
  await restoreQueuedEntries();
  await updatePending();
  await loadCurrent().catch(() => {});
  if (state.online && state.pending) {
    await replayPendingStops();
    await replayQueue();
  }
  lastSyncEpoch = Math.floor(Date.now() / 1000) - 10;
}
export { iso };
