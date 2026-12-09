'use strict';
// Persistence in the user-data directory: local settings, offline queue, and the API token
// (encrypted with Electron safeStorage = DPAPI on Windows).
const fs = require('fs');
const path = require('path');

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

  loadQueue() { return this._read('queue.json'); }
  saveQueue(q) { this._write('queue.json', q); }

  /** @returns {{base:string, token:string}|null} */
  loadCredentials() {
    const c = this._read('credentials.json');
    if (!c || !c.base) return null;
    if (c.enc) {
      const t = this.crypto.decrypt ? this.crypto.decrypt(c.token) : null;
      return t ? { base: c.base, token: t } : null;
    }
    // Plain tokens are only ever written when encryption is unavailable AND the developer opted in.
    return c.token ? { base: c.base, token: c.token } : null;
  }
  /** @returns {'encrypted'|'plain'|'memory'} where the token ended up */
  saveCredentials({ base, token }) {
    const enc = this.crypto.encrypt ? this.crypto.encrypt(token) : null;
    if (enc) { this._write('credentials.json', { base, enc: true, token: enc }); return 'encrypted'; }
    if (process.env.TT_DEV_PLAINTEXT_TOKEN === '1') { this._write('credentials.json', { base, enc: false, token }); return 'plain'; }
    this._write('credentials.json', { base, enc: true, token: '' }); // remember the server, not the token
    return 'memory';
  }
  clearCredentials() { try { fs.unlinkSync(this._p('credentials.json')); } catch { /* none */ } }
}

module.exports = { Store, DEFAULT_SETTINGS };
