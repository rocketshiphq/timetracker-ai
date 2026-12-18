'use strict';
// Toggl v9 compatible client + /tt/v1 extensions (see docs/API.md). Uses fetch (Node 18+ / Electron).
const { ApiError } = require('./queue');
const { SSEParser } = require('./sse');

const CREATED_WITH = 'Time Tracker for Windows';

const basicAuth = (token) => 'Basic ' + Buffer.from(`${token}:api_token`).toString('base64');

function normalizeBase(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Enter the server URL');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error('The server URL must use https');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

class ApiClient {
  constructor({ baseURL, token, fetchImpl, timeoutMs = 15000 }) {
    this.baseURL = baseURL.replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.timeoutMs = timeoutMs;
  }

  _url(path, query) {
    const u = new URL(this.baseURL + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async _req(method, path, { query, body, signal, timeoutMs } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs ?? this.timeoutMs);
    if (signal) signal.addEventListener('abort', () => ctl.abort(), { once: true });
    let res;
    try {
      res = await this.fetch(this._url(path, query), {
        method,
        headers: { Authorization: basicAuth(this.token), Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
    } catch (e) {
      throw new ApiError('network', e && e.name === 'AbortError' ? 'Request timed out' : (e && e.cause && e.cause.code) || (e && e.message) || 'Network error');
    } finally { clearTimeout(timer); }
    const text = await res.text();
    if (res.status >= 200 && res.status < 300) {
      if (!text.trim()) return null;
      try { return JSON.parse(text); } catch { throw new ApiError('decoding', 'Unexpected server response'); }
    }
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = typeof j === 'string' ? j : (j?.message || j?.error || (typeof j?.detail === 'string' ? j.detail : text));
    } catch { /* keep text */ }
    if (res.status === 401 || (res.status === 403 && /incorrect username/i.test(msg))) {
      throw new ApiError('unauthorized', 'The API token was rejected. Reconnect in Settings.', res.status);
    }
    throw new ApiError('http', `Server error ${res.status}: ${String(msg).slice(0, 300)}`, res.status);
  }

  session() { return this._req('GET', '/tt/v1/session'); }
  projects() { return this._req('GET', '/api/v9/me/projects').then((l) => (l || []).filter((p) => p.active !== false)); }
  clients() { return this._req('GET', '/api/v9/me/clients').then((l) => l || []); }
  tags() { return this._req('GET', '/api/v9/me/tags').then((l) => l || []); }
  current() { return this._req('GET', '/api/v9/me/time_entries/current'); }
  async running() {
    try { return (await this._req('GET', '/api/v9/me/time_entries/running')) || []; }
    catch (error) {
      if (![404, 422].includes(error.status)) throw error;
      const entry = await this.current();
      return entry ? [entry] : [];
    }
  }
  createTag(workspaceId, name) { return this._req('POST', `/api/v9/workspaces/${workspaceId}/tags`, { body: { name } }); }
  entries(startISO, endISO) { return this._req('GET', '/api/v9/me/time_entries', { query: { start_date: startISO, end_date: endISO } }).then((l) => l || []); }
  preferences() { return this._req('GET', '/api/v9/me/preferences').then((p) => p || {}); }
  savePreferences(p) { return this._req('POST', '/api/v9/me/preferences', { body: p }); }
  reminderStatus() { return this._req('GET', '/tt/v1/reminders/status'); }

  _createBody(e) {
    const body = {
      workspace_id: e.workspace_id, description: e.description || '', billable: !!e.billable, start: e.start, created_with: CREATED_WITH,
    };
    if (e.stop) { body.stop = e.stop; body.duration = Math.round((Date.parse(e.stop) - Date.parse(e.start)) / 1000); } else body.duration = -1;
    if (e.project_id != null) body.project_id = e.project_id;
    if (e.task_id != null) body.task_id = e.task_id;
    if (e.tag_ids && e.tag_ids.length) body.tag_ids = e.tag_ids;
    if (e.tags && e.tags.length) body.tags = e.tags;
    return body;
  }

  createEntry(e) {
    return this._req('POST', `/api/v9/workspaces/${e.workspace_id}/time_entries`, { body: this._createBody(e) });
  }

  async replayCreate(entry, operationId, userId) {
    const body = this._createBody(entry);
    const query = { expected_user_id: userId, operation: 'create', offline_id: `tmp-${operationId.replaceAll('-', '')}` };
    let reply;
    try {
      reply = await this._req('POST', `/api/v9/workspaces/${entry.workspace_id}/offline-replay/v1`, { body, query });
    } catch (error) {
      if (error.status === 405 || error.status === 404 && /not found/i.test(error.message)) {
        throw new ApiError('notConfigured', 'The server does not yet support recording offline changes.');
      }
      if (error.kind === 'decoding') throw new ApiError('network', error.message);
      throw error;
    }
    if (!Number.isSafeInteger(reply?.id) || reply.id <= 0 ||
        reply.workspace_id !== entry.workspace_id || reply.user_id !== userId) {
      throw new ApiError('network', 'The server did not acknowledge the pending entry.');
    }
    return reply;
  }

  /** PUT with a per-field `_base` so a replayed offline edit never clobbers newer server values. */
  updateEntry(ws, id, patch, base) {
    const body = { ...patch, workspace_id: ws };
    if (base && Object.keys(base).length) body._base = base;
    return this._req('PUT', `/api/v9/workspaces/${ws}/time_entries/${id}`, { body });
  }
  stopEntry(ws, id, atISO) {
    if (atISO) return this.updateEntry(ws, id, { stop: atISO });
    return this._req('PATCH', `/api/v9/workspaces/${ws}/time_entries/${id}/stop`);
  }
  splitEntry(ws, id, at) {
    return this._req('POST', `/tt/v1/workspaces/${ws}/time_entries/${id}/split`, { body: { at } });
  }
  deleteEntry(ws, id) { return this._req('DELETE', `/api/v9/workspaces/${ws}/time_entries/${id}`); }

  /** Adapter for OfflineQueue.replay. */
  executor(userId) {
    return {
      create: (e, operationId) => this.replayCreate(e, operationId, userId),
      stop: (ws, id, at) => this.stopEntry(ws, id, at),
      update: (ws, id, patch, base) => this.updateEntry(ws, id, patch, base),
      delete: (ws, id) => this.deleteEntry(ws, id),
    };
  }

  /**
   * Streams /tt/v1/stream. Calls onEntries(list, lastId) per event; resolves when the server ends the stream
   * (about every 10 minutes) and rejects on errors. Abort with `signal`.
   */
  async stream(since, onEntries, signal) {
    let res;
    try {
      res = await this.fetch(this._url('/tt/v1/stream', { since }), {
        headers: { Authorization: basicAuth(this.token), Accept: 'text/event-stream' }, signal,
      });
    } catch (e) { if (signal && signal.aborted) return; throw new ApiError('network', (e && e.message) || 'Network error'); }
    if (res.status === 401 || res.status === 403) throw new ApiError('unauthorized', 'The API token was rejected.', res.status);
    if (res.status !== 200 || !res.body) throw new ApiError('http', `Stream error ${res.status}`, res.status);
    const parser = new SSEParser();
    const dec = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        for (const ev of parser.push(dec.decode(chunk, { stream: true }))) {
          if (ev.name !== 'time_entries') continue;
          try { onEntries(JSON.parse(ev.data), ev.id); } catch { /* ignore malformed event */ }
        }
      }
    } catch (e) {
      if (signal && signal.aborted) return;
      throw new ApiError('network', (e && e.message) || 'Stream interrupted');
    }
  }
}

module.exports = { ApiClient, basicAuth, normalizeBase, CREATED_WITH };
