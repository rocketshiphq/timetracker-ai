'use strict';
// Application state + sync: optimistic local changes, offline queue replay, SSE with polling fallback.
const { EventEmitter } = require('events');
const { ApiClient, normalizeBase } = require('../core/api');
const { OfflineQueue, ApiError, buildBase, effectivePatch } = require('../core/queue');
const { splitBounds } = require('../core/calendar');
const { mergeChanges, suggestDescriptions } = require('../core/entries');

const HISTORY_DAYS = 14;
const DESCRIPTION_HISTORY_DAYS = 120;
const POLL_FALLBACK_MS = 30000;
const POLL_SAFETY_MS = 5 * 60000;

class Controller extends EventEmitter {
  constructor({ store, fetchImpl, now = () => Date.now() }) {
    super();
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.api = null;
    this.descriptionHistory = null;
    this.queue = new OfflineQueue({ load: () => store.loadQueue(), save: (o) => store.saveQueue(o) });
    this.serverById = new Map();   // last entry values seen from the server (basis for `_base`)
    this.s = {
      connected: false, base: '', tokenStorage: null, user: null, workspaceId: null,
      projects: [], tags: [], clients: [], entries: [], prefs: {},
      online: true, syncing: false, queueCount: this.queue.count, syncError: null, authError: false, live: 'off', lastSync: null, loading: false,
    };
    this._streamCtl = null;
    this._timers = new Set();
    this._flushing = false;
    this._stopped = true;
  }

  get state() { return this.s; }
  get running() { return this.s.entries.filter((e) => !e.stop); }
  get current() { return this.running[0] || null; }
  _emit() { this.s.queueCount = this.queue.count; this.emit('state', this.s); }
  _set(patch) { Object.assign(this.s, patch); this._emit(); }

  // ---------- connection ----------

  /** Loads stored credentials and starts syncing. */
  async init() {
    const c = this.store.loadCredentials();
    if (!c) { this._set({ connected: false }); return; }
    this.api = new ApiClient({ baseURL: c.base, token: c.token, fetchImpl: this.fetchImpl });
    this.s.base = c.base;
    this.s.connected = true;
    await this.start();
  }

  /** Validates the token against the server, stores it and starts syncing. Throws ApiError / Error. */
  async connect({ base, token, canConnect = () => true }) {
    const b = normalizeBase(base);
    const t = String(token || '').trim();
    if (!t) throw new Error('Paste your API token');
    const api = new ApiClient({ baseURL: b, token: t, fetchImpl: this.fetchImpl });
    await api.session(); // throws on bad token / unreachable server
    if (!canConnect()) return false;
    this.stop();
    const where = this.store.saveCredentials({ base: b, token: t });
    this.api = api;
    this.descriptionHistory = null;
    this.queue.clear();
    this.serverById.clear();
    this.s = { ...this.s, connected: true, base: b, tokenStorage: where, entries: [], authError: false, syncError: null, online: true };
    await this.start();
    return true;
  }

  disconnect() {
    this.stop();
    this.store.clearCredentials();
    this.queue.clear();
    this.serverById.clear();
    this.api = null;
    this.descriptionHistory = null;
    this.s = { ...this.s, connected: false, base: '', user: null, workspaceId: null, entries: [], projects: [], tags: [], clients: [], prefs: {}, syncError: null, authError: false, live: 'off' };
    this._emit();
  }

  async start() {
    this._stopped = false;
    this._set({ loading: true });
    await this.bootstrap();
    this._set({ loading: false });
    this._startLive();
  }

  stop() {
    this._stopped = true;
    if (this._streamCtl) this._streamCtl.abort();
    this._streamCtl = null;
    for (const t of this._timers) clearTimeout(t);
    this._timers.clear();
  }

  _later(fn, ms) {
    const t = setTimeout(() => { this._timers.delete(t); if (!this._stopped) fn(); }, ms);
    this._timers.add(t);
  }

  _handleError(e) {
    if (e instanceof ApiError && e.isUnauthorized) { this._set({ authError: true, online: true, syncError: e.message }); return; }
    if (e instanceof ApiError && e.isTransient) { this._set({ online: false }); return; }
    this._set({ syncError: e && e.message ? e.message : String(e) });
  }

