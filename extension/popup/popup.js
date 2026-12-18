import {
  formatDuration, entrySeconds, totalSeconds, isRunning, filterPickerProjects, filterSuggestions, normalizeServerUrl, originPattern,
  TEAM_API_URL, TEAM_WEB_URL,
} from '../lib/core.js';
import {
  getSettings, saveSettings, getProjects, getTags, createTag, getTodayEntries, getRecentEntries,
  api,
} from '../lib/api.js';
import { getQueue, getCachedTimers, projectRequiredMessage } from '../lib/sync.js';
import { isNetworkError, queuedEntries } from '../lib/offline.js';
import { findIntegration } from '../lib/integrations.js';

const $ = (id) => document.getElementById(id);
const state = {
  settings: null, timers: [], selectedId: null, composing: false, projects: [], tags: [], today: [], recent: [], queued: [],
  draft: { description: '', project_id: null, tag_ids: [], billable: false },
};
let timer = null;

function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

const projectById = (id) => state.projects.find((p) => p.id === id);
const active = () => state.composing ? null : state.timers.find((entry) => entry.id === state.selectedId) || state.timers[0] || null;
const view = () => active() || state.draft;

function selectTimer(entry) {
  state.composing = !entry;
  state.selectedId = entry?.id ?? null;
  $('description').value = view().description || '';
  closeMenus();
}

async function timerAction(type, entry, patch) {
  const result = await chrome.runtime.sendMessage({ type, entry, patch });
  if (result.error) throw Object.assign(new Error(result.error), { status: result.status });
  return result;
}

