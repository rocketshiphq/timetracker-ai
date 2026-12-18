// Pure logic shared by the background worker, popup, options page and content script.
// No chrome.* or DOM access here so it can be unit tested with node --test.

import { organization } from './organization.js';

const trimSlashes = (v) => String(v || '').trim().replace(/\/+$/, '');
// Default server and web app for this build; empty when the build has no organization configuration.
export const TEAM_API_URL = trimSlashes(organization.apiBaseURL);
export const TEAM_WEB_URL = trimSlashes(organization.webBaseURL) ? `${trimSlashes(organization.webBaseURL)}/` : '';
export const ORGANIZATION_NAME = String(organization.organizationName || '').trim();

export const DEFAULT_SETTINGS = {
  serverUrl: TEAM_API_URL,
  token: '',
  idleEnabled: false,
  idleMinutes: 5,
  remindersEnabled: false,
  remindersInterval: 60,
  remindersFrom: '09:00',
  remindersTo: '17:00',
  remindersWeekdays: [1, 2, 3, 4, 5],
  stopAtDayEnd: false,
  dayEndTime: '17:00',
  defaultProjectId: null,
  // Page integrations. ClickUp is part of the default install; the others need host permission, requested from Options.
  integrations: { clickup: true },
  // Origins (e.g. https://example.com/*) where the user enabled the generic floating button from the popup.
  siteButtons: [],
};

export function integrationEnabled(settings, id) {
  return !!{ ...DEFAULT_SETTINGS.integrations, ...(settings?.integrations || {}) }[id];
}

export function normalizeServerUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

const pad = (n) => String(n).padStart(2, '0');

