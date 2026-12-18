import {
  formatBadge, entrySeconds, isRunning, shouldRemind, shouldStopAtDayEnd, dayEndStopTime, dayKey,
  decideIdle, formatDuration,
} from './lib/core.js';
import { OPTIONAL_INTEGRATIONS, integrationsToRegister } from './lib/integrations.js';
import {
  api, getSettings, ApiError,
} from './lib/api.js';
import { doStart, doStop, doEdit, replayQueue, getCachedTimers, clearCachedTimers, refreshCachedTimers, projectRequiredMessage } from './lib/sync.js';
import { pageEntryFor, originPattern } from './lib/core.js';

const TICK = 'tt-tick';
const ICON = 'icons/icon-128.png';

// ---------- state helpers (service worker is ephemeral: keep state in storage) ----------

async function getLocal(key, fallback = null) {
  const v = (await chrome.storage.local.get(key))[key];
  return v === undefined ? fallback : v;
}
const setLocal = (obj) => chrome.storage.local.set(obj);

async function setBadge(timers) {
  const [entry] = timers;
  if (!isRunning(entry)) {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: 'Time Tracker' });
    return;
  }
  const secs = entrySeconds(entry);
  await chrome.action.setBadgeBackgroundColor({ color: '#d4442e' });
  await chrome.action.setBadgeText({ text: formatBadge(secs) });
  const title = timers.length > 1 ? `${timers.length} timers running` : `${entry.description || '(no description)'} - ${formatDuration(secs)}`;
  await chrome.action.setTitle({ title });
}

/** Fetch the running timers from the server, cache them, and update the badge. */
export async function refreshRunning() {
  const s = await getSettings();
  if (!s.token) {
    await clearCachedTimers();
    await setLocal({ authError: 'Not configured' });
    await setBadge([]);
    return [];
  }
  try {
    const timers = await refreshCachedTimers();
    await setLocal({ lastSync: Date.now(), authError: null });
    await setBadge(timers);
    return timers;
  } catch (e) {
    await setLocal({ authError: e instanceof ApiError ? `${e.status || ''} ${e.message}`.trim() : String(e.message || e) });
    const cached = await getCachedTimers();
    await setBadge(cached);
    return cached;
  }
}

// ---------- optional page integrations ----------

/** Register content scripts for enabled, permitted optional integrations; unregister the rest. */
export async function syncIntegrations() {
  const s = await getSettings();
  const { origins = [] } = await chrome.permissions.getAll();
  const want = new Set(integrationsToRegister(s.integrations, origins));
  const registered = new Set((await chrome.scripting.getRegisteredContentScripts()).map((x) => x.id));
  // Generic per-site floating buttons the user enabled from the popup.
  const wantSites = new Map();
  for (const o of s.siteButtons || []) if ((origins || []).includes(o)) wantSites.set(`tt-site-${o.replace(/[^a-z0-9]/gi, '_')}`, o);
  for (const id of registered) if (id.startsWith('tt-site-') && !wantSites.has(id)) await chrome.scripting.unregisterContentScripts({ ids: [id] });
  for (const [id, o] of wantSites) {
    if (!registered.has(id)) {
      await chrome.scripting.registerContentScripts([{ id, js: ['content/generic.js'], matches: [o], runAt: 'document_idle', persistAcrossSessions: true }]);
    }
  }
  for (const i of OPTIONAL_INTEGRATIONS) {
    const id = `tt-${i.id}`;
    if (want.has(i.id) && !registered.has(id)) {
      await chrome.scripting.registerContentScripts([{
        id, js: ['content/integration.js'], matches: i.origins, runAt: 'document_idle', persistAcrossSessions: true,
      }]);
    } else if (!want.has(i.id) && registered.has(id)) {
      await chrome.scripting.unregisterContentScripts({ ids: [id] });
    }
  }
}

// ---------- scheduling ----------

async function applyIdleSettings() {
  const s = await getSettings();
  if (s.idleEnabled) chrome.idle.setDetectionInterval(Math.max(15, Math.round(s.idleMinutes * 60)));
}

async function ensureAlarm() {
  const a = await chrome.alarms.get(TICK);
  if (!a) chrome.alarms.create(TICK, { periodInMinutes: 1, delayInMinutes: 0.1 });
}

