'use strict';
// Persistence in the user-data directory: local settings, offline queue, and the API token
// (encrypted with Electron safeStorage = DPAPI on Windows).
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');

function accountFile(kind, account) {
  const key = createHash('sha256').update(JSON.stringify(account)).digest('hex');
  return `${kind}-${key}.json`;
}

const DEFAULT_SETTINGS = {
  shortcuts: { toggle: 'Control+Alt+T', show: 'Control+Alt+Shift+T' },
  startAtLogin: false,
  sleepBehavior: 'treatAsIdle',   // treatAsIdle | ignore | stopAtSleep
  notified: [],                   // leave-policy notification keys already shown
  autoUpdate: true,
  pomodoroAutoBreak: true,
  pomodoroAutoFocus: false,
};

class Store {
  /** @param {string} dir userData path  @param {{encrypt?:(s:string)=>string|null, decrypt?:(s:string)=>string|null}} crypto */
  constructor(dir, crypto = {}) {
    this.dir = dir;
    this.crypto = crypto;
    fs.mkdirSync(dir, { recursive: true });
  }
  _p(name) { return path.join(this.dir, name); }
  _read(name) { try { return JSON.parse(fs.readFileSync(this._p(name), 'utf8')); } catch { return null; } }
  _write(name, obj, mode) {
    const tmp = this._p(name + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: mode || 0o600 });
    fs.renameSync(tmp, this._p(name));
  }

  settings() {
    const s = this._read('settings.json') || {};
    return { ...DEFAULT_SETTINGS, ...s, shortcuts: { ...DEFAULT_SETTINGS.shortcuts, ...(s.shortcuts || {}) } };
  }
  saveSettings(s) { this._write('settings.json', s); }

  hasLegacyQueue() {
    const queue = this._read('queue.json');
    if (Array.isArray(queue?.items) && queue.items.length > 0) return true;
    try { return fs.readdirSync(this.dir).some((name) => name.startsWith('queue.json.held-')); }
    catch { return false; }
  }
  loadQueue(account) {
    try {
      const queue = JSON.parse(fs.readFileSync(this._p(accountFile('queue', account)), 'utf8'));
      if (!Array.isArray(queue?.items)) throw new Error('Invalid offline queue');
      return queue;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Time Tracker could not read the pending changes on this device.', { cause: error });
    }
  }
  saveQueue(account, queue) { this._write(accountFile('queue', account), queue); }
  loadSnapshot(account) { return this._read(accountFile('snapshot', account)); }
  saveSnapshot(account, snapshot) { this._write(accountFile('snapshot', account), snapshot); }

  /** @returns {{base:string, token:string}|null} */
  loadCredentials() {
    const c = this._read('credentials.json');
    if (!c || !c.base) return null;
    if (c.enc) {
      const t = this.crypto.decrypt ? this.crypto.decrypt(c.token) : null;
      return t ? { base: c.base, token: t, userId: c.userId } : null;
    }
    // Plain tokens are only ever written when encryption is unavailable AND the developer opted in.
    return c.token ? { base: c.base, token: c.token, userId: c.userId } : null;
  }
  /** @returns {'encrypted'|'plain'|'memory'} where the token ended up */
  saveCredentials({ base, token, userId }) {
    const enc = this.crypto.encrypt ? this.crypto.encrypt(token) : null;
    if (enc) { this._write('credentials.json', { base, userId, enc: true, token: enc }); return 'encrypted'; }
    if (process.env.TT_DEV_PLAINTEXT_TOKEN === '1') { this._write('credentials.json', { base, userId, enc: false, token }); return 'plain'; }
    this._write('credentials.json', { base, userId, enc: true, token: '' }); // remember the server, not the token
    return 'memory';
  }
  clearCredentials() { try { fs.unlinkSync(this._p('credentials.json')); } catch { /* none */ } }
}

module.exports = { Store, DEFAULT_SETTINGS };