  async bootstrap() {
    try {
      const [session, projects, tags, clients, prefs] = await Promise.all([
        this.api.session(), this.api.projects(), this.api.tags(), this.api.clients(), this.api.preferences().catch(() => ({})),
      ]);
      const ws = (session.workspaces || [])[0];
      this.s.user = session.user || null;
      this.s.workspaceId = (session.user && session.user.default_workspace_id) || (ws && ws.id) || null;
      this.s.projects = projects; this.s.tags = tags; this.s.clients = clients; this.s.prefs = prefs || {};
      this.s.online = true; this.s.authError = false;
      await this.flush();
      await this.refresh();
    } catch (e) { this._handleError(e); }
    this._emit();
  }

  // ---------- reading ----------

  _historyRange() {
    const end = new Date(this.now() + 24 * 3600 * 1000);
    const start = new Date(this.now() - HISTORY_DAYS * 24 * 3600 * 1000);
    return [start.toISOString(), end.toISOString()];
  }

  /** Re-reads recent entries and every active timer. Skipped while local changes are still unsent. */
  async refresh() {
    if (!this.api) return;
    if (!this.queue.isEmpty) { await this.flush(); if (!this.queue.isEmpty) return; }
    try {
      const [a, b] = this._historyRange();
      const [list, running] = await Promise.all([this.api.entries(a, b), this.api.running()]);
      const all = new Map(list.map((e) => [e.id, e]));
      for (const entry of running) all.set(entry.id, entry);
      this.serverById = new Map([...all].map(([id, e]) => [id, e]));
      this.s.entries = [...all.values()].filter((e) => !e.server_deleted_at).sort((x, y) => Date.parse(y.start) - Date.parse(x.start));
      this.s.online = true; this.s.lastSync = this.now(); this.s.authError = false;
      this.s.syncError = null;
    } catch (e) { this._handleError(e); }
    this._emit();
  }

  async suggestEntryDescriptions(text, excludeId) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const { api, s: { user, workspaceId } } = this;
    if (!api || !user || !workspaceId) return [];
    const matching = (entries) => suggestDescriptions(entries.filter((entry) =>
      entry.workspace_id === workspaceId && entry.id !== excludeId && !entry.server_deleted_at), text, 6);
    const local = matching(this.s.entries);
    if (local.length >= 6 || !this.s.online) return local;

