// Global app state, preferences and metadata cache. Views read `state` and subscribe with on().
import { get, post, ApiError } from './api.js';

export const TIMER_VIEWS = [['list', 'List'], ['week', 'Week'], ['day', 'Day'], ['timesheet', 'Timesheet']];
const isTimerView = (value) => TIMER_VIEWS.some(([view]) => view === value);

export const DEFAULT_PREFS = {
  date_format: 'DD/MM/YYYY', time_format: 'H:mm', duration_format: 'improved', first_day_of_week: 1,
  default_timer_view: 'remember',
  idle_detection: false, idle_minutes: 5, reminder_enabled: false, reminder_interval_minutes: 60,
  reminder_from: '09:00', reminder_to: '17:00', reminder_weekdays: [1, 2, 3, 4, 5],
  pomodoro_enabled: false, pomodoro_focus_minutes: 25, pomodoro_break_minutes: 5, pomodoro_track_breaks: false,
  running_entry_warning: 'never', calendar_ics_urls: [], leave_dates: [], keyboard_shortcuts: true,
  stop_at_day_end: false, day_end_time: '18:00',
};

export function resolveTimerView(urlView, preferredView, lastView) {
  const view = urlView || (isTimerView(preferredView) ? preferredView : lastView);
  return isTimerView(view) ? view : 'list';
}

export const state = {
  session: null,   // {user, workspaces, ...}
  user: null,
  wid: null,       // current workspace id
  admin: false,    // admin of current workspace
  tz: 'UTC',
  prefs: { ...DEFAULT_PREFS },
  projects: [], clients: [], tags: [], tasks: [], favorites: [], members: [],
  current: null,   // most recently started running entry or null
  running: [],
  online: navigator.onLine,
  pending: 0, pendingProject: false, syncing: false,
};

const listeners = new Map();
export function on(evt, fn) {
  if (!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(fn);
  return () => listeners.get(evt).delete(fn);
}
export function emit(evt, data) {
  for (const fn of listeners.get(evt) || []) {
    try { fn(data); } catch (e) { console.error(`listener for ${evt} failed`, e); }
  }
}

// Last known server data, so the app can start while offline.
function bootCacheRead() { try { return JSON.parse(localStorage.getItem('tt.boot') || 'null'); } catch { return null; } }
function bootCacheWrite(patch) {
  try { localStorage.setItem('tt.boot', JSON.stringify({ ...(bootCacheRead() || {}), ...patch })); } catch { /* quota or disabled */ }
}

/** Loads the session; returns 'ok' | 'forbidden'. Throws for other errors. */
export async function loadSession() {
  state.forbiddenMessage = null;
  let initial;
  try {
    try {
      initial = await get('/tt/v1/bootstrap');
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status < 500)) throw error;
      // An older server or an unavailable metadata read should still let the user open the app.
      initial = { session: await get('/tt/v1/session') };
    }
    if (bootCacheRead()?.session?.user?.id !== initial.session.user.id) clearCachedSession();
  } catch (e) {
    if (e instanceof ApiError && e.status === 403 && !e.sessionExpired) { state.forbiddenMessage = e.message; return 'forbidden'; }
    const cached = e instanceof ApiError && e.network ? bootCacheRead() : null;
    if (!cached || !cached.session) throw e;
    initial = cached;
    state.online = false;
  }
  const s = initial.session;
  state.session = s;
  state.user = s.user;
  state.tz = s.user.timezone || 'UTC';
  const pref = Number(localStorageGet('tt.wid'));
  const ws = s.workspaces.find((w) => w.id === pref) || s.workspaces.find((w) => w.id === s.user.default_workspace_id) || s.workspaces[0];
  if (!ws) return 'forbidden';
  setWorkspace(ws.id);
  applyPrefs(initial.prefs);
  if (initial.meta && (state.online || initial.meta.wid === ws.id)) applyMeta(initial.meta, ws.id);
  if (state.online && initial.meta) {
    bootCacheWrite({ session: s, prefs: initial.prefs, meta: { ...initial.meta, wid: ws.id } });
  } else if (state.online) {
    bootCacheWrite({ session: s });
    await Promise.allSettled([loadPrefs(), loadMeta()]);
  }
  return 'ok';
}

export function clearCachedSession() {
  try { localStorage.removeItem('tt.boot'); } catch { /* Browser storage may be disabled. */ }
}

export function setWorkspace(wid) {
  state.wid = wid;
  const ws = state.session.workspaces.find((w) => w.id === wid);
  state.admin = !!(ws && ws.admin);
  localStorageSet('tt.wid', String(wid));
}
export const workspace = () => state.session && state.session.workspaces.find((w) => w.id === state.wid);
export function canCreateProjects(ws = workspace(), guest = state.session && state.session.guest) {
  return guest !== true && !!ws && (!!ws.admin || ws.only_admins_may_create_projects === false);
}

export async function loadPrefs() {
  let p;
  try { p = await get('/api/v9/me/preferences'); bootCacheWrite({ prefs: p }); } catch (e) {
    const c = e.network ? bootCacheRead() : null;
    if (!c) throw e;
    p = c.prefs;
  }
  applyPrefs(p);
}

function applyPrefs(prefs) {
  state.prefs = { ...DEFAULT_PREFS, ...(prefs || {}) };
  if (!isTimerView(state.prefs.default_timer_view)) state.prefs.default_timer_view = DEFAULT_PREFS.default_timer_view;
  emit('prefs');
}
export async function savePrefs(changes) {
  Object.assign(state.prefs, changes);
  emit('prefs');
  await post('/api/v9/me/preferences', changes);
}

/** Projects, clients, tags, tasks, favourites for the current workspace. */
export async function loadMeta() {
  const w = state.wid;
  let projects, clients, tags, tasks, favorites;
  try {
    [projects, clients, tags, tasks, favorites] = await Promise.all([
      get('/api/v9/me/projects'), get('/api/v9/me/clients'), get('/api/v9/me/tags'), get('/api/v9/me/tasks'),
      get('/api/v9/me/favorites'),
    ]);
    bootCacheWrite({ meta: { projects, clients, tags, tasks, favorites, wid: w } });
  } catch (e) {
    const c = e.network ? bootCacheRead() : null;
    if (!c || !c.meta || c.meta.wid !== w) throw e;
    ({ projects, clients, tags, tasks, favorites } = c.meta);
  }
  applyMeta({ projects, clients, tags, tasks, favorites }, w);
}

function applyMeta({ projects, clients, tags, tasks, favorites }, w) {
  state.projects = (projects || []).filter((p) => p.workspace_id === w);
  state.clients = (clients || []).filter((c) => (c.wid || c.workspace_id) === w);
  state.tags = (tags || []).filter((t) => t.workspace_id === w);
  state.tasks = (tasks || []).filter((t) => t.workspace_id === w);
  state.favorites = (favorites || []).filter((f) => f.workspace_id === w);
  emit('meta');
}
export async function loadMembers() {
  try { state.members = await get(`/api/v9/workspaces/${state.wid}/users`); } catch { state.members = []; }
  return state.members;
}

export const projectById = (id) => state.projects.find((p) => p.id === id) || null;
export const clientById = (id) => state.clients.find((c) => c.id === id) || null;
export const taskById = (id) => state.tasks.find((t) => t.id === id) || null;
export const tagById = (id) => state.tags.find((t) => t.id === id) || null;
export const memberName = (uid) => (state.members.find((m) => m.id === uid) || {}).fullname || String(uid);

export function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
export function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }
