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
// Before scoped receipts, Windows used timestamp-based IDs for queued creates.
const SCOPED_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROJECT_REQUIRED = 'Not recorded. Choose a project and try again.';
const HTTP_400_PREFIX = 'Server error 400: ';
const REQUIRED_FIELDS = /^Fill out the required fields: (Project|Description|Tags|Task)(, (Project|Description|Tags|Task))*$/;

function isCreateValidationRejection(message) {
  return message === PROJECT_REQUIRED || REQUIRED_FIELDS.test(message);
}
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
  _createIndex(tempId, workspaceId) {
    return this.items.findIndex(({ id, op, submitted }) =>
      op.type === 'create' && op.tempId === tempId && op.entry.workspace_id === workspaceId &&
      !submitted && SCOPED_OPERATION_ID.test(id));
  }
  static _target(op) { return op.type === 'create' ? op.tempId : op.id; }

  /** Append an operation, coalescing where that is lossless. */
  enqueue(op, now = Date.now()) {
    const op2 = JSON.parse(JSON.stringify(op));
    this._change(() => {
      if (op2.type === 'delete' && this._isUnsentTemp(op2.id) && this._createIndex(op2.id, op2.workspaceId) !== -1) {
        this.items = this.items.filter(({ op }) =>
          OfflineQueue._target(op) !== op2.id || (op.type === 'create' ? op.entry.workspace_id : op.workspaceId) !== op2.workspaceId);
        return;
      }
      if (op2.type === 'update' && this._isUnsentTemp(op2.id)) {
        const i = this._createIndex(op2.id, op2.workspaceId);
        if (i !== -1) { Object.assign(this.items[i].op.entry, op2.patch); return; }
      }
      if (op2.type === 'stop' && this._isUnsentTemp(op2.id)) {
        const i = this._createIndex(op2.id, op2.workspaceId);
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

  _repairedEntry(item) {
    const { op, lastError } = item;
    if (op.type !== 'create' || !this._isUnsentTemp(op.tempId)) return undefined;
    const rejected = item.createValidationRejected ?? item.projectRequired ??
      (lastError?.startsWith(HTTP_400_PREFIX) && isCreateValidationRejection(lastError.slice(HTTP_400_PREFIX.length)));
    if (!rejected) return undefined;

    const entry = { ...op.entry };
    for (const { op: edit } of this.items.slice(1)) {
      if (edit.id !== op.tempId || edit.workspaceId !== op.entry.workspace_id) continue;
      if (edit.type === 'delete') break;
      if (edit.type !== 'update') continue;
      for (const field of PATCH_FIELDS) {
        if (Object.hasOwn(edit.patch, field)) entry[field] = edit.patch[field];
      }
    }
    if (Number.isSafeInteger(entry.project_id) && entry.project_id > 0 &&
        PATCH_FIELDS.some((field) => !sameValue(op.entry[field], entry[field]))) return entry;
  }

  _repairCreate(item, entry) {
    // The server checks receipts before validation. Its rejection proves this create was not recorded.
    item.op.entry = entry;
    item.lastError = null;
    delete item.projectRequired;
    delete item.createValidationRejected;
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
      const item = this.items[0];
      const op = this._remap(item.op);
      const itemId = item.id;
      const acknowledged = op.type === 'create' && this.resolve(op.tempId) !== op.tempId;
      if (op.type === 'create' && !acknowledged && !SCOPED_OPERATION_ID.test(itemId)) {
        return { status: 'failed', sent, remaining: this.items.length,
          message: 'Check whether the earlier offline entry was recorded before clearing the pending change.' };
      }
      let result;
      try {
        const workspaceId = op.type === 'create' ? op.entry.workspace_id : op.workspaceId;
        if (!canSend(workspaceId)) {
          throw new ApiError('http', 'This account no longer has access to the pending change’s workspace.', 403);
        }
        const repair = this._repairedEntry(item);
        if (!item.submitted || repair) this._change(() => {
          if (repair) this._repairCreate(item, repair);
          item.submitted = true;
        });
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
          const repaired = this._change(() => {
            const head = this.items[0];
            if (head?.id !== itemId) return false;
            head.attempts += 1;
            head.lastError = err.message;
            if (op.type !== 'create') return false;
            const message = err.message.startsWith(HTTP_400_PREFIX) ?
              err.message.slice(HTTP_400_PREFIX.length) : err.message;
            head.createValidationRejected = err.kind === 'http' && err.status === 400 &&
              isCreateValidationRejection(message);
            const repair = this._repairedEntry(head);
            if (!repair) return false;
            this._repairCreate(head, repair);
            return true;
          });
          if (repaired) continue;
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