/** h:mm:ss */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Short badge text: h:mm (e.g. "1:05", "0:05"). */
export function formatBadge(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}`;
}

/** Total of entries (seconds); running entries (negative duration) use nowMs. */
export function entrySeconds(entry, nowMs = Date.now()) {
  if (!entry) return 0;
  if (entry.duration < 0) {
    return Math.max(0, Math.floor((nowMs - Date.parse(entry.start)) / 1000));
  }
  return entry.duration || 0;
}

export function totalSeconds(entries, nowMs = Date.now()) {
  return (entries || []).reduce((sum, e) => sum + entrySeconds(e, nowMs), 0);
}

export function isRunning(entry) {
  return !!entry && (entry.duration < 0 || !entry.stop);
}

// ---------- ClickUp ----------

/** "[86abc] Title" */
export function buildClickUpDescription(taskId, title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  const id = String(taskId || '').trim();
  if (!id) return t;
  return t ? `[${id}] ${t}` : `[${id}]`;
}

/** Task id from a ClickUp URL: /t/86abc or /t/<team>/<id> or ?p= query on list views. */
export function extractClickUpTaskId(urlString) {
  let u;
  try { u = new URL(urlString); } catch { return null; }
  const m = u.pathname.match(/\/t\/(?:[^/]+\/)?([A-Za-z0-9_-]+)\/?$/);
  if (m) return m[1];
  const p = u.searchParams.get('p');
  if (p && /^[A-Za-z0-9_-]+$/.test(p)) return p;
  return null;
}

/** Description prefix check: does this entry belong to the ClickUp task? */
export function entryMatchesTask(entry, taskId) {
  if (!entry || !taskId) return false;
  return String(entry.description || '').startsWith(`[${taskId}]`);
}

/**
 * Guess project by matching ClickUp context names (list, folder, space; most specific first)
 * against project names, case-insensitively. Returns project or null.
 */
export function matchProject(contextNames, projects, { loose = false } = {}) {
  const norm = loose
    ? (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    : (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const list = (projects || []).filter((p) => p.active !== false);
  for (const name of contextNames || []) {
    const n = norm(name);
    if (!n) continue;
    const hit = list.find((p) => norm(p.name) === n);
    if (hit) return hit;
  }
  return null;
}

export function pickProjectForTask(contextNames, projects, defaultProjectId, opts) {
  const hit = matchProject(contextNames, projects, opts);
  if (hit) return hit.id;
  return defaultProjectId || null;
}

// ---------- Time-of-day helpers ----------

export function parseHHMM(str, fallbackMinutes = 0) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || ''));
  if (!m) return fallbackMinutes;
  return Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]);
}

export function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes();
}

// ---------- Reminders ----------

/** ISO weekday 1..7 (Mon..Sun) */
export function isoWeekday(date) {
  return date.getDay() === 0 ? 7 : date.getDay();
}

export function inReminderWindow(date, s) {
  if (!(s.remindersWeekdays || []).includes(isoWeekday(date))) return false;
  const m = minutesOfDay(date);
  return m >= parseHHMM(s.remindersFrom, 540) && m < parseHHMM(s.remindersTo, 1020);
}

/**
 * Should a "you are not tracking" reminder fire now?
 * lastReminderMs: when we last reminded (or null). lastStoppedMs: when the user last had a timer running/stopped (null ok).
 */
export function shouldRemind({ now, settings, hasRunning, lastReminderMs = null }) {
  if (!settings.remindersEnabled || hasRunning) return false;
  if (!inReminderWindow(now, settings)) return false;
  const gap = Math.max(1, settings.remindersInterval) * 60000;
  return lastReminderMs == null || now.getTime() - lastReminderMs >= gap;
}

/** Next Date >= `from` that is inside the reminder window and aligned to the interval from the window start. */
export function nextReminderTime(from, s) {
  const interval = Math.max(1, s.remindersInterval);
  const start = parseHHMM(s.remindersFrom, 540);
  const end = parseHHMM(s.remindersTo, 1020);
  for (let d = 0; d < 8; d++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + d);
    if (!(s.remindersWeekdays || []).includes(isoWeekday(day))) continue;
    for (let m = start; m < end; m += interval) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(m / 60), m % 60);
      if (t.getTime() >= from.getTime()) return t;
    }
  }
  return null;
}

// ---------- Stop at day end ----------

/** True once per day when now >= dayEnd and a timer is running that started before day end. */
export function shouldStopAtDayEnd({ now, settings, entry, lastStopDay = null }) {
  if (!settings.stopAtDayEnd || !isRunning(entry)) return false;
  const dayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (lastStopDay === dayKey) return false;
  const endMin = parseHHMM(settings.dayEndTime, 1020);
  if (minutesOfDay(now) < endMin) return false;
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(endMin / 60), endMin % 60);
  return Date.parse(entry.start) <= dayEnd.getTime();
}

export function dayKey(now) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Stop time to use for a day-end stop: the configured day end of the entry's start day, never before start. */
export function dayEndStopTime(now, settings, entry) {
  const endMin = parseHHMM(settings.dayEndTime, 1020);
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(endMin / 60), endMin % 60);
  const start = Date.parse(entry.start);
  return new Date(Math.max(start, Math.min(t.getTime(), now.getTime())));
}

// ---------- Idle ----------

/**
 * Decide what to do on chrome.idle state change.
 * state: 'active' | 'idle' | 'locked'. prev: { idleSince: ms|null }.
 * Returns { idleSince, prompt, idleSeconds }.
 */
export function decideIdle({ state, nowMs, prev, entry, settings }) {
  const idleSince = prev?.idleSince ?? null;
  if (!settings.idleEnabled) return { idleSince: null, prompt: false, idleSeconds: 0 };
  if (state === 'idle' || state === 'locked') {
    // Chrome reports idle after the detection interval has elapsed, so idle began that long ago.
    // When locked straight away, idle begins now.
    if (idleSince != null) return { idleSince, prompt: false, idleSeconds: 0 };
    const since = state === 'idle' ? nowMs - settings.idleMinutes * 60000 : nowMs;
    return { idleSince: isRunning(entry) ? since : null, prompt: false, idleSeconds: 0 };
  }
  // active
  if (idleSince == null) return { idleSince: null, prompt: false, idleSeconds: 0 };
  const idleSeconds = Math.max(0, Math.floor((nowMs - idleSince) / 1000));
  const startedBeforeIdle = isRunning(entry) && Date.parse(entry.start) < idleSince;
  const prompt = startedBeforeIdle && idleSeconds >= 60;
  return { idleSince: null, prompt, idleSeconds };
}

// ---------- Misc ----------

export function uniqueRecentDescriptions(entries, limit = 30) {
  const seen = new Map();
  for (const e of entries || []) {
    const d = (e.description || '').trim();
    if (!d) continue;
    const k = d.toLowerCase();
    if (!seen.has(k)) seen.set(k, e);
    if (seen.size >= limit) break;
  }
  return [...seen.values()];
}

export function filterPickerProjects(projects, query, workspaceId, allowWorkspaceChange = false) {
  const text = query.trim().toLowerCase();
  const active = projects.filter((project) => project.active !== false && !project.template);
  const inWorkspace = workspaceId == null ? active
    : active.filter((project) => String(project.workspace_id) === String(workspaceId));
  const options = allowWorkspaceChange && !inWorkspace.length
    ? active.filter((project) => project.workspace_id != null) : inWorkspace;
  return options.filter((project) => project.name.toLowerCase().includes(text));
}

export function filterSuggestions(entries, query, limit = 6) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  return uniqueRecentDescriptions(entries, 200)
    .filter((e) => e.description.toLowerCase().includes(q) && e.description.toLowerCase() !== q)
    .slice(0, limit);
}

export function startOfDayISO(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
}
export function endOfDayISO(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).toISOString();
}

// ---------- Generic page fallback ----------

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);

/** Names to try against project names for a page host, most specific first: host, registrable domain, brand label. */
export function hostContextNames(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return h ? [h] : [];
  const tld = labels[labels.length - 1];
  let i = labels.length - 2;
  if (tld.length === 2 && SECOND_LEVEL.has(labels[i]) && labels.length >= 3) i -= 1;
  const brand = labels[i];
  const domain = labels.slice(i).join('.');
  return [...new Set([h, domain, brand])];
}

/** Page title without notification counters and "- Site name" style suffixes/prefixes. */
export function cleanPageTitle(title, host) {
  let t = String(title || '').replace(/\s+/g, ' ').trim().replace(/^\(\d+\+?\)\s*/, '');
  const names = hostContextNames(host);
  const brand = names[names.length - 1] || '';
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const isSite = (seg) => {
    const n = norm(seg);
    return !!n && !!brand && (n.includes(norm(brand)) || (norm(brand).length > 3 && norm(brand).includes(n) && n.length > 3));
  };
  const SEP = /\s+(?:[-\u2013\u2014|\u00b7:]|::)\s+/;
  let parts = t.split(SEP);
  while (parts.length > 1 && isSite(parts[parts.length - 1])) parts.pop();
  while (parts.length > 1 && isSite(parts[0])) parts.shift();
  t = parts.join(' - ').trim();
  return t || String(host || '').replace(/^www\./, '');
}

/** Build the entry fields for starting a timer on an arbitrary page. */
export function pageEntryFor({ title, url }, projects, defaultProjectId) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* keep empty */ }
  return {
    description: cleanPageTitle(title, host),
    project_id: pickProjectForTask(hostContextNames(host), projects, defaultProjectId, { loose: true }),
    host,
  };
}

export function originPattern(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? `${u.origin}/*` : null; } catch { return null; }
}
