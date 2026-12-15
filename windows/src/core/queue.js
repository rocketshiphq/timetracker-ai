'use strict';
// Offline queue with temp ids, coalescing, per-field `_base` for edits, and ordered replay (pure; persistence injected).
// Entry/patch field names follow the API (description, project_id, tag_ids, billable, start, stop). Times are ISO strings.
//
// Operations:
//   {type:'create', tempId, entry:{workspace_id, description, project_id, task_id, tag_ids, tags, billable, start, stop|null}}
//   {type:'stop',   id, workspaceId, at}
//   {type:'update', id, workspaceId, patch:{...}, base:{...}}   base = values last seen from the server for patched fields
//   {type:'delete', id, workspaceId}

const { randomUUID } = require('node:crypto');
const PATCH_FIELDS = ['description', 'project_id', 'task_id', 'billable', 'tag_ids', 'start', 'stop'];

class ApiError extends Error {
  constructor(kind, message, status = 0) { super(message); this.name = 'ApiError'; this.kind = kind; this.status = status; }
  /** Worth retrying later: offline, timeouts, 5xx, rate limiting. */
  get isTransient() {
    return this.kind === 'network' || this.kind === 'notConfigured' || (this.kind === 'http' && (this.status >= 500 || this.status === 429 || this.status === 408));
  }
  get isUnauthorized() { return this.kind === 'unauthorized'; }
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** `_base` for a PUT: the server's current values for just the fields in `patch`. */
function buildBase(serverEntry, patch) {
  const base = {};
  for (const k of Object.keys(patch)) {
    if (!PATCH_FIELDS.includes(k)) continue;
    base[k] = serverEntry && serverEntry[k] !== undefined ? serverEntry[k] : null;
  }
  return base;
}

/** Drop patch fields that equal the current value (nothing to send). */
function effectivePatch(serverEntry, patch) {
  const out = {};
  for (const [k, v] of Object.entries(patch)) if (!sameValue(serverEntry?.[k], v)) out[k] = v;
  return out;
}

class OfflineQueue {
  /** @param {{load?:()=>object|null, save?:(o:object)=>void, now?:()=>number}} io */
  constructor({ load, save } = {}) {
    this._save = save || (() => {});
    this.items = [];
    this.idMap = {};
    this.nextTempId = -1;
    this.revision = 0;
    const stored = load?.();
    if (Array.isArray(stored?.items)) this._restore(stored);
  }

  get count() { return this.items.length; }
  get isEmpty() { return this.items.length === 0; }
  get headId() { return this.items[0]?.id ?? null; }
  get lastError() { return this.items.length ? this.items[0].lastError || null : null; }
  _snapshot() { return { items: this.items, idMap: this.idMap, nextTempId: this.nextTempId }; }

  _restore({ items, idMap, nextTempId }) {
    this.items = items;
    this.idMap = idMap || {};
    this.nextTempId = Math.min(nextTempId ?? -1, -1);
  }

  _change(change) {
    const before = structuredClone(this._snapshot());
    try {
      const result = change();
      this._save(this._snapshot());
      this.revision++;
      return result;
    } catch (error) {
      this._restore(before);
      const failure = new ApiError('storage', 'Time Tracker could not save the pending change on this device.');
      failure.cause = error;
      throw failure;
    }
  }

  allocateTempId() { return this._change(() => this.nextTempId--); }
  resolve(id) { return this.idMap[id] ?? id; }

  _isUnsentTemp(id) { return id < 0 && this.idMap[id] === undefined; }
  _createIndex(tempId) { return this.items.findIndex((i) => !i.submitted && i.op.type === 'create' && i.op.tempId === tempId); }
  static _target(op) { return op.type === 'create' ? op.tempId : op.id; }

  /** Append an operation, coalescing where that is lossless. */
  enqueue(op, now = Date.now()) {
    const op2 = JSON.parse(JSON.stringify(op));
    this._change(() => {
      if (op2.type === 'delete' && this._isUnsentTemp(op2.id) && this._createIndex(op2.id) !== -1) {
        this.items = this.items.filter((i) => OfflineQueue._target(i.op) !== op2.id);
        return;
      }
      if (op2.type === 'update' && this._isUnsentTemp(op2.id)) {
        const i = this._createIndex(op2.id);
        if (i !== -1) { Object.assign(this.items[i].op.entry, op2.patch); return; }
      }
      if (op2.type === 'stop' && this._isUnsentTemp(op2.id)) {
        const i = this._createIndex(op2.id);
        if (i !== -1) { this.items[i].op.entry.stop = op2.at; return; }
      }
      if (op2.type === 'update') {
        // merge with an earlier pending update of the same (real) entry; the earliest base value wins
        const i = this.items.findIndex((it) => !it.submitted && it.op.type === 'update' && it.op.id === op2.id && it.op.workspaceId === op2.workspaceId);
        if (i !== -1) {
          const prev = this.items[i].op;
          prev.patch = { ...prev.patch, ...op2.patch };
          prev.base = { ...op2.base, ...prev.base };
          return;
        }
      }
      if (op2.type === 'delete') {
        // anything pending for a deleted real entry is moot
        this.items = this.items.filter((it) => it.submitted || !(['update', 'stop'].includes(it.op.type) && it.op.id === op2.id && it.op.workspaceId === op2.workspaceId));
      }
      this.items.push({ id: randomUUID(), op: op2, createdAt: now, attempts: 0, lastError: null });
    });
  }

  dropFirst() {
    this._change(() => {
      const dropped = this.items.shift();
      if (dropped?.op.type === 'create' && this.resolve(dropped.op.tempId) === dropped.op.tempId) {
        this.items = this.items.filter(({ op }) => OfflineQueue._target(op) !== dropped.op.tempId);
      }
    });
  }

  _remap(op) {
    if (op.type === 'create') return op;
    return { ...op, id: this.idMap[op.id] ?? op.id };
  }

  /**
   * Replays in order; stops at the first failure.
   * executor: {create(entry,operationId), stop(ws,id,atIso), update(ws,id,patch,base), delete(ws,id)}
   * @returns {Promise<{status:'empty'|'synced'|'offline'|'failed'|'paused', sent:number, remaining:number, message?:string, unauthorized?:boolean, unavailable?:boolean}>}
   */
  async replay(executor, onCreated, { canContinue = () => true, canSend = () => true, onApplied = () => {} } = {}) {
    if (this.isEmpty) return { status: 'empty', sent: 0, remaining: 0 };
    let sent = 0;
    while (this.items.length) {
      if (!canContinue()) return { status: 'paused', sent, remaining: this.items.length };
      const op = this._remap(this.items[0].op);
      const itemId = this.items[0].id;
      const acknowledged = op.type === 'create' && this.resolve(op.tempId) !== op.tempId;
      let result;
      try {
        const workspaceId = op.type === 'create' ? op.entry.workspace_id : op.workspaceId;
        if (!canSend(workspaceId)) {
          throw new ApiError('http', 'This account no longer has access to the pending change’s workspace.', 403);
        }
        if (!this.items[0].submitted) this._change(() => { this.items[0].submitted = true; });
        if (op.type === 'create') {
          // A prior replay may have saved the server ID just before the app quit.
          result = acknowledged ? this.items[0].acknowledgement : await executor.create(op.entry, itemId);
        } else if (op.type === 'stop') {
          if (op.id < 0) throw new ApiError('http', 'Unresolved temporary id', 400);
          result = await executor.stop(op.workspaceId, op.id, op.at);
        } else if (op.type === 'update') {
          if (op.id < 0) throw new ApiError('http', 'Unresolved temporary id', 400);
          result = await executor.update(op.workspaceId, op.id, op.patch, op.base);
        } else if (op.type === 'delete') {
          if (op.id >= 0) await executor.delete(op.workspaceId, op.id);
        }
      } catch (e) {
        if (e.kind === 'storage') throw e;
        const err = e instanceof ApiError ? e : new ApiError('network', e && e.message ? e.message : String(e));
        // deleting something already gone counts as done
        if (!(op.type === 'delete' && err.kind === 'http' && err.status === 404)) {
          this._change(() => {
            this.items[0].attempts += 1;
            this.items[0].lastError = err.message;
          });
          return { status: err.isTransient ? 'offline' : 'failed', sent, remaining: this.items.length,
            message: err.message, unauthorized: err.isUnauthorized, unavailable: err.kind === 'notConfigured' };
        }
      }
      if (op.type === 'create' && !acknowledged) {
        this._change(() => {
          this.idMap[op.tempId] = result.id;
          this.items[0].acknowledgement = result;
        });
        if (onCreated) onCreated(op.tempId, result);
      }
      onApplied(op, result);
      this._change(() => this.items.shift());
      sent += 1;
    }
    return { status: 'synced', sent, remaining: 0 };
  }
}

module.exports = { OfflineQueue, ApiError, buildBase, effectivePatch, PATCH_FIELDS };
