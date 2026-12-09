// Offline operation queue (pure logic + injectable storage). Operations are replayed in order;
// temporary ids ("tmp-*") are mapped to server ids as creates succeed.

export const isTempId = (id) => typeof id === 'string' && id.startsWith('tmp-');
let counter = 0;
export function newTempId() { return `tmp-${Date.now().toString(36)}-${(counter++).toString(36)}`; }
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
  async clear() { this.items = []; await this.storage.save(this.items); }

  /**
   * Replay in order. send(op, idMap) must resolve to the server result or throw.
   * Network failures and expired sessions stop replay and keep the remaining ops.
   * Other errors drop the op and are reported in `failed` so one bad op cannot block the rest.
   * canSend can pause replay at an operation to interleave another ordered change.
   */
  async replay(send, canSend = () => true) {
    await this._ensure();
    const idMap = {};
    const done = [], failed = [];
    let sessionExpired = false;
    let paused = false;
    while (this.items.length) {
      const op = this.items[0];
      if (!canSend(op)) { paused = true; break; }
      try {
        const result = await send(op, idMap);
        if (op.tempId && result?.id != null) {
          idMap[op.tempId] = result.id;
          // Persist dependent server ids alongside the removal of the create.
          for (let i = 1; i < this.items.length; i++) {
            const pending = this.items[i];
            if (pending.id === op.tempId) this.items[i] = { ...pending, id: result.id };
          }
        }
        done.push({ op, result });
      } catch (err) {
        sessionExpired = err?.sessionExpired === true;
        if (sessionExpired || err?.network) break;
        failed.push({ op, error: err && err.message ? err.message : String(err) });
      }
      this.items.shift();
      await this.storage.save(this.items);
    }
    return { done, failed, idMap, remaining: this.items.length, sessionExpired, paused };
  }
}

/** Resolve temp ids inside an op's path/payload using the map built so far. */
export function resolveId(id, idMap) { return isTempId(id) && idMap[id] != null ? idMap[id] : id; }

/** Sync status label for the indicator. */
export function syncState({ online, pending, syncing }) {
  if (!online) return { key: 'offline', label: pending ? `Offline (${pending} queued)` : 'Offline' };
  if (syncing || pending) return { key: 'syncing', label: 'Syncing' };
  return { key: 'synced', label: 'Synced' };
}
