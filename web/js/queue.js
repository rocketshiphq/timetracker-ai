// Offline operation queue (pure logic + injectable storage). Operations are replayed in order;
// temporary ids ("tmp-*") are mapped to server ids as creates succeed.

export const isTempId = (id) => typeof id === 'string' && id.startsWith('tmp-');
export function newTempId() { return `tmp-${crypto.randomUUID().replaceAll('-', '')}`; }
let lastQueuedAt = 0;
export function nextQueuedAt() {
  lastQueuedAt = Math.max(Date.now(), lastQueuedAt + 1);
  return lastQueuedAt;
}

export class OfflineQueue {
  /** storage: {load(): Promise<array>|array, save(array): Promise|void} */
  constructor(storage) { this.storage = storage; this.items = null; }
  async _ensure() { if (!this.items) this.items = (await this.storage.load()) || []; }
  async list() { await this._ensure(); return [...this.items]; }
  async size() { await this._ensure(); return this.items.length; }
  async push(op) {
    const queued = { ...op, queuedAt: op.queuedAt || nextQueuedAt() };
    await this._ensure();
    this.items.push(queued);
    await this.storage.save(this.items);
  }
  async replaceCreate(original, replacement, folded = []) {
    await this._ensure();
    if (original.type !== 'create' || !this.items.includes(original) ||
        folded.some((item) => !this.items.includes(item))) return false;
    const previous = this.items;
    const priorCreate = { ...original };
    const removed = new Set(folded);
    Object.assign(original, replacement);
    this.items = previous.filter((item) => !removed.has(item));
    try {
      await this.storage.save(this.items);
      return true;
    } catch (error) {
      for (const key of Object.keys(original)) if (!(key in priorCreate)) delete original[key];
      Object.assign(original, priorCreate);
      this.items = previous;
      throw error;
    }
  }

  async discardDraft(original, userId) {
    await this._ensure();
    if (!this.items.includes(original) || original.receiptId || original.type !== 'create' ||
        !isTempId(original.tempId) || userId == null ||
        (original.userId != null && original.userId !== userId)) return false;
    const previous = this.items;
    this.items = previous.filter(item => item !== original && !(item.id === original.tempId &&
      item.wid === original.wid && (item.userId == null || item.userId === userId)));
    try { await this.storage.save(this.items); }
    catch (error) { this.items = previous; throw error; }
    return true;
  }

  async clear() { this.items = []; await this.storage.save(this.items); }

  /**
   * Replay in order. send(op, idMap) must resolve to the server result or throw.
   * Network failures and expired sessions stop replay and keep the remaining ops.
   * Other errors drop the op and are reported in `failed` so one bad op cannot block the rest.
   * canSend can pause replay at an operation to interleave another ordered change.
   * isHeld keeps a deferred draft and its dependent operations while replaying other eligible items.
   * A create with a deferCreate error and its dependents stay queued for a later pass.
   */
  async replay(send, canSend = () => true, isHeld = () => false) {
    await this._ensure();
    const idMap = {};
    const done = [], failed = [];
    const deferredCreates = new Set();
    let sessionExpired = false;
    let paused = false;
    while (this.items.length) {
      const op = this.items.find((item) => !isHeld(item) && !deferredCreates.has(item.tempId ?? item.id));
      if (!op || !canSend(op)) { paused = true; break; }
      try {
        const result = await send(op, idMap);
        const currentIndex = this.items.indexOf(op);
        if (currentIndex < 0) continue;
        if (op.tempId && result?.id != null) {
          idMap[op.tempId] = result.id;
          // Persist dependent server ids alongside the removal of the create.
          for (let i = currentIndex + 1; i < this.items.length; i++) {
            const pending = this.items[i];
            if (pending.id === op.tempId && pending.wid === op.wid &&
                (pending.userId == null || pending.userId === op.userId)) {
              this.items[i] = { ...pending, id: result.id,
                ...(op.userId != null ? { userId: op.userId } : {}) };
            }
          }
        }
        done.push({ op, result });
      } catch (err) {
        sessionExpired = err?.sessionExpired === true;
        if (sessionExpired || err?.network) break;
        if (op.type === 'create' && err?.deferCreate) {
          // An explicit local delete resolves an ambiguous draft. Never guess
          // which server row to delete, even if another row has the same start.
          const dependent = (item) => item.id === op.tempId && item.wid === op.wid &&
            item.userId === (op.userId ?? err.verifiedOwner) && item.userId != null;
          if (this.items.some((item) => dependent(item) && item.type === 'delete')) {
            const previous = this.items;
            this.items = previous.filter((item) => item !== op && !dependent(item));
            try { await this.storage.save(this.items); }
            catch (error) { this.items = previous; throw error; }
            continue;
          }
          deferredCreates.add(op.tempId);
          failed.push({ op, error: err.message });
          continue;
        }
        if (err?.keepQueued) { paused = true; break; }
        failed.push({ op, error: err && err.message ? err.message : String(err) });
      }
      const completedIndex = this.items.indexOf(op);
      if (completedIndex >= 0) {
        this.items.splice(completedIndex, 1);
        await this.storage.save(this.items);
      }
    }
    return { done, failed, idMap, remaining: this.items.length, sessionExpired, paused };
  }
}

/** Resolve temp ids inside an op's path/payload using the map built so far. */
export function resolveId(id, idMap) { return isTempId(id) && idMap[id] != null ? idMap[id] : id; }

/** Sync status label for the indicator. */
export function syncState({ online, pending, syncing, pendingProject }) {
  if (pendingProject) return { key: 'offline', label: 'Previous offline entries need a project' };
  if (!online) return { key: 'offline', label: pending ? `Offline (${pending} queued)` : 'Offline' };
  if (syncing || pending) return { key: 'syncing', label: 'Syncing' };
  return { key: 'synced', label: 'Synced' };
}
