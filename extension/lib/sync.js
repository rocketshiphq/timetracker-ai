// Start / stop / edit with an offline queue. Online calls go straight to the API; when the network is down the
// operation is queued in chrome.storage.local, applied optimistically, and replayed on reconnect.
import { api, ApiError, startEntry, stopEntry, updateEntry, getWorkspaceId, getRunning } from './api.js';
import { isRunning } from './core.js';
import { enqueue, isLocalId, isNetworkError, localEntryFrom, newLocalId, pickBase, resolveTarget } from './offline.js';

const get = async (k, d) => (await chrome.storage.local.get(k))[k] ?? d;
const set = (o) => chrome.storage.local.set(o);
export const projectRequiredMessage = 'Not recorded. Choose a project and try again.';

export const getQueue = () => get('offlineQueue', []);
export const getQueueErrors = () => get('queueErrors', []);

export async function getCachedTimers() {
  const { runningTimers, current } = await chrome.storage.local.get(['runningTimers', 'current']);
  return runningTimers ?? (isRunning(current) ? [current] : []);
}

const cacheTimers = (timers) => set({ runningTimers: timers, current: timers[0] || null });

async function updateCachedTimer(id, entry, add = false) {
  const timers = await getCachedTimers();
  const index = timers.findIndex((timer) => timer.id === id);
  if (index < 0 && !add) return;
  if (index < 0) timers.unshift(entry);
  else timers.splice(index, 1, ...(entry ? [entry] : []));
  await cacheTimers(timers);
}

async function push(op) {
  await set({ offlineQueue: enqueue(await getQueue(), op) });
}

let replaying = null;
let pendingChanges = Promise.resolve();

function changeTimers(change) {
  const result = pendingChanges.then(change);
  pendingChanges = result.catch(() => {});
  return result;
}

export const clearCachedTimers = () => changeTimers(() => cacheTimers([]));

export async function refreshCachedTimers() {
  await replayQueue();
  return changeTimers(async () => {
    if ((await getQueue()).length) return getCachedTimers();
    const timers = await getRunning();
    await cacheTimers(timers);
    return timers;
  });
}

/** Replay in order, leaving drafts that need correction and their dependent operations queued. */
export function replayQueue() {
  if (!replaying) replaying = changeTimers(doReplay).finally(() => { replaying = null; });
  return replaying;
}

async function doReplay() {
  const queue = await getQueue();
  if (!queue.length) return { remaining: 0, synced: 0 };
  const idMap = await get('idMap', {});
  const errors = await getQueueErrors();
  const pendingStarts = new Set(queue.filter((op) => op.op === 'start').map((op) => op.localId));
  let synced = 0;
  let index = 0;
  while (index < queue.length) {
    const op = queue[index];
    if (op.op === 'start' ? !op.body.project_id || op.validationError : pendingStarts.has(op.target)) {
      index += 1;
      continue;
    }
    try {
      if (op.op === 'start') {
        if (op.body.workspace_id == null) {
          op.body.workspace_id = await getWorkspaceId();
          await set({ offlineQueue: queue });
        }
        const entry = await startEntry(op.body);
        idMap[op.localId] = entry.id;
        pendingStarts.delete(op.localId);
        // Older queues may store an edit or stop separately from its local start.
        for (const dependent of queue) {
          if (dependent.target === op.localId) dependent.workspace_id = op.body.workspace_id;
        }
        await updateCachedTimer(op.localId, entry);
      } else {
        const id = resolveTarget(op.target, idMap);
        if (id == null) throw Object.assign(new Error('Entry was never created'), { status: 400 });
        const entry = { id, workspace_id: op.workspace_id || (await getWorkspaceId()) };
        if (op.op === 'stop') {
          await stopEntry({ ...entry, start: op.start, duration: -1 }, op.stop);
        } else {
          const wid = entry.workspace_id;
          await api(`/api/v9/workspaces/${wid}/time_entries/${id}`, { method: 'PUT', body: { ...op.patch, _base: op.base } });
        }
      }
    } catch (e) {
      if (isNetworkError(e)) break;
      if (op.op === 'start' && [400, 403, 422].includes(e.status)) {
        op.validationError = e.message;
        await set({ offlineQueue: queue });
        index += 1;
        continue;
      }
      if (op.op === 'start') pendingStarts.delete(op.localId);
      errors.push({ op: op.op, message: e.message, at: new Date().toISOString() });
      queue.splice(index, 1);
      await set({ offlineQueue: queue, queueErrors: errors.slice(-20) });
      continue;
    }
    queue.splice(index, 1);
    await set({ offlineQueue: queue, idMap });
    synced += 1;
  }
  if (synced) {
    try { if (!queue.length) await cacheTimers(await getRunning()); } catch { /* ignore */ }
  }
  return { remaining: queue.length, synced };
}

