'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const D = require('../core/duration');
const E = require('../core/entries');
const tzlib = require('../core/tz');
const { canRestartUpdate } = require('../core/update-policy');

const call = (name, ...args) => ipcRenderer.invoke(name, ...args).then((r) => { if (!r.ok) throw new Error(r.error); return r.value; });
const on = (ch, cb) => { const f = (_e, v) => cb(v); ipcRenderer.on(ch, f); return () => ipcRenderer.removeListener(ch, f); };

contextBridge.exposeInMainWorld('tt', {
  state: () => call('state:get'),
  onState: (cb) => on('state', cb),
  onPomodoro: (cb) => on('pomodoro', cb),
  onNav: (cb) => on('nav', cb),
  onIdle: (cb) => on('idle:show', cb),
  workSignIn: () => call('work-sign-in'),
  submitWorkCode: (code) => call('work-sign-in:code', code),
  connect: (base, token) => call('connect', { base, token }),
  disconnect: () => call('disconnect'),
  start: (p) => call('timer:start', p),
  stop: (id) => call('timer:stop', id),
  createTag: (name) => call('tag:create', name),
  continueEntry: (id) => call('timer:continue', id),
  suggestEntryDescriptions: (text, excludeId) => call('entry:suggest', text, excludeId),
  createEntry: (p) => call('entry:create', p),
  updateEntry: (id, patch) => call('entry:update', id, patch),
  splitEntry: (id, at) => call('entry:split', id, at),
  deleteEntry: (id) => call('entry:delete', id),
  syncNow: () => call('sync:now'),
  retryQueue: () => call('queue:retry'),
  discardBlocked: () => call('queue:discard'),
  setPrefs: (p) => call('prefs:set', p),
  setSettings: (p) => call('settings:set', p),
  pomodoro: (cmd) => call('pomodoro', cmd),
  resolveIdle: (a) => call('idle:resolve', a),
  openWeb: (p) => call('app:openWeb', p),
  checkUpdates: () => call('app:checkUpdates'),
  installUpdate: () => call('app:installUpdate'),
  deferUpdate: () => call('app:deferUpdate'),
  quit: () => call('app:quit'),
  hide: () => call('app:hide'),
  core: {
    ...require('../core/calendar'), canRestartUpdate,
    hms: D.hms, hm: D.hm, compact: D.compact, parseDuration: D.parse, entrySeconds: D.entrySeconds,
    entriesForDay: E.entriesForDay, totalSeconds: E.totalSeconds, suggestDescriptions: E.suggestDescriptions, dayRange: E.dayRange,
    zonedToMs: tzlib.zonedToMs, parts: tzlib.parts,
  },
});