async function init() {
  $('options-link').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  $('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  state.settings = await getSettings();
  $('web-link').href = (await webUrl()) || '#';
  if (!state.settings.token) { $('setup').hidden = false; return; }
  $('main').hidden = false;
  state.draft.project_id = state.settings.defaultProjectId || null;

  // Show cached state immediately, then sync.
  state.timers = await getCachedTimers();
  render();
  await sync();
  initSiteToggle();
  tick();
  timer = setInterval(tick, 1000);
}

async function webUrl() {
  const base = normalizeServerUrl(state.settings.serverUrl);
  if (TEAM_API_URL && base === TEAM_API_URL && TEAM_WEB_URL) return TEAM_WEB_URL;
  const { webUrl: cached } = await chrome.storage.local.get('webUrl');
  if (cached) return cached;
  if (state.settings.token) {
    try {
      const session = await api('/tt/v1/session');
      if (session?.web_base_url) {
        await chrome.storage.local.set({ webUrl: session.web_base_url });
        return session.web_base_url;
      }
    } catch { /* fall through */ }
  }
  return base;
}

async function loadQueue() {
  const q = await getQueue();
  state.queued = queuedEntries(q);
  const el = $('offline');
  el.hidden = q.length === 0;
  const rejected = state.queued.find((entry) => entry.validationError);
  if (rejected) {
    const label = rejected.description || '(no description)';
    el.textContent = `Could not sync “${label}”. ${rejected.validationError} The draft is saved. Edit it to retry.`;
  } else if (q.length) {
    el.textContent = state.queued.some((entry) => !entry.project_id)
      ? 'Choose a project to sync each unassigned offline entry.'
      : `Offline changes waiting to sync: ${q.length}. They will be sent when the server is reachable.`;
  }
  return q;
}

async function sync() {
  try {
    showError('');
    await chrome.runtime.sendMessage({ type: 'refresh' });
    state.timers = await getCachedTimers();
    if ((await loadQueue()).length) {
      // Pending offline changes: the cached view is the truth until they have been sent.
      const [projects, tags] = await Promise.all([
        getProjects().catch(async () => (await chrome.storage.local.get('projectsCache')).projectsCache),
        getTags().catch(() => null),
      ]);
      if (projects) state.projects = projects.filter((p) => p.active !== false);
      if (tags) state.tags = tags;
      render();
      return;
    }
    const [projects, tags, today, recent] = await Promise.all([
      getProjects(), getTags(), getTodayEntries(), getRecentEntries(),
    ]);
    state.projects = (projects || []).filter((p) => p.active !== false);
    state.tags = tags || []; state.today = today || []; state.recent = recent || [];
    await chrome.storage.local.set({ projectsCache: projects });
  } catch (e) {
    if (isNetworkError(e)) {
      state.projects = ((await chrome.storage.local.get('projectsCache')).projectsCache || []).filter((p) => p.active !== false);
      $('offline').hidden = false;
      $('offline').textContent = 'You are offline. Starting, stopping and editing still work and will sync later.';
    } else {
      showError(`Could not reach the server: ${e.message}`);
    }
  }
  render();
}

// ---------- render ----------

function render() {
  const running = active();
  const v = view();
  const input = $('description');
  if (document.activeElement !== input) input.value = v.description || '';
  const btn = $('toggle');
  btn.textContent = running ? 'Stop' : 'Start';
  btn.classList.toggle('stop', !!running);
  $('start-another').hidden = !running;
  const p = projectById(v.project_id);
  $('project-label').textContent = p ? p.name : 'No project';
  $('project-dot').style.background = p ? p.color : '';
  const tagIds = v.tag_ids || [];
  $('tags-label').textContent = tagIds.length ? state.tags.filter((t) => tagIds.includes(t.id)).map((t) => t.name).join(', ') || `${tagIds.length} tags` : 'Tags';
  $('billable-btn').setAttribute('aria-pressed', String(!!v.billable));
  renderTimers();
  renderEntries();
  tick();
}

function tick() {
  const running = active();
  $('duration').textContent = formatDuration(running ? entrySeconds(running) : 0);
  for (const el of $('active-timers').querySelectorAll('[data-timer-id]')) {
    const entry = state.timers.find((item) => String(item.id) === el.dataset.timerId);
    if (entry) el.textContent = formatDuration(entrySeconds(entry));
  }
  const completed = [...state.queued, ...state.today].filter((e) => !isRunning(e));
  $('today-total').textContent = formatDuration(totalSeconds([...completed, ...state.timers]));
}

function renderTimers() {
  $('running-section').hidden = state.timers.length === 0;
  const list = $('active-timers');
  list.replaceChildren();
  for (const entry of state.timers) {
    const label = entry.description || '(no description)';
    const row = document.createElement('li');
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'timer-select';
    select.textContent = label;
    select.title = `Edit ${label}`;
    select.setAttribute('aria-pressed', String(active()?.id === entry.id));
    select.addEventListener('click', () => { selectTimer(entry); render(); });
    const duration = document.createElement('span');
    duration.className = 'dur';
    duration.dataset.timerId = entry.id;
    const stopButton = document.createElement('button');
    stopButton.type = 'button';
    stopButton.textContent = 'Stop';
    stopButton.setAttribute('aria-label', `Stop ${label}`);
    stopButton.addEventListener('click', () => stop(entry));
    row.append(select, duration, stopButton);
    list.append(row);
  }
}

function renderEntries() {
  const ul = $('entries');
  ul.textContent = '';
  const entries = [...state.queued.filter((e) => !isRunning(e)), ...state.today.filter((e) => !isRunning(e))];
  $('empty').hidden = entries.length > 0 || state.timers.length > 0;
  for (const e of entries) {
    const li = document.createElement('li');
    const info = document.createElement('div'); info.className = 'info';
    const d = document.createElement('div'); d.className = 'desc'; d.textContent = e.description || '(no description)';
    const pr = document.createElement('div'); pr.className = 'proj';
    const proj = projectById(e.project_id);
    const dot = document.createElement('span'); dot.className = 'dot'; if (proj) dot.style.background = proj.color;
    pr.append(dot, document.createTextNode(proj ? proj.name : 'No project'));
    info.append(d, pr);
    const dur = document.createElement('span'); dur.className = 'dur'; dur.textContent = formatDuration(entrySeconds(e));
    const b = document.createElement('button'); b.type = 'button';
    if (e._local && (!e.project_id || e.validationError)) {
      b.textContent = 'Choose project';
      b.addEventListener('click', (event) => {
        event.stopPropagation();
        openProjectMenu(e);
      });
    } else {
      b.title = 'Continue'; b.setAttribute('aria-label', 'Continue this entry'); b.textContent = '▶';
      b.addEventListener('click', () => start({ description: e.description, project_id: e.project_id, tag_ids: e.tag_ids || [], billable: !!e.billable }));
    }
    li.append(info, dur, b);
    ul.append(li);
  }
}

// ---------- actions ----------

async function start(entry) {
  if (!entry.project_id) {
    state.draft = { ...entry };
    selectTimer(null);
    render();
    showError(projectRequiredMessage);
    openProjectMenu();
    return;
  }
  try {
    showError('');
    const workspace_id = projectById(entry.project_id)?.workspace_id;
    const { entry: e, queued } = await timerAction('startEntry', { ...entry, workspace_id });
    state.timers = await getCachedTimers();
    state.draft = { description: '', project_id: state.settings.defaultProjectId || null, tag_ids: [], billable: false };
    selectTimer(e);
    chrome.runtime.sendMessage({ type: 'refresh' });
    if (!queued) state.today = await getTodayEntries().catch(() => state.today);
    await loadQueue();
  } catch (err) {
    showError(err.message);
  }
  render();
}

async function stop(entry) {
  try {
    showError('');
    const { queued } = await timerAction('stopEntry', entry);
    state.timers = await getCachedTimers();
    chrome.runtime.sendMessage({ type: 'refresh' });
    if (!queued) {
      state.today = await getTodayEntries().catch(() => state.today);
      state.recent = await getRecentEntries().catch(() => state.recent);
    }
    await loadQueue();
  } catch (err) {
    if (err.status === 400) {
      // The workspace requires fields (usually a project) before an entry can be stopped.
      showError(`${err.message.replace(/[.\s]*$/, '')}. Pick a project below, then press Stop again.`);
      selectTimer(entry);
      openProjectMenu();
    } else {
      showError(err.message);
    }
  }
  render();
}

async function patchRunning(patch, running = active()) {
  if (!running) { state.draft.description = $('description').value.trim(); Object.assign(state.draft, patch); render(); return; }
  try {
    await timerAction('editEntry', running, patch);
    state.timers = await getCachedTimers();
    chrome.runtime.sendMessage({ type: 'refresh' });
    await loadQueue();
  } catch (err) { showError(err.message); }
  render();
}

$('toggle').addEventListener('click', () => {
  if (active()) return stop(active());
  const d = state.draft;
  return start({ description: $('description').value.trim(), project_id: d.project_id, tag_ids: d.tag_ids, billable: d.billable });
});

$('start-another').addEventListener('click', () => {
  selectTimer(null);
  render();
  $('description').focus();
});

$('billable-btn').addEventListener('click', () => patchRunning({ billable: !view().billable }));

// description + autocomplete
const desc = $('description');
let descriptionTarget = null;
let sugIdx = -1;
function hideSuggestions() { $('suggestions').hidden = true; sugIdx = -1; }
desc.addEventListener('focus', () => { descriptionTarget = active(); });
desc.addEventListener('input', () => {
  const ul = $('suggestions');
  ul.textContent = '';
  const hits = filterSuggestions(state.recent, desc.value);
  if (!hits.length) return hideSuggestions();
  for (const e of hits) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.textContent = e.description;
    li.addEventListener('mousedown', (ev) => { ev.preventDefault(); choose(e); });
    ul.append(li);
  }
  sugIdx = -1; ul.hidden = false;
});
function choose(e) {
  desc.value = e.description;
  hideSuggestions();
  const patch = { description: e.description };
  if (e.project_id) patch.project_id = e.project_id;
  if (e.tag_ids?.length) patch.tag_ids = e.tag_ids;
  patchRunning(patch, descriptionTarget);
}
desc.addEventListener('keydown', (ev) => {
  const items = [...$('suggestions').children];
  if (ev.key === 'ArrowDown' && items.length) { ev.preventDefault(); sugIdx = (sugIdx + 1) % items.length; }
  else if (ev.key === 'ArrowUp' && items.length) { ev.preventDefault(); sugIdx = (sugIdx - 1 + items.length) % items.length; }
  else if (ev.key === 'Enter') {
    if (sugIdx >= 0 && items[sugIdx]) { items[sugIdx].dispatchEvent(new MouseEvent('mousedown')); return; }
    if (!active()) $('toggle').click(); else desc.blur();
    return;
  } else if (ev.key === 'Escape') { hideSuggestions(); return; }
  else return;
  items.forEach((li, i) => li.classList.toggle('active', i === sugIdx));
});
desc.addEventListener('blur', () => {
  hideSuggestions();
  const v = desc.value.trim();
  if (descriptionTarget) {
    const entry = state.timers.find((timer) => timer.id === descriptionTarget.id);
    if (entry && v !== (entry.description || '')) patchRunning({ description: v }, entry);
  }
  else state.draft.description = v;
  descriptionTarget = null;
});

