import { DEFAULT_SETTINGS, normalizeServerUrl, startOfDayISO, endOfDayISO } from './core.js';
import { pickBase } from './offline.js';

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export class ApiError extends Error {
  constructor(status, message, network = false, detail = null) {
    super(message);
    this.status = status;
    this.network = network;
    this.detail = detail;
  }
}

function errorMessage(data, status) {
  if (typeof data === 'string' && data) return data;
  if (data && typeof data === 'object') {
    const m = data.message || data.error || data.detail;
    if (typeof m === 'string') return m;
    if (Array.isArray(m)) return m.map((x) => x.msg || JSON.stringify(x)).join('; ');
  }
  return `HTTP ${status}`;
}

export async function api(path, { method = 'GET', body, settings } = {}) {
  const s = settings || (await getSettings());
  if (!s.token) throw new ApiError(0, 'No API token configured');
  const base = normalizeServerUrl(s.serverUrl);
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Basic ' + btoa(`${s.token}:api_token`),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, 'Network error: the server could not be reached', true);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new ApiError(res.status, errorMessage(data, res.status), false, data?.detail);
  return data;
}

export async function getWorkspaceId() {
  const { wid } = await chrome.storage.local.get('wid');
  if (wid) return wid;
  const me = await api('/api/v9/me');
  await chrome.storage.local.set({ wid: me.default_workspace_id, meName: me.fullname });
  return me.default_workspace_id;
}

export const getCurrent = () => api('/api/v9/me/time_entries/current');
export async function getRunning() {
  try {
    return await api('/api/v9/me/time_entries/running');
  } catch (error) {
    const capturedByLegacyRoute = error.status === 422 && Array.isArray(error.detail) && error.detail.some(
      ({ loc, type }) => loc?.[0] === 'path' && loc[1] === 'te_id' && (type === 'int_parsing' || type === 'type_error.integer'),
    );
    if (error.status !== 404 && !capturedByLegacyRoute) throw error;
    const entry = await getCurrent();
    return entry ? [entry] : [];
  }
}
export const getProjects = () => api('/api/v9/me/projects');
export const getTags = () => api('/api/v9/me/tags');

export async function createTag(name, workspaceId) {
  const wid = workspaceId || await getWorkspaceId();
  return api(`/api/v9/workspaces/${wid}/tags`, { method: 'POST', body: { name } });
}

export async function getTodayEntries() {
  const q = `start_date=${encodeURIComponent(startOfDayISO())}&end_date=${encodeURIComponent(endOfDayISO())}`;
  return api(`/api/v9/me/time_entries?${q}`);
}

export async function getRecentEntries() {
  const end = new Date(Date.now() + 86400000);
  const start = new Date(Date.now() - 30 * 86400000);
  return api(`/api/v9/me/time_entries?start_date=${encodeURIComponent(start.toISOString())}&end_date=${encodeURIComponent(end.toISOString())}`);
}

export async function startEntry({ description = '', project_id = null, tag_ids = [], billable = false, start, stop, workspace_id } = {}) {
  const wid = workspace_id ?? await getWorkspaceId();
  const startIso = start || new Date().toISOString();
  const body = {
    created_with: 'time-tracker-extension',
    workspace_id: wid,
    start: startIso,
    duration: stop ? Math.max(0, Math.floor((Date.parse(stop) - Date.parse(startIso)) / 1000)) : -1,
    description,
    billable,
    tag_ids,
  };
  if (stop) body.stop = new Date(stop).toISOString();
  if (project_id) body.project_id = project_id;
  return api(`/api/v9/workspaces/${wid}/time_entries`, { method: 'POST', body });
}

export async function stopEntry(entry, stopAt) {
  const wid = entry.workspace_id || (await getWorkspaceId());
  if (stopAt) {
    const stop = new Date(stopAt).toISOString();
    const duration = Math.max(0, Math.floor((Date.parse(stop) - Date.parse(entry.start)) / 1000));
    return api(`/api/v9/workspaces/${wid}/time_entries/${entry.id}`, {
      method: 'PUT', body: { stop, duration, _base: { stop: null, duration: entry.duration ?? null } },
    });
  }
  return api(`/api/v9/workspaces/${wid}/time_entries/${entry.id}/stop`, { method: 'PATCH' });
}

/** Partial edit with per-field merge: `_base` holds the values we last saw for the fields we change. */
export async function updateEntry(entry, patch) {
  const wid = entry.workspace_id || (await getWorkspaceId());
  return api(`/api/v9/workspaces/${wid}/time_entries/${entry.id}`, {
    method: 'PUT', body: { ...patch, _base: pickBase(entry, patch) },
  });
}