/** Start a timer. Returns { entry, queued }. */
export const doStart = (fields) => changeTimers(() => start(fields));

async function start(fields) {
  const start = fields.start || new Date().toISOString();
  const body = { description: '', project_id: null, tag_ids: [], billable: false, ...fields, start };
  if (!body.project_id) throw new ApiError(400, projectRequiredMessage);
  if ((await getQueue()).length === 0) {
    try {
      body.workspace_id ??= await getWorkspaceId();
      const entry = await startEntry(body);
      if (isRunning(entry)) await updateCachedTimer(entry.id, entry, true);
      return { entry, queued: false };
    } catch (e) { if (!isNetworkError(e)) throw e; }
  }
  const wid = body.workspace_id ?? await getWorkspaceId().catch(() => null);
  const localId = newLocalId();
  await push({ op: 'start', localId, body: { ...body, workspace_id: wid } });
  const entry = localEntryFrom(body, localId, wid);
  if (isRunning(entry)) await updateCachedTimer(entry.id, entry, true);
  replayQueue().catch(() => {});
  return { entry, queued: true };
}

/** Stop an entry (optionally at a given time). Returns { entry, queued }. */
export const doStop = (entry, stopAt) => changeTimers(() => stop(entry, stopAt));

async function stop(entry, stopAt) {
  const queue = await getQueue();
  if (queue.length === 0 && !isLocalId(entry.id)) {
    try {
      const stopped = await stopEntry(entry, stopAt);
      await updateCachedTimer(entry.id, null);
      return { entry: stopped, queued: false };
    } catch (e) { if (!isNetworkError(e)) throw e; }
  }
  const stop = new Date(stopAt || Date.now()).toISOString();
  await push({ op: 'stop', target: entry.id, stop, start: entry.start, workspace_id: entry.workspace_id });
  await updateCachedTimer(entry.id, null);
  replayQueue().catch(() => {});
  return { entry: { ...entry, stop, duration: Math.max(0, Math.floor((Date.parse(stop) - Date.parse(entry.start)) / 1000)) }, queued: true };
}

/** Edit fields of an entry. Returns { entry, queued }. */
export const doEdit = (entry, patch) => changeTimers(() => edit(entry, patch));

async function edit(entry, patch) {
  if (entry.project_id && 'project_id' in patch && !patch.project_id) {
    throw new ApiError(400, projectRequiredMessage);
  }
  const queue = await getQueue();
  if (queue.length === 0 && !isLocalId(entry.id)) {
    try {
      const updated = await updateEntry(entry, patch);
      await updateCachedTimer(entry.id, updated);
      return { entry: updated, queued: false };
    } catch (e) { if (!isNetworkError(e)) throw e; }
  }
  await push({ op: 'edit', target: entry.id, patch, base: pickBase(entry, patch), workspace_id: entry.workspace_id });
  const merged = { ...entry, ...patch };
  await updateCachedTimer(entry.id, merged);
  replayQueue().catch(() => {});
  return { entry: merged, queued: true };
}