// project picker
function closeMenus() { $('project-menu').hidden = true; $('tags-menu').hidden = true; }
let projectTarget = null;
function openProjectMenu(entry = active()) {
  const m = $('project-menu');
  closeMenus();
  projectTarget = entry;
  m.hidden = false;
  $('project-search').value = '';
  renderProjects();
  $('project-search').focus();
}
$('project-btn').addEventListener('click', () => {
  if ($('project-menu').hidden) openProjectMenu(); else closeMenus();
});
$('project-search').addEventListener('input', renderProjects);
function renderProjects() {
  const q = $('project-search').value;
  const ul = $('project-list');
  ul.textContent = '';
  const target = state.queued.find((entry) => entry.id === projectTarget?.id) || projectTarget;
  const allowWorkspaceChange = !!target?.validationError;
  const items = filterPickerProjects(state.projects, q, target?.workspace_id, allowWorkspaceChange);
  const movesDraft = (project) => allowWorkspaceChange && String(project.workspace_id) !== String(target.workspace_id);
  const choices = filterPickerProjects(state.projects, '', target?.workspace_id, allowWorkspaceChange);
  if (allowWorkspaceChange && (!choices.length || choices.some(movesDraft))) {
    const note = document.createElement('li');
    note.textContent = choices.length
      ? 'Choose a project in another workspace to move this draft. Its tags will be cleared.'
      : 'No projects are available. The draft is still saved.';
    ul.append(note);
  }
  for (const p of items) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String((projectTarget || state.draft).project_id === p.id));
    const dot = document.createElement('span'); dot.className = 'dot'; if (p.color) dot.style.background = p.color;
    li.append(dot, document.createTextNode(movesDraft(p) ? `${p.name} (Workspace ${p.workspace_id})` : p.name));
    li.addEventListener('click', () => {
      closeMenus();
      showError('');
      const patch = movesDraft(p)
        ? { project_id: p.id, workspace_id: p.workspace_id, tag_ids: [] }
        : { project_id: p.id };
      patchRunning(patch, target);
    });
    ul.append(li);
  }
}