async function setupContextMenu() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: 'start-selection', title: 'Start timer: %s', contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: 'start-page', title: 'Start timer for this page', contexts: ['page', 'link'],
  });
}

async function projectsCached() {
  try {
    const p = await api('/api/v9/me/projects');
    await setLocal({ projectsCache: p });
    return p;
  } catch (e) {
    return (await getLocal('projectsCache', [])) || [];
  }
}

/** Start a timer for any page: cleaned title, project guessed from the host. */
async function startForPage({ title, url }) {
  const s = await getSettings();
  const f = pageEntryFor({ title, url }, await projectsCached(), s.defaultProjectId);
  return quickStart({ description: f.description, project_id: f.project_id });
}

chrome.runtime.onInstalled.addListener(async () => {
  await setupContextMenu();
  await syncIntegrations().catch(() => {});
  await ensureAlarm();
  await applyIdleSettings();
  await refreshRunning();
});
chrome.runtime.onStartup.addListener(async () => {
  await syncIntegrations().catch(() => {});
  await ensureAlarm();
  await applyIdleSettings();
  await refreshRunning();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    applyIdleSettings();
    syncIntegrations().catch(() => {});
    const o = changes.settings.oldValue || {}, n = changes.settings.newValue || {};
    if (o.serverUrl !== n.serverUrl || o.token !== n.token) {
      chrome.storage.local.remove(['wid', 'current', 'runningTimers']).then(refreshRunning);
    }
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== TICK) return;
  const timers = await refreshRunning();
  const s = await getSettings();
  const now = new Date();

  const lastStopDay = await getLocal('lastDayEndStop');
  const due = timers.filter((entry) => shouldStopAtDayEnd({ now, settings: s, entry, lastStopDay }));
  if (due.length) {
    let stopped = 0;
    for (const entry of due) {
      try { await doStop(entry, dayEndStopTime(now, s, entry)); stopped += 1; } catch { /* retry next tick */ }
    }
    if (stopped === due.length) await setLocal({ lastDayEndStop: dayKey(now) });
    await refreshRunning();
    if (stopped) notify('tt-dayend', 'Day-end stop', `${stopped} ${stopped === 1 ? 'timer' : 'timers'} stopped at the end of your day.`);
    return;
  }

  if (shouldRemind({ now, settings: s, hasRunning: timers.length > 0, lastReminderMs: await getLocal('lastReminder') })) {
    await setLocal({ lastReminder: now.getTime() });
    notify('tt-reminder', 'Not tracking time', 'No timer is running. Start one?', [{ title: 'Start timer' }]);
  }
});

// ---------- notifications ----------

function notify(id, title, message, buttons) {
  chrome.notifications.create(id, {
    type: 'basic', iconUrl: ICON, title, message, priority: 1,
    ...(buttons ? { buttons } : {}),
  });
}

chrome.notifications.onButtonClicked.addListener(async (id, idx) => {
  if (id === 'tt-reminder' && idx === 0) {
    try { await quickStart(); }
    catch (error) { notify('tt-err', 'Time Tracker', error.message); }
  } else if (id === 'tt-idle') {
    const p = await getLocal('idlePrompt');
    if (!p) return;
    const cur = (await refreshRunning()).find((entry) => entry.id === p.entryId);
    if (cur) {
      try {
        if (idx === 1 && !cur.project_id) {
          notify('tt-err', 'Time Tracker', 'Timer still running. Assign a project before discarding idle time and continuing.');
          return;
        }
        await doStop(cur, p.idleSince);
        if (idx === 1) {
          await doStart({
            description: cur.description, project_id: cur.project_id || null,
            tag_ids: cur.tag_ids || [], billable: !!cur.billable,
          });
        }
      } catch { /* ignore */ }
    }
    await chrome.storage.local.remove('idlePrompt');
    await refreshRunning();
  }
  chrome.notifications.clear(id);
});

// ---------- idle ----------

