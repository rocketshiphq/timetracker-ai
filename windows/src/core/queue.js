'use strict';
// Offline queue with temp ids, coalescing, per-field `_base` for edits, and ordered replay (pure; persistence injected).
// Entry/patch field names follow the API (description, project_id, tag_ids, billable, start, stop). Times are ISO strings.
//
// Operations:
//   {type:'create', tempId, entry:{workspace_id, description, project_id, task_id, tag_ids, tags, billable, start, stop|null}}
//   {type:'stop',   id, workspaceId, at}
//   {type:'update', id, workspaceId, patch:{...}, base:{...}}   base = values last seen from the server for patched fields
//   {type:'delete', id, workspaceId}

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
    const p = load ? load() : null;
    if (p && Array.isArray(p.items)) {
      this.items = p.items;
      this.idMap = p.idMap || {};
      this.nextTempId = Math.min(p.nextTempId ?? -1, -1);
    }
  }

  get count() { return this.items.length; }
  get isEmpty() { return this.items.length === 0; }
  get lastError() { return this.items.length ? this.items[0].lastError || null : null; }
  persist() { this._save({ items: this.items, idMap: this.idMap, nextTempId: this.nextTempId }); }

  allocateTempId() { const id = this.nextTempId--; this.persist(); return id; }
  resolve(id) { return this.idMap[id] ?? id; }

  _isUnsentTemp(id) { return id < 0 && this.idMap[id] === undefined; }
  _createIndex(tempId) { return this.items.findIndex((i) => i.op.type === 'create' && i.op.tempId === tempId); }
  static _target(op) { return op.type === 'create' ? op.tempId : op.id; }

  /** Append an operation, coalescing where that is lossless. */
  enqueue(op, now = Date.now()) {
    const op2 = JSON.parse(JSON.stringify(op));
    try {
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
        const i = this.items.findIndex((it) => it.op.type === 'update' && it.op.id === op2.id);
        if (i !== -1) {
          const prev = this.items[i].op;
          prev.patch = { ...prev.patch, ...op2.patch };
          prev.base = { ...op2.base, ...prev.base };
          return;
        }
      }
      if (op2.type === 'delete') {
        // anything pending for a deleted real entry is moot
        this.items = this.items.filter((it) => !(['update', 'stop'].includes(it.op.type) && it.op.id === op2.id));
      }
      this.items.push({ id: `${now}-${Math.random().toString(36).slice(2, 8)}`, op: op2, createdAt: now, attempts: 0, lastError: null });
    } finally { this.persist(); }
  }

  dropFirst() { if (this.items.length) this.items.shift(); this.persist(); }
  clear() { this.items = []; this.idMap = {}; this.persist(); }

  _remap(op) {
    if (op.type === 'create') return op;
    return { ...op, id: this.idMap[op.id] ?? op.id };
  }

  /**
   * Replays in order; stops at the first failure.
   * executor: {create(entry), stop(ws,id,atIso), update(ws,id,patch,base), delete(ws,id)}
   * @returns {Promise<{status:'empty'|'synced'|'offline'|'failed', sent:number, remaining:number, message?:string, unauthorized?:boolean}>}
   */
  async replay(executor, onCreated) {
    if (this.isEmpty) return { status: 'empty', sent: 0, remaining: 0 };
    let sent = 0;
    while (this.items.length) {
      const op = this._remap(this.items[0].op);
      try {
        if (op.type === 'create') {
          // A prior replay may have saved the server ID just before the app quit.
          if (this.resolve(op.tempId) === op.tempId) {
            const created = await executor.create(op.entry);
            this.idMap[op.tempId] = created.id;
            this.persist();
            if (onCreated) onCreated(op.tempId, created);
          }
        } else if (op.type === 'stop') {
          if (op.id < 0) throw new ApiError('http', 'Unresolved temporary id', 400);
          await executor.stop(op.workspaceId, op.id, op.at);
        } else if (op.type === 'update') {
          if (op.id < 0) throw new ApiError('http', 'Unresolved temporary id', 400);
          await executor.update(op.workspaceId, op.id, op.patch, op.base);
        } else if (op.type === 'delete') {
          if (op.id >= 0) await executor.delete(op.workspaceId, op.id);
        }
      } catch (e) {
        const err = e instanceof ApiError ? e : new ApiError('network', e && e.message ? e.message : String(e));
        // deleting something already gone counts as done
        if (!(op.type === 'delete' && err.kind === 'http' && err.status === 404)) {
          this.items[0].attempts += 1;
          this.items[0].lastError = err.message;
          this.persist();
          return { status: err.isTransient ? 'offline' : 'failed', sent, remaining: this.items.length, message: err.message, unauthorized: err.isUnauthorized };
        }
      }
      this.items.shift();
      sent += 1;
      this.persist();
    }
    return { status: 'synced', sent, remaining: 0 };
  }
}

module.exports = { OfflineQueue, ApiError, buildBase, effectivePatch, PATCH_FIELDS };