// tags picker
$('tags-btn').addEventListener('click', () => {
  const m = $('tags-menu');
  const open = m.hidden;
  closeMenus();
  m.hidden = !open;
  if (open) renderTags();
});
function renderTags() {
  const ul = $('tags-list');
  ul.textContent = '';
  if (!state.tags.length) { const li = document.createElement('li'); li.textContent = 'No tags yet'; ul.append(li); return; }
  for (const t of state.tags) {
    const li = document.createElement('li');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = (view().tag_ids || []).includes(t.id);
    cb.addEventListener('change', () => {
      const cur = new Set(view().tag_ids || []);
      cb.checked ? cur.add(t.id) : cur.delete(t.id);
      patchRunning({ tag_ids: [...cur] });
    });
    li.append(cb, document.createTextNode(t.name));
    li.addEventListener('click', (e) => { if (e.target !== cb) cb.click(); });
    ul.append(li);
  }
}
$('create-tag-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const field = $('new-tag');
  const name = field.value.trim();
  if (!name) return;
  const entry = active();
  const target = view();
  const button = $('create-tag');
  button.disabled = true;
  try {
    showError('');
    const tag = await createTag(name, entry?.workspace_id);
    if (!state.tags.some((existing) => existing.id === tag.id)) state.tags.push(tag);
    field.value = '';
    if (entry) {
      const running = state.timers.find((timer) => timer.id === entry.id);
      if (running) await patchRunning({ tag_ids: [...new Set([...(running.tag_ids || []), tag.id])] }, running);
    } else {
      target.tag_ids = [...new Set([...(target.tag_ids || []), tag.id])];
      render();
    }
    renderTags();
  } catch (error) {
    showError(error.message);
  } finally {
    button.disabled = false;
  }
});
document.addEventListener('click', (e) => { if (!e.target.closest('.dd')) closeMenus(); });

// Another device may change the timers while the popup is open.
setInterval(() => { if (state.settings?.token) sync(); }, 30000);

init().catch((e) => showError(e.message));

// Reconnect: replay the queue and resync.
window.addEventListener('online', () => { if (state.settings?.token) sync(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.runningTimers) {
    state.timers = changes.runningTimers.newValue || [];
    render();
  }
  if (changes.offlineQueue) loadQueue().then(render);
});

// ---------- generic "Show button on this site" ----------
async function initSiteToggle() {
  let tab;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { return; }
  const pattern = tab && originPattern(tab.url);
  if (!pattern) return;
  const host = new URL(tab.url).hostname;
  $('site').hidden = false;
  if (findIntegration(tab.url)) {
    $('site-toggle').parentElement.hidden = true;
    $('site-note').hidden = false;
    $('site-note').textContent = `${host} has a dedicated timer button. Turn it on in Settings.`;
    return;
  }
  $('site-label').textContent = `Show button on ${host}`;
  const granted = await chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
  $('site-toggle').checked = granted && (state.settings.siteButtons || []).includes(pattern);
  $('site-toggle').addEventListener('change', async () => {
    const cb = $('site-toggle');
    const cur = await getSettings();
    let sites = cur.siteButtons || [];
    if (cb.checked) {
      let ok = false;
      try { ok = await chrome.permissions.request({ origins: [pattern] }); } catch { ok = false; }
      if (!ok) { cb.checked = false; $('site-note').hidden = false; $('site-note').textContent = 'Access to this site was not granted.'; return; }
      sites = [...new Set([...sites, pattern])];
    } else {
      sites = sites.filter((x) => x !== pattern);
      try { await chrome.permissions.remove({ origins: [pattern] }); } catch { /* ignore */ }
    }
    await saveSettings({ siteButtons: sites });
    state.settings = await getSettings();
    await chrome.runtime.sendMessage({ type: 'syncIntegrations' });
    $('site-note').hidden = false;
    $('site-note').textContent = cb.checked ? 'Button enabled. Reload the page to see it.' : 'Button disabled.';
  });
}