    const now = this.now();
    let history = this.descriptionHistory;
    if (!history || history.api !== api || history.userId !== user.id || now >= history.expiresAt) {
      const start = new Date(now - DESCRIPTION_HISTORY_DAYS * 86400000).toISOString();
      const [end] = this._historyRange();
      history = { api, userId: user.id, expiresAt: now + POLL_SAFETY_MS, entries: api.entries(start, end) };
      this.descriptionHistory = history;
    }
    let older;
    try { older = await history.entries; }
    catch { older = []; }
    if (this.api !== api || this.s.user?.id !== user.id || this.s.workspaceId !== workspaceId) return [];
    const byId = new Map(older.map((entry) => [entry.id, entry]));
    for (const entry of this.s.entries) byId.set(entry.id, entry);
    return matching([...byId.values()]);
  }

  async createTag(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed || !this.s.workspaceId) throw new Error('Enter a tag name');
    const tag = await this.api.createTag(this.s.workspaceId, trimmed);
    this.s.tags = [...this.s.tags.filter((entry) => entry.id !== tag.id), tag];
    this._emit();
    return tag;
  }

  async reloadPrefs() {
    try { this.s.prefs = await this.api.preferences(); this._emit(); } catch (e) { this._handleError(e); }
  }

  async savePrefs(partial) {
    const merged = { ...this.s.prefs, ...partial };
    this.s.prefs = merged; this._emit();
    try { const saved = await this.api.savePreferences(merged); if (saved && typeof saved === 'object') this.s.prefs = { ...merged, ...saved }; }
    catch (e) { this._handleError(e); throw e; }
    this._emit();
  }

  // ---------- live updates ----------

  _startLive() {
    this._runStream(Math.floor(this.now() / 1000) - 2, 0);
    this._later(() => this._safetyPoll(), POLL_SAFETY_MS);
  }

  async _safetyPoll() {
    await this.refresh();
    this._later(() => this._safetyPoll(), POLL_SAFETY_MS);
  }

  async _runStream(since, failures) {
    if (this._stopped || !this.api) return;
    const ctl = new AbortController();
    this._streamCtl = ctl;
    let cursor = since, gotData = false;
    try {
      this.s.live = 'sse'; this._emit();
      await this.api.stream(cursor, (list, id) => {
        gotData = true;
        if (id) cursor = id;
        this._applyChanges(list);
      }, ctl.signal);
      failures = 0; // clean end of stream (server cycles it): reconnect right away
      this._later(() => this._runStream(cursor, 0), 300);
    } catch (e) {
      if (ctl.signal.aborted || this._stopped) return;
      if (e instanceof ApiError && e.isUnauthorized) { this._handleError(e); this.s.live = 'off'; this._emit(); return; }
      failures = gotData ? 1 : failures + 1;
      this.s.live = failures >= 2 ? 'polling' : 'sse';
      this._emit();
      if (failures >= 2) this._later(() => this.refresh(), 100);
      const delay = Math.min(60000, 2000 * 2 ** Math.min(failures, 5));
      this._later(() => this._runStream(cursor, failures), failures >= 2 ? Math.min(delay, POLL_FALLBACK_MS) : delay);
    }
  }

  _applyChanges(list) {
    for (const c of list) { if (c.server_deleted_at) this.serverById.delete(c.id); else this.serverById.set(c.id, c); }
    if (!this.queue.isEmpty) return; // local edits win until they are sent; refresh() follows the flush
    this.s.entries = mergeChanges(this.s.entries, list);
    this.s.lastSync = this.now();
    this._emit();
  }

  // ---------- writing (optimistic + queue) ----------

  _localEntry(id, e) {
    const start = e.start, stop = e.stop || null;
    return {
      id, workspace_id: e.workspace_id, description: e.description || '', project_id: e.project_id ?? null, task_id: e.task_id ?? null,
      tag_ids: e.tag_ids || [], tags: [], billable: !!e.billable, start, stop,
      duration: stop ? Math.round((Date.parse(stop) - Date.parse(start)) / 1000) : -Math.floor(Date.parse(start) / 1000),
      uid: this.s.user && this.s.user.id, at: new Date(this.now()).toISOString(),
    };
  }

  _sortEntries() { this.s.entries.sort((x, y) => Date.parse(y.start) - Date.parse(x.start)); }

  _create(entry) {
    const tempId = this.queue.allocateTempId();
    const e = { ...entry, workspace_id: entry.workspace_id || this.s.workspaceId };
    this.queue.enqueue({ type: 'create', tempId, entry: { workspace_id: e.workspace_id, description: e.description || '', project_id: e.project_id ?? null, task_id: e.task_id ?? null, tag_ids: e.tag_ids || [], tags: [], billable: !!e.billable, start: e.start, stop: e.stop || null } });
    this.s.entries.push(this._localEntry(tempId, e));
    this._sortEntries();
    return tempId;
  }

  _stopLocal(id, atIso) {
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    e.stop = atIso;
    e.duration = Math.max(0, Math.round((Date.parse(atIso) - Date.parse(e.start)) / 1000));
    this.queue.enqueue({ type: 'stop', id, workspaceId: e.workspace_id, at: atIso });
  }

  async _after() { this._emit(); await this.flush(); }

  /** Start a timer now (or at `start`), leaving other timers running. */
  async startTimer({ description = '', project_id = null, tag_ids = [], billable = true, start } = {}) {
    const startIso = start || new Date(this.now()).toISOString();
    const id = this._create({ description, project_id, tag_ids, billable, start: startIso, stop: null });
    await this._after();
    return this.queue.resolve(id);
  }

  async stopTimer(atMs, id) {
    const running = this.running;
    const entry = id == null ? (running.length === 1 ? running[0] : null) : running.find((e) => e.id === this.queue.resolve(id));
    if (!entry) return;
    this._stopLocal(entry.id, new Date(atMs ?? this.now()).toISOString());
    await this._after();
  }

  /** Start a new running entry copying an existing one. */
  async continueEntry(id) {
    const src = this.s.entries.find((e) => e.id === id);
    if (!src) return;
    return this.startTimer({ description: src.description, project_id: src.project_id, tag_ids: src.tag_ids });
  }

  /** Continue the most recent entry, or start an empty one. */
  async toggleTimer() {
    if (this.running.length) return this.stopTimer();
    const last = this.s.entries.find((e) => e.stop);
    return last ? this.continueEntry(last.id) : this.startTimer({});
  }

  async createEntry({ description = '', project_id = null, tag_ids = [], billable = true, start, stop }) {
    if (!start || !stop) throw new Error('A manual entry needs a start and a stop time');
    if (Date.parse(stop) <= Date.parse(start)) throw new Error('The stop time must be after the start time');
    this._create({ description, project_id, tag_ids, billable, start, stop });
    await this._after();
  }

  async updateEntry(id, patch) {
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    const server = this.serverById.get(id) || (id < 0 ? null : e);
    const eff = effectivePatch(e, patch);
    if (!Object.keys(eff).length) return;
    if (eff.start && (eff.stop || e.stop) && Date.parse(eff.stop || e.stop) <= Date.parse(eff.start)) throw new Error('The stop time must be after the start time');
    this.queue.enqueue({ type: 'update', id, workspaceId: e.workspace_id, patch: eff, base: id < 0 ? {} : buildBase(server, eff) });
    Object.assign(e, eff);
    if (e.stop) e.duration = Math.round((Date.parse(e.stop) - Date.parse(e.start)) / 1000);
    this._sortEntries();
    await this._after();
  }

  async splitEntry(id, at) {
    const e = this.s.entries.find((entry) => entry.id === this.queue.resolve(id));
    if (!e || e.id < 0 || !this.queue.isEmpty) throw new Error('Sync your changes before splitting this entry.');
    const bounds = splitBounds(e, this.now());
    const ms = Date.parse(at);
    if (!bounds || ms % 60000 !== 0 || ms < bounds.first || ms > bounds.last) {
      throw new Error('Choose a whole minute inside this entry.');
    }
    const api = this.api;
    const changes = await api.splitEntry(e.workspace_id, e.id, new Date(ms).toISOString());
    if (this.api === api) this._applyChanges(changes);
  }

  async deleteEntry(id) {
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    this.queue.enqueue({ type: 'delete', id, workspaceId: e.workspace_id });
    this.s.entries = this.s.entries.filter((x) => x.id !== id);
    await this._after();
  }

  /** Apply the operations planned by planIdle (times in ms). */
  async applyIdlePlan(ops) {
    for (const op of ops) {
      if (op.op === 'stop') this._stopLocal(op.id, new Date(op.at).toISOString());
      else if (op.op === 'delete') {
        const e = this.s.entries.find((x) => x.id === op.id);
        if (e) { this.queue.enqueue({ type: 'delete', id: op.id, workspaceId: e.workspace_id }); this.s.entries = this.s.entries.filter((x) => x.id !== op.id); }
      } else if (op.op === 'create') {
        this._create({ ...op.entry, start: new Date(op.entry.start).toISOString(), stop: op.entry.stop ? new Date(op.entry.stop).toISOString() : null });
      }
    }
    await this._after();
  }

  // ---------- sync ----------

  async flush() {
    if (this._flushing || !this.api || this.queue.isEmpty) return;
    this._flushing = true; this.s.syncing = true; this._emit();
    try {
      const r = await this.queue.replay(this.api.executor(), (tempId, created) => {
        const i = this.s.entries.findIndex((e) => e.id === tempId);
        this.serverById.set(created.id, created);
        if (i !== -1) {
          // keep any later local changes (e.g. a stop) that are still queued; refresh() reconciles afterwards
          const local = this.s.entries[i];
          this.s.entries[i] = { ...local, id: created.id };
        }
      });
      if (r.status === 'offline') { this.s.online = false; this.s.syncError = null; this._later(() => this.flush().then(() => this.refresh()), 15000); }
      else if (r.status === 'failed') { this.s.online = true; if (r.unauthorized) this.s.authError = true; this.s.syncError = r.message; }
      else { this.s.online = true; this.s.syncError = null; this.s.authError = false; }
      if (r.status === 'synced') { this._flushing = false; this.s.syncing = false; await this.refresh(); }
    } finally { this._flushing = false; this.s.syncing = false; this._emit(); }
  }

  async retryQueue() { this.s.syncError = null; await this.flush(); }
  async discardBlocked() { this.queue.dropFirst(); this.s.syncError = null; this._emit(); await this.flush(); await this.refresh(); }

  async reminderStatus() { try { return await this.api.reminderStatus(); } catch (e) { return null; } }
}

module.exports = { Controller };
