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
    this.accounts = new Map();
    this.account = null;
    this.verifiedApi = null;
    this.queue = new OfflineQueue();
    this.serverById = new Map();   // last entry values seen from the server (basis for `_base`)
    this.s = {
      connected: false, base: '', tokenStorage: null, user: null, workspaceId: null,
      projects: [], tags: [], clients: [], entries: [], prefs: {},
      online: true, syncing: false, queueCount: this.queue.count, syncError: null, authError: false, live: 'off', lastSync: null, loading: false,
      legacyQueue: store.hasLegacyQueue?.() ?? false, queueNotice: null, blockedOperationId: null, accountGeneration: 0,
    };
    this._streamCtl = null;
    this._bootstrapRetry = null;
    this._timers = new Set();
    this._flushing = new Set();
    this._stopped = true;
  }

  get state() { return this.s; }
  get running() { return this.s.entries.filter((e) => !e.stop); }
  get current() { return this.running[0] || null; }
  _emit() { this.s.queueCount = this.queue.count; this.emit('state', this.s); }
  _set(patch) { Object.assign(this.s, patch); this._emit(); }

  _activateAccount(userId) {
    const key = [this.api.baseURL, userId];
    const id = JSON.stringify(key);
    this.account = null;
    this.queue = new OfflineQueue();
    this.serverById.clear();
    Object.assign(this.s, { user: null, workspaceId: null, entries: [], projects: [], tags: [], clients: [], prefs: {},
      accountGeneration: this.s.accountGeneration + 1, blockedOperationId: null });
    if (!this.accounts.has(id)) {
      this.accounts.set(id, {
        key,
        snapshot: this.store.loadSnapshot(key) || {},
        queue: new OfflineQueue({
          load: () => this.store.loadQueue(key),
          save: (queue) => this.store.saveQueue(key, queue),
        }),
      });
    }
    this.account = this.accounts.get(id);
    this.queue = this.account.queue;
    const { user, workspaceId, projects, tags, clients, prefs } = this.account.snapshot;
    Object.assign(this.s, { user: user || null, workspaceId: workspaceId || null,
      projects: projects || [], tags: tags || [], clients: clients || [], prefs: prefs || {} });
    this._restorePendingEntries();
  }

  _saveSnapshot(account, changes) {
    const snapshot = { ...account.snapshot, ...structuredClone(changes) };
    this.store.saveSnapshot(account.key, snapshot);
    account.snapshot = snapshot;
  }

  _restorePendingEntries() {
    const confirmed = this.account?.snapshot.entries || [];
    this.serverById = new Map(confirmed.map((entry) => [entry.id, entry]));
    const entries = new Map(confirmed.map((entry) => [entry.id, { ...entry }]));
    for (const { op } of this.queue.items) {
      const workspaceId = op.type === 'create' ? op.entry.workspace_id : op.workspaceId;
      if (!this._allowsWorkspace(workspaceId)) continue;
      if (op.type === 'create') {
        const id = this.queue.resolve(op.tempId);
        if (!entries.has(id)) entries.set(id, this._localEntry(id, op.entry));
      } else {
        const id = this.queue.resolve(op.id);
        const entry = entries.get(id);
        if (!entry || entry.workspace_id !== workspaceId) continue;
        if (op.type === 'delete') entries.delete(id);
        if (op.type === 'update') Object.assign(entry, op.patch);
        if (op.type === 'stop') entry.stop = op.at;
        if (entry.stop) entry.duration = Math.max(0, Math.round((Date.parse(entry.stop) - Date.parse(entry.start)) / 1000));
      }
    }
    this.s.entries = [...entries.values()].filter((entry) => this._allowsWorkspace(entry.workspace_id) && !entry.server_deleted_at);
    this._sortEntries();
  }

  _allowsWorkspace(workspaceId) {
    return this.account?.snapshot.workspaceIds?.includes(workspaceId) ?? false;
  }

  _requireWorkspace(workspaceId) {
    if (!this.account || !this.s.user || !this._allowsWorkspace(workspaceId)) {
      throw new Error('Connect to Time Tracker to confirm access to this workspace before recording.');
    }
  }

  // ---------- connection ----------

  /** Loads stored credentials and starts syncing. */
  async init() {
    const c = this.store.loadCredentials();
    if (!c) { this._set({ connected: false }); return; }
    this.api = new ApiClient({ baseURL: c.base, token: c.token, fetchImpl: this.fetchImpl });
    this.s.base = c.base;
    this.s.connected = true;
    if (Number.isSafeInteger(c.userId) && c.userId > 0) {
      try { this._activateAccount(c.userId); }
      catch (error) { this._handleError(error); }
    }
    await this.start();
  }

  /** Validates the token against the server, stores it and starts syncing. Throws ApiError / Error. */
  async connect({ base, token, canConnect = () => true }) {
    const b = normalizeBase(base);
    const t = String(token || '').trim();
    if (!t) throw new Error('Paste your API token');
    const api = new ApiClient({ baseURL: b, token: t, fetchImpl: this.fetchImpl });
    const session = await api.session();
    if (!canConnect()) return false;
    const userId = session.user?.id;
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Time Tracker did not confirm the account.');
    const where = this.store.saveCredentials({ base: b, token: t, userId });
    this.stop();
    this.api = api;
    this.verifiedApi = null;
    this.descriptionHistory = null;
    this.s = { ...this.s, connected: true, base: b, tokenStorage: where, authError: false, syncError: null, online: true, syncing: false, live: 'off', lastSync: null, queueNotice: null };
    try { this._activateAccount(userId); }
    catch (error) { this._handleError(error); throw error; }
    await this.start(session);
    return true;
  }

  disconnect() {
    this.stop();
    this.store.clearCredentials();
    this.account = null;
    this.verifiedApi = null;
    this.queue = new OfflineQueue();
    this.serverById.clear();
    this.api = null;
    this.descriptionHistory = null;
    this.s = { ...this.s, connected: false, base: '', user: null, workspaceId: null, entries: [], projects: [], tags: [], clients: [], prefs: {}, syncError: null, authError: false, live: 'off', syncing: false, loading: false, lastSync: null, queueNotice: null,
      accountGeneration: this.s.accountGeneration + 1, blockedOperationId: null };
    this._emit();
  }

  async start(session) {
    const api = this.api;
    this._stopped = false;
    this._set({ loading: true });
    await this.bootstrap(session);
    if (this.api !== api || this._stopped) return;
    this._set({ loading: false });
    this._startLive();
  }

  stop() {
    this._stopped = true;
    if (this._streamCtl) this._streamCtl.abort();
    this._streamCtl = null;
    for (const t of this._timers) clearTimeout(t);
    this._timers.clear();
    this._bootstrapRetry = null;
  }

  _later(fn, ms) {
    if (this._stopped) return;
    const t = setTimeout(() => { this._timers.delete(t); if (!this._stopped) fn(); }, ms);
    this._timers.add(t);
    return t;
  }

  _handleError(e) {
    if (e instanceof ApiError && e.isUnauthorized) { this._set({ authError: true, online: true, syncError: e.message }); return; }
    if (e instanceof ApiError && e.isTransient) { this._set({ online: false }); return; }
    this._set({ syncError: e && e.message ? e.message : String(e) });
  }

  async bootstrap(knownSession) {
    const api = this.api;
    try {
      const session = knownSession || await api.session();
      if (this.api !== api) return;
      const user = session.user;
      if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw new Error('Time Tracker did not confirm the account.');
      const workspaceIds = (session.workspaces || []).map((workspace) => workspace.id)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      const workspaceId = workspaceIds.includes(user.default_workspace_id) ? user.default_workspace_id : workspaceIds[0] ?? null;
      if (this.account?.key[1] !== user.id) {
        const tokenStorage = this.store.saveCredentials({ base: api.baseURL, token: api.token, userId: user.id });
        this._activateAccount(user.id);
        this.s.tokenStorage = tokenStorage;
      }
      const account = this.account;
      this._saveSnapshot(account, { user, workspaceId, workspaceIds });
      this.s.user = user;
      this.s.workspaceId = workspaceId;
      this._restorePendingEntries();
      this.verifiedApi = api;
      this._emit();
      const [projects, tags, clients, prefs] = await Promise.all([
        api.projects(), api.tags(), api.clients(), api.preferences().catch(() => this.s.prefs),
      ]);
      if (this.api !== api || this.account !== account) return;
      this._saveSnapshot(account, { projects, tags, clients, prefs });
      this.s.projects = projects; this.s.tags = tags; this.s.clients = clients; this.s.prefs = prefs || {};
      this.s.online = true; this.s.authError = false;
      await this.refresh();
    } catch (e) {
      if (this.api === api) {
        this._handleError(e);
        if (e instanceof ApiError && e.isTransient && this.verifiedApi !== api && !this._bootstrapRetry) {
          this._bootstrapRetry = this._later(() => {
            this._bootstrapRetry = null;
            this.refresh();
          }, 15000);
        }
      }
    }
    if (this.api === api) this._emit();
  }

  // ---------- reading ----------

  _historyRange() {
    const end = new Date(this.now() + 24 * 3600 * 1000);
    const start = new Date(this.now() - HISTORY_DAYS * 24 * 3600 * 1000);
    return [start.toISOString(), end.toISOString()];
  }

  /** Re-reads recent entries and every active timer. Skipped while local changes are still unsent. */
  async refresh() {
    const { api, account, queue } = this;
    if (!api) return;
    if (this.verifiedApi !== api) return this.bootstrap();
    if (!queue.isEmpty) return this.flush();
    const revision = queue.revision, snapshot = account.snapshot;
    try {
      const [a, b] = this._historyRange();
      const [list, running] = await Promise.all([api.entries(a, b), api.running()]);
      if (this.api !== api || this.account !== account || account.snapshot !== snapshot || !queue.isEmpty || queue.revision !== revision) return;
      const all = new Map(list.map((e) => [e.id, e]));
      for (const entry of running) all.set(entry.id, entry);
      const entries = [...all.values()].filter((entry) => this._allowsWorkspace(entry.workspace_id) && !entry.server_deleted_at);
      this._saveSnapshot(account, { entries });
      this._restorePendingEntries();
      this.s.online = true; this.s.lastSync = this.now(); this.s.authError = false;
      this.s.syncError = null;
    } catch (e) { if (this.api === api && this.account === account) this._handleError(e); }
    if (this.api === api && this.account === account) this._emit();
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
    const generation = this.s.accountGeneration;
    const tag = await this.api.createTag(this.s.workspaceId, trimmed);
    if (generation !== this.s.accountGeneration) return tag;
    this.s.tags = [...this.s.tags.filter((entry) => entry.id !== tag.id), tag];
    this._emit();
    return tag;
  }

  async reloadPrefs() {
    const generation = this.s.accountGeneration;
    try {
      const prefs = await this.api.preferences();
      if (generation === this.s.accountGeneration) this._set({ prefs });
    } catch (e) { if (generation === this.s.accountGeneration) this._handleError(e); }
  }

  async savePrefs(partial) {
    const generation = this.s.accountGeneration;
    const merged = { ...this.s.prefs, ...partial };
    this.s.prefs = merged; this._emit();
    try {
      const saved = await this.api.savePreferences(merged);
      if (generation === this.s.accountGeneration && saved && typeof saved === 'object') this._set({ prefs: { ...merged, ...saved } });
    } catch (e) {
      if (generation === this.s.accountGeneration) this._handleError(e);
      throw e;
    }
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
    const api = this.api;
    if (this._stopped || !api) return;
    const ctl = new AbortController();
    this._streamCtl = ctl;
    let cursor = since, gotData = false;
    try {
      this.s.live = 'sse'; this._emit();
      await api.stream(cursor, (list, id) => {
        if (ctl.signal.aborted || this.verifiedApi !== api || this.api !== api) return;
        gotData = true;
        if (id) cursor = id;
        this._applyChanges(list);
      }, ctl.signal);
      if (ctl.signal.aborted || this.api !== api) return;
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
    if (!this.queue.isEmpty) return;
    const changes = list.filter((entry) => this._allowsWorkspace(entry.workspace_id));
    const entries = mergeChanges(this.account.snapshot.entries || [], changes);
    this._saveSnapshot(this.account, { entries });
    this._restorePendingEntries();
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

  _canRecord(entry) {
    const id = entry.project_id;
    const project = this.s.projects.find((p) => p.id === id);
    return Number.isSafeInteger(id) && id > 0 && project?.active !== false &&
      (project?.workspace_id == null || project.workspace_id === (entry.workspace_id || this.s.workspaceId));
  }

  _create(entry) {
    const e = { ...entry, workspace_id: entry.workspace_id || this.s.workspaceId };
    this._requireWorkspace(e.workspace_id);
    if (!this._canRecord(e)) {
      throw new Error('Not recorded. Choose a project and try again.');
    }
    const tempId = this.queue.allocateTempId();
    this.queue.enqueue({ type: 'create', tempId, entry: { workspace_id: e.workspace_id, description: e.description || '', project_id: e.project_id ?? null, task_id: e.task_id ?? null, tag_ids: e.tag_ids || [], tags: [], billable: !!e.billable, start: e.start, stop: e.stop || null } });
    this.s.entries.push(this._localEntry(tempId, e));
    this._sortEntries();
    return tempId;
  }

  _stopLocal(id, atIso) {
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    this._requireWorkspace(e.workspace_id);
    this.queue.enqueue({ type: 'stop', id, workspaceId: e.workspace_id, at: atIso });
    e.stop = atIso;
    e.duration = Math.max(0, Math.round((Date.parse(atIso) - Date.parse(e.start)) / 1000));
  }

  async _after() { this._emit(); await this.flush(); }

  /** Start a timer now (or at `start`), leaving other timers running. */
  async startTimer({ description = '', project_id = null, tag_ids = [], billable = true, start } = {}) {
    const queue = this.queue;
    const startIso = start || new Date(this.now()).toISOString();
    const id = this._create({ description, project_id, tag_ids, billable, start: startIso, stop: null });
    await this._after();
    return queue.resolve(id);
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
    id = this.queue.resolve(id);
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    this._requireWorkspace(e.workspace_id);
    if (e.project_id && 'project_id' in patch && !patch.project_id) {
      throw new Error('Not recorded. Choose a project and try again.');
    }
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
    this._requireWorkspace(e.workspace_id);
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
    id = this.queue.resolve(id);
    const e = this.s.entries.find((x) => x.id === id);
    if (!e) return;
    this._requireWorkspace(e.workspace_id);
    this.queue.enqueue({ type: 'delete', id, workspaceId: e.workspace_id });
    this.s.entries = this.s.entries.filter((x) => x.id !== id);
    await this._after();
  }

  /** Apply the operations planned by planIdle (times in ms). */
  async applyIdlePlan(ops) {
    if (ops.some((op) => op.op === 'create' && !this._canRecord(op.entry))) {
      throw new Error('Timer still running. Assign a project before changing idle time.');
    }
    try {
      for (const op of ops) {
        if (op.op === 'stop') this._stopLocal(op.id, new Date(op.at).toISOString());
        else if (op.op === 'delete') {
          const e = this.s.entries.find((x) => x.id === op.id);
          if (e) {
            this._requireWorkspace(e.workspace_id);
            this.queue.enqueue({ type: 'delete', id: op.id, workspaceId: e.workspace_id });
            this.s.entries = this.s.entries.filter((x) => x.id !== op.id);
          }
        } else if (op.op === 'create') {
          this._create({ ...op.entry, start: new Date(op.entry.start).toISOString(), stop: op.entry.stop ? new Date(op.entry.stop).toISOString() : null });
        }
      }
    } finally {
      this._emit();
    }
    await this.flush();
  }

  // ---------- sync ----------

  async flush() {
    const { api, account, queue } = this;
    if (!api || this.verifiedApi !== api || !account || queue.isEmpty || this._flushing.has(queue)) return;
    const current = () => this.api === api && this.account === account;
    this._flushing.add(queue);
    this.s.syncing = true;
    this.s.blockedOperationId = null;
    this._emit();
    let synced = false;
    try {
      const r = await queue.replay(api.executor(account.key[1]), null, {
        canContinue: current,
        canSend: (workspaceId) => this._allowsWorkspace(workspaceId),
        onApplied: (op, reply) => {
          const previous = account.snapshot.entries || [];
          if (op.type === 'delete') this._saveSnapshot(account, { entries: previous.filter((entry) => entry.id !== op.id) });
          else if (reply?.id) this._saveSnapshot(account, { entries: mergeChanges(previous, [reply]) });
        },
      });
      if (!current()) return;
      this._restorePendingEntries();
      this.s.queueNotice = r.unavailable ? r.message : null;
      if (r.status === 'offline') { this.s.online = false; this.s.syncError = null; this._later(() => this.refresh(), 15000); }
      else if (r.status === 'failed') {
        this.s.online = true;
        if (r.unauthorized) this.s.authError = true;
        else this.s.blockedOperationId = queue.headId;
        this.s.syncError = r.message;
      }
      else { this.s.online = true; this.s.syncError = null; this.s.authError = false; }
      synced = r.status === 'synced';
    } catch (error) {
      if (current()) { this._restorePendingEntries(); this._handleError(error); }
    } finally {
      this._flushing.delete(queue);
      if (current()) { this.s.syncing = false; this._emit(); }
      else if (this.queue === queue && this.verifiedApi === this.api) this._later(() => this.refresh(), 0);
    }
    if (synced && current()) await this.refresh();
  }

  async retryQueue() { this.s.syncError = null; await this.refresh(); }
  async discardBlocked(expectedId) {
    if (!expectedId || this.s.blockedOperationId !== expectedId || this.queue.headId !== expectedId ||
        this._flushing.has(this.queue)) return false;
    this.queue.dropFirst();
    this.s.blockedOperationId = null;
    this.s.syncError = null;
    this._restorePendingEntries();
    this._emit();
    await this.refresh();
    return true;
  }

  async reminderStatus() { try { return await this.api.reminderStatus(); } catch (e) { return null; } }
}

module.exports = { Controller };
