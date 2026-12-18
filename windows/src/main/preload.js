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
  onTimerDraft: (cb) => on('timer:draft', cb),
  onIdle: (cb) => on('idle:show', cb),
  workSignIn: () => call('work-sign-in'),
  submitWorkCode: (code) => call('work-sign-in:code', code),
  connect: (base, token) => call('connect', { base, token }),
  disconnect: () => call('disconnect'),
  start: (generation, p) => call('timer:start', generation, p),
  stop: (generation, id) => call('timer:stop', generation, id),
  createTag: (generation, name) => call('tag:create', generation, name),
  continueEntry: (generation, id) => call('timer:continue', generation, id),
  suggestEntryDescriptions: (generation, text, excludeId) => call('entry:suggest', generation, text, excludeId),
  createEntry: (generation, p) => call('entry:create', generation, p),
  updateEntry: (generation, id, patch) => call('entry:update', generation, id, patch),
  splitEntry: (generation, id, at) => call('entry:split', generation, id, at),
  deleteEntry: (generation, id) => call('entry:delete', generation, id),
  syncNow: () => call('sync:now'),
  retryQueue: () => call('queue:retry'),
  discardBlocked: (generation, operationId) => call('queue:discard', generation, operationId),
  setPrefs: (generation, p) => call('prefs:set', generation, p),
  setSettings: (p) => call('settings:set', p),
  pomodoro: (cmd, projectId) => call('pomodoro', cmd, projectId),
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