chrome.idle.onStateChanged.addListener(async (state) => {
  const s = await getSettings();
  if (!s.idleEnabled) return;
  const [cur] = await refreshRunning();
  const prev = await getLocal('idleState', { idleSince: null });
  const d = decideIdle({ state, nowMs: Date.now(), prev, entry: cur, settings: s });
  await setLocal({ idleState: { idleSince: d.idleSince } });
  if (d.prompt) {
    const since = Date.now() - d.idleSeconds * 1000;
    await setLocal({ idlePrompt: { idleSince: since, entryId: cur.id } });
    const mins = Math.max(1, Math.round(d.idleSeconds / 60));
    notify('tt-idle', 'You were idle', `You were away for ${mins} min while ${cur.description || 'an untitled timer'} was running.`, [
      { title: 'Discard idle time' }, { title: 'Continue' },
    ]);
  }
});

// ---------- actions ----------

async function quickStart(opts = {}) {
  const s = await getSettings();
  const { entry } = await doStart({
    description: opts.description || '',
    project_id: opts.project_id || s.defaultProjectId || null,
    tag_ids: opts.tag_ids || [],
    billable: !!opts.billable,
  });
  await setBadge(await getCachedTimers());
  return entry;
}

async function toggle() {
  const timers = await refreshRunning();
  if (timers.length > 1) {
    notify('tt-choose-timer', 'Multiple timers running', 'Open the extension to choose which timer to stop.');
  } else if (timers.length) {
    await doStop(timers[0]);
    await setBadge(await getCachedTimers());
  } else {
    await quickStart();
  }
  return getCachedTimers();
}

const timerState = (runningTimers) => ({ runningTimers, current: runningTimers[0] || null });

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd === 'start-page-timer') {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab || !originPattern(tab.url)) { notify('tt-err', 'Time Tracker', 'Open a web page first, then use the shortcut.'); return; }
      await startForPage({ title: tab.title, url: tab.url });
    } catch (e) {
      notify('tt-err', 'Time Tracker', e?.message === projectRequiredMessage ? e.message : 'Could not start the timer. Check your settings.');
    }
    return;
  }
  if (cmd === 'toggle-timer') {
    toggle().catch((e) => notify('tt-err', 'Time Tracker',
      e?.status === 400 ? e.message : 'Could not toggle the timer. Check your settings.'));
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'start-page') {
    try {
      if (info.linkUrl && !info.pageUrl) return;
      await startForPage({ title: tab?.title || info.pageUrl, url: tab?.url || info.pageUrl });
    } catch (e) { notify('tt-err', 'Time Tracker', e.message); }
    return;
  }
  if (info.menuItemId !== 'start-selection' || !info.selectionText) return;
  try {
    await quickStart({ description: info.selectionText.replace(/\s+/g, ' ').trim().slice(0, 500) });
  } catch (e) {
    notify('tt-err', 'Time Tracker', e.message);
  }
});

// Messages from popup / content scripts
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'refresh': return timerState(await refreshRunning());
      case 'start':
        await quickStart(msg.entry || {});
        return timerState(await getCachedTimers());
      case 'startEntry': return doStart(msg.entry);
      case 'stopEntry': return doStop(msg.entry);
      case 'editEntry': return doEdit(msg.entry, msg.patch);
      case 'stop': {
        if (msg.entryId == null) return { error: 'Reload this page to choose a timer to stop.' };
        const cur = (await refreshRunning()).find((entry) => entry.id === msg.entryId);
        if (cur) await doStop(cur);
        const timers = await getCachedTimers();
        await setBadge(timers);
        return timerState(timers);
      }
      case 'pagePreview': {
        const st = await getSettings();
        return pageEntryFor({ title: msg.title, url: msg.url }, await projectsCached(), st.defaultProjectId);
      }
      case 'startPage':
        await startForPage({ title: msg.title, url: msg.url });
        return timerState(await getCachedTimers());
      case 'sync': { const r = await replayQueue(); await refreshRunning(); return r; }
      case 'syncIntegrations': await syncIntegrations(); return { ok: true };
      case 'toggle': return timerState(await toggle());
      case 'projects': return { projects: await api('/api/v9/me/projects'), defaultProjectId: (await getSettings()).defaultProjectId };
      case 'getState': return { ...timerState(await getCachedTimers()), settings: await getSettings() };
      default: return { error: 'unknown message' };
    }
  })().then(sendResponse, (e) => sendResponse({ error: e.message || String(e), status: e.status }));
  return true;
});

// Make sure the alarm exists whenever the worker wakes.
ensureAlarm();

self.addEventListener('online', () => { refreshRunning().catch(() => {}); });
