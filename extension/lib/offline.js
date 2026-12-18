// Offline queue logic (pure). Operations are recorded when the network is down and replayed in order on reconnect.
// op shapes:
//   { op: 'start', localId, body: { workspace_id, description, project_id, tag_ids, billable, start, stop? }, validationError? }
//   { op: 'stop',  target, stop, start? }
//   { op: 'edit',  target, patch, base }     base = the server values of the patched fields when the edit was made
// target is a server entry id (number) or the localId (string) of an entry created offline.

export const isLocalId = (id) => typeof id === 'string' && id.startsWith('local-');

/** fetch() failures and gateway errors count as "network down"; 4xx/other 5xx do not. */
export function isNetworkError(e) {
  if (!e) return false;
  if (e.network === true) return true;
  return [502, 503, 504].includes(e.status);
}

export function newLocalId(nowMs = Date.now()) {
  return `local-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Values of the patched fields as the server last had them, for the per-field merge (`_base`). */
export function pickBase(entry, patch) {
  const base = {};
  for (const k of Object.keys(patch)) base[k] = entry?.[k] === undefined ? null : entry[k];
  return base;
}

/** Optimistic entry shown while a start is queued. */
export function localEntryFrom(body, localId, wid) {
  const stopped = !!body.stop;
  return {
    id: localId, workspace_id: wid, description: body.description || '', project_id: body.project_id || null,
    tag_ids: body.tag_ids || [], billable: !!body.billable, start: body.start, stop: body.stop || null,
    duration: stopped ? Math.max(0, Math.floor((Date.parse(body.stop) - Date.parse(body.start)) / 1000)) : -Math.floor(Date.parse(body.start) / 1000),
    _local: true,
  };
}

/** Add an op to the queue, folding it into earlier ops where that is lossless. Returns a new array. */
export function enqueue(queue, op) {
  const q = queue.map((x) => ({ ...x, ...(x.body ? { body: { ...x.body } } : {}), ...(x.patch ? { patch: { ...x.patch }, base: { ...x.base } } : {}) }));
  if (op.op === 'start') { q.push(op); return q; }
  const startOp = isLocalId(op.target) ? q.find((x) => x.op === 'start' && x.localId === op.target) : null;
  if (op.op === 'edit') {
    if (startOp) {
      Object.assign(startOp.body, op.patch);
      delete startOp.validationError;
      return q;
    }
    const prev = q.find((x) => x.op === 'edit' && x.target === op.target);
    if (prev) {
      Object.assign(prev.patch, op.patch);
      for (const k of Object.keys(op.base)) if (!(k in prev.base)) prev.base[k] = op.base[k];
      return q;
    }
    q.push({ ...op, patch: { ...op.patch }, base: { ...op.base } });
    return q;
  }
  if (op.op === 'stop') {
    if (startOp) { startOp.body.stop = op.stop; return q; }
    q.push(op);
    return q;
  }
  throw new Error(`unknown op ${op.op}`);
}

/** Entries to show in lists for queued starts. */
export function queuedEntries(queue) {
  return (queue || []).filter((x) => x.op === 'start').map((x) => ({
    ...localEntryFrom(x.body, x.localId, x.body.workspace_id),
    validationError: x.validationError,
  }));
}

/** Server id for a target, or null if it is a local id that has not synced. */
export function resolveTarget(target, idMap) {
  if (!isLocalId(target)) return target;
  return idMap?.[target] ?? null;
}
