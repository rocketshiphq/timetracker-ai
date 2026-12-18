'use strict';
/* global tt */
const $ = (id) => document.getElementById(id);
const C = tt.core;
let S = null;               // latest state snapshot from the main process
let view = 'main';          // main | settings
let viewDay = 0;            // 0 = today, -1 = yesterday ...
let draft = { description: '', project_id: null, tag_ids: [] };
let formMode = null;        // null | {mode:'new'} | {mode:'edit', id}
let nextSuggestionList = 0;
let startingGeneration = null;
let parallelDraft = false;
let calendarOpen = false, splitMode = false, zoomIndex = 2;
const hourSizes = [60, 120, 240, 480, 960, 1440];

const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
};

const run = async (fn) => {
  const generation = S?.accountGeneration;
  try { return await fn(); }
  catch (e) { if (generation === S?.accountGeneration) toast(e.message || String(e)); }
};
let toastTimer;
function toast(msg) {
  const b = $('banners');
  let t = document.getElementById('toast');
  if (!t) { t = el('div', { id: 'toast', class: 'banner bad', role: 'alert' }); b.prepend(t); }
  t.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 6000);
}

// ---------- helpers
const running = () => (S ? S.entries.find((e) => !e.stop) : null);
const recordingProjects = (wid) => S.projects.filter((p) => p.active !== false && (p.workspace_id == null || p.workspace_id === wid));
const project = (id) => (S ? S.projects.find((p) => p.id === id) : null);
const tagName = (id) => { const t = S.tags.find((x) => x.id === id); return t ? t.name : null; };
const clientName = (p) => { const c = p && S.clients.find((x) => x.id === p.client_id); return c ? c.name : ''; };
const use12h = () => (S && S.prefs && S.prefs.time_format === 'h:mm A');
const clock = (iso) => new Date(iso).toLocaleTimeString([], {
  hour: '2-digit', minute: '2-digit', timeZone: S.zone,
  ...(use12h() ? { hour12: true } : { hourCycle: 'h23' }),
});
const pad = (n) => String(n).padStart(2, '0');
const timePattern = '(?:[01]?[0-9]|2[0-3])(?::[0-5][0-9])?';
const timeHint = 'Enter a 24-hour time such as 16 or 16:30 (HH:mm).';
const validTime = new RegExp(`^${timePattern}$`);
function entryTimeInput(value) {
  const attrs = { class: 'entry-time', value, required: true };
  return use12h() ? el('input', { ...attrs, type: 'time' }) : el('input', {
    ...attrs, type: 'text', placeholder: 'HH:mm', pattern: timePattern,
    title: timeHint, maxlength: 5,
    onchange: (ev) => {
      const field = ev.target;
      if (!validTime.test(field.value)) return;
      const [hour, minute = '00'] = field.value.split(':');
      field.value = `${pad(hour)}:${minute}`;
    },
  });
}
function localParts(ms) { const p = C.parts(ms, S.zone); return { date: `${p.y}-${pad(p.m)}-${pad(p.d)}`, time: `${pad(p.h)}:${pad(p.mi)}` }; }
function toMs(date, time) {
  if (!date) throw new Error('Enter a date.');
  if (!validTime.test(time)) throw new Error(use12h() ? 'Enter a valid time.' : timeHint);
  const [y, m, d] = date.split('-').map(Number); const [h, mi = 0] = time.split(':').map(Number);
  return C.zonedToMs({ y, m, d, h, mi }, S.zone);
}
function dayLabel() {
  if (viewDay === 0) return 'Today';
  if (viewDay === -1) return 'Yesterday';
  return new Date(Date.now() + viewDay * 86400000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: S.zone });
}

// ---------- header / banners
function renderHeader() {
  const { accountGeneration, blockedOperationId } = S;
  const pill = $('syncPill');
  let cls = 'ok', text = 'Synced';
  if (!S.connected) { cls = ''; text = 'Not connected'; }
  else if (S.authError) { cls = 'bad'; text = 'Reconnect needed'; }
  else if (S.syncError) { cls = 'bad'; text = 'Sync failed'; }
  else if (S.syncing) { cls = 'warn'; text = 'Syncing…'; }
  else if (!S.online) { cls = 'warn'; text = `Offline${S.queueCount ? ` · ${S.queueCount} queued` : ''}`; }
  else if (S.queueCount) { cls = 'warn'; text = `${S.queueCount} pending`; }
  pill.className = `pill ${cls}`; pill.textContent = text;
  pill.title = S.connected ? `Live updates: ${S.live === 'sse' ? 'streaming' : S.live === 'polling' ? 'polling' : 'off'}. Click to sync now.` : '';

  const b = $('banners');
  for (const n of [...b.querySelectorAll('.persist')]) n.remove();
  if (S.connected && S.authError) {
    b.append(el('div', { class: 'banner bad persist' }, el('span', {}, 'The API token was rejected.'), el('button', { class: 'btn small', onclick: () => { navigate('settings'); } }, 'Reconnect')));
  } else if (S.syncError) {
    b.append(el('div', { class: 'banner bad persist' }, el('span', {}, S.syncError),
      el('span', { class: 'row' }, el('button', { class: 'btn small', onclick: () => run(() => tt.retryQueue()) }, 'Retry'),
        blockedOperationId ? el('button', { class: 'btn small', onclick: () => confirm('Discard the change that cannot be sent?') &&
          run(() => tt.discardBlocked(accountGeneration, blockedOperationId)) }, 'Discard') : null)));
  }
  if (S.connected && S.queueNotice) {
    b.append(el('div', { class: 'banner warn persist' }, S.queueNotice));
  }
  if (S.connected && S.legacyQueue) {
    b.append(el('div', { class: 'banner warn persist' },
      'Earlier unsynced changes are saved on this device. Time Tracker could not verify which account owns them.'));
  }
  if (S.update && S.update.status === 'ready' && !S.update.deferred) {
    const timerRunning = !C.canRestartUpdate(S.entries);
    b.append(el('div', { class: 'banner ok persist' },
      el('span', {}, timerRunning ? `Update ${S.update.version} is ready. Stop your active timer before restarting.` : `Update ${S.update.version} is ready.`),
      el('button', { class: 'btn small', disabled: timerRunning, title: timerRunning ? 'Stop active timers before restarting' : '', onclick: () => tt.installUpdate() }, 'Restart now'),
      el('button', { class: 'btn small', onclick: () => tt.deferUpdate() }, 'Later')));
  }
}

// ---------- timer card
function bindTimerControls() {
  const { accountGeneration } = S;
  const cur = running();
  const src = draft;
  if (document.activeElement !== $('desc')) $('desc').value = src.description || '';
  const sel = $('proj');
  const opts = [el('option', { value: '', disabled: true }, 'Choose a project'), ...recordingProjects(S.workspaceId).map((p) => el('option', { value: p.id }, p.name + (clientName(p) ? ` · ${clientName(p)}` : '')))];
  sel.replaceChildren(...opts);
  sel.value = src.project_id != null ? String(src.project_id) : '';
  const tagIds = src.tag_ids || [];
  $('tagSummary').textContent = tagIds.length ? tagIds.map(tagName).filter(Boolean).join(', ') || 'Tags' : 'Tags';
  const tl = $('tagList');
  if (!tl.contains(document.activeElement)) {
    tl.replaceChildren(...(S.tags.length ? S.tags.map((t) => el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: tagIds.includes(t.id), onchange: (ev) => setField('tag_ids', toggled(tagIds, t.id, ev.target.checked)) }), t.name)) : [el('span', { class: 'muted small' }, 'No tags yet')]));
  }
  $('timerCard').classList.toggle('running', !!cur);
  const b = $('startStop');
  if (!cur) parallelDraft = false;
  $('composer').hidden = !!cur && !parallelDraft;
  $('parallel').hidden = !cur;
  $('parallel').textContent = parallelDraft ? 'Cancel new timer' : 'Start another timer';
  b.textContent = cur ? 'Start new timer' : 'Start';
  const active = $('activeTimers');
  const entries = S.entries.filter((entry) => !entry.stop);
  active.hidden = entries.length === 0;
  const liveIds = new Set(entries.map((entry) => String(entry.id)));
  for (const row of [...active.children]) if (!liveIds.has(row.dataset.id)) row.remove();
  for (const entry of entries) {
    let row = active.querySelector(`[data-id="${entry.id}"]`);
    if (!row) {
      const input = el('input', { type: 'text', placeholder: 'Description', 'aria-label': 'Running timer description' });
      const save = el('button', { class: 'btn small', type: 'submit', disabled: true }, 'Save');
      const markEdited = () => { save.disabled = input.value === input.defaultValue; };
      input.addEventListener('input', markEdited);
      const description = descriptionAutocomplete(input, { excludeId: entry.id, onPick: markEdited });
      row = el('form', { class: 'row timer-active-row', 'data-id': entry.id, onsubmit: async (ev) => {
        ev.preventDefault();
        save.disabled = true;
        try { await tt.updateEntry(accountGeneration, entry.id, { description: input.value }); }
        catch (err) { if (accountGeneration === S.accountGeneration) toast(err.message); save.disabled = false; }
      } }, description, save,
        el('span', { class: 'mono', 'data-run-dur': entry.id }, C.hms(C.entrySeconds(entry, Date.now()))),
        el('button', { class: 'btn stop small', type: 'button', onclick: () => run(() => tt.stop(accountGeneration, entry.id)) }, 'Stop'));
      active.append(row);
    }
    const [input, save] = row.elements;
    if (input.value === input.defaultValue || input.value === (entry.description || '')) {
      input.value = input.defaultValue = entry.description || '';
      save.disabled = true;
    }
  }
  tickClock();
}
const toggled = (arr, id, on) => (on ? [...new Set([...arr, id])] : arr.filter((x) => x !== id));

function setField(k, v) {
  draft = { ...draft, [k]: v };
  bindTimerControls();
}

function tickClock() {
  if (!S) return;
  const cur = running();
  $('clock').textContent = C.hms(cur ? C.entrySeconds(cur, Date.now()) : 0);
  if (view === 'main') renderTotals();
}

function renderPomodoro() {
  const p = S.pomodoro, box = $('pomo');
  if (!p || !p.enabled) { box.hidden = true; return; }
  box.hidden = false;
  const left = p.remainingMs != null ? C.hms(Math.ceil(p.remainingMs / 1000)).replace(/^0:/, '') : '';
  const labels = { idle: 'Pomodoro', focus: 'Focus', onBreak: 'Break', awaitingBreak: 'Focus done: start break?', awaitingFocus: 'Break done: start focus?' };
  box.replaceChildren(
    el('span', {}, labels[p.phase] || 'Pomodoro',
      (p.phase === 'focus' || p.phase === 'onBreak') && left ? [' ', el('span', { class: 'mono' }, left)] : null,
      p.completed ? el('span', { class: 'muted small' }, `  · ${p.completed} done`) : null),
    el('span', { class: 'row' },
      p.phase === 'idle' ? el('button', { class: 'btn small', onclick: () => run(() => tt.pomodoro('start', draft.project_id)) }, 'Start Pomodoro')
        : [el('button', { class: 'btn small', onclick: () => run(() => tt.pomodoro('advance')) }, p.phase === 'focus' ? 'Skip to break' : 'Next'), el('button', { class: 'btn small', onclick: () => run(() => tt.pomodoro('stop')) }, 'End')]));
}

// ---------- autocomplete
function descriptionAutocomplete(input, { excludeId, onPick } = {}) {
  const list = el('ul', { id: `description-suggestions-${++nextSuggestionList}`, class: 'ac', role: 'listbox', hidden: true });
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  let items = [], selected = -1, queryVersion = 0;

  function hide() {
    queryVersion++;
    list.hidden = true;
    selected = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function pick(item) {
    input.value = item.description;
    hide();
    onPick?.(item);
  }
  function show(results) {
    items = results;
    list.replaceChildren(...items.map((item, index) => el('li', {
      id: `${list.id}-${index}`, role: 'option', 'aria-selected': 'false',
      onmousedown: (event) => event.preventDefault(), onclick: () => pick(item),
    }, el('span', {}, item.description), el('span', { class: 'muted small' }, project(item.project_id)?.name || ''))));
    list.hidden = items.length === 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
  }
  input.addEventListener('input', async (event) => {
    hide();
    const query = input.value;
    if (!S?.connected || !query.trim() || event.isComposing) return;
    const version = queryVersion;
    const { accountGeneration } = S;
    const local = S.entries.filter((entry) => entry.workspace_id === S.workspaceId && entry.id !== excludeId && !entry.server_deleted_at);
    show(C.suggestDescriptions(local, query, 6));
    if (!S.online || items.length === 6) return;
    try {
      const results = await tt.suggestEntryDescriptions(accountGeneration, query, excludeId);
      if (S.accountGeneration === accountGeneration && version === queryVersion && selected < 0 &&
          document.activeElement === input && input.value === query) show(results);
    } catch { /* Local history is still available. */ }
  });
  input.addEventListener('blur', hide);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      hide();
    } else if (event.key === 'Enter' && !list.hidden && selected >= 0) {
      event.preventDefault();
      pick(items[selected]);
    } else if (!list.hidden && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      selected = event.key === 'ArrowDown' ? (selected + 1) % items.length
        : (selected <= 0 ? items.length - 1 : selected - 1);
      [...list.children].forEach((option, index) => {
        option.classList.toggle('sel', index === selected);
        option.setAttribute('aria-selected', String(index === selected));
      });
      const option = list.children[selected];
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  });
  return el('div', { class: 'ac-wrap' }, input, list);
}

async function startStop() {
  const { accountGeneration } = S;
  if (startingGeneration === accountGeneration) return;
  startingGeneration = accountGeneration;
  try {
    if (running() && !parallelDraft) return;
    await tt.start(accountGeneration, { ...draft, description: $('desc').value });
    if (accountGeneration !== S.accountGeneration) return;
    draft = { description: '', project_id: draft.project_id, tag_ids: draft.tag_ids };
    $('desc').value = '';
    parallelDraft = false; bindTimerControls();
  } catch (e) {
    if (accountGeneration === S.accountGeneration) toast(e.message);
  } finally { if (startingGeneration === accountGeneration) startingGeneration = null; }
}

// ---------- list
function renderTotals() {
  const dayMs = Date.now() + viewDay * 86400000;
  const list = C.entriesForDay(S.entries, dayMs, S.zone);
  $('dayTotal').textContent = C.hms(C.totalSeconds(list, Date.now()));
  $('dayLabel').textContent = dayLabel();
  $('dayNext').disabled = viewDay >= 0;
  $('dayPrev').disabled = viewDay <= -13;
  const runningById = new Map(S.entries.filter((entry) => !entry.stop).map((entry) => [entry.id, entry]));
  for (const n of document.querySelectorAll('[data-run-dur]')) {
    const entry = runningById.get(Number(n.dataset.runDur));
    if (entry) n.textContent = C.hms(C.entrySeconds(entry, Date.now()));
  }
}

function renderList(scrollToEntries = false) {
  const { accountGeneration } = S;
  const dayMs = Date.now() + viewDay * 86400000;
  const list = C.entriesForDay(S.entries, dayMs, S.zone);
  const box = $('list');
  box.hidden = calendarOpen;
  $('calendar').hidden = !calendarOpen;
  if (calendarOpen) { renderCalendar(scrollToEntries); return; }
  if (!list.length) { box.replaceChildren(el('div', { class: 'empty' }, viewDay === 0 ? 'Nothing tracked yet today.' : 'No entries on this day.')); return; }
  box.replaceChildren(...list.map((e) => {
    const p = project(e.project_id);
    const isRun = !e.stop;
    const tags = (e.tag_ids || []).map(tagName).filter(Boolean);
    return el('article', { class: `entry${isRun ? ' running' : ''}`, 'data-id': e.id },
      el('div', { class: e.description ? 'd' : 'd none', title: e.description || '' }, e.description || '(no description)'),
      el('div', { class: 'dur' }, isRun ? el('span', { 'data-run-dur': e.id }, C.compact(C.entrySeconds(e, Date.now()))) : C.compact(C.entrySeconds(e, Date.now()))),
      el('div', { class: 'meta' },
        p ? [el('span', { class: 'dot', style: `background:${p.color || 'var(--accent)'}` }), el('span', {}, p.name)] : null,
        tags.map((t) => el('span', { class: 'tag' }, t)),
        el('span', { class: 'mono' }, `${clock(e.start)} – ${isRun ? 'now' : clock(e.stop)}`),
        e.id < 0 ? el('span', { class: 'tag' }, 'queued') : null),
      el('div', { class: 'acts' },
        !isRun ? el('button', { class: 'btn small', title: 'Continue (start a new timer with these details)', onclick: () => run(() => tt.continueEntry(accountGeneration, e.id)) }, '▶ Continue') : el('button', { class: 'btn stop small', onclick: () => run(() => tt.stop(accountGeneration, e.id)) }, 'Stop'),
        el('button', { class: 'btn small', onclick: () => openSplit(e) }, 'Split'),
        el('button', { class: 'btn small', onclick: () => openForm({ mode: 'edit', id: e.id }) }, 'Edit'),
        el('button', { class: 'btn small', onclick: () => confirm('Delete this entry?') && run(() => tt.deleteEntry(accountGeneration, e.id)) }, 'Delete')));
  }));
}

function renderCalendar(scrollToEntries = false) {
  const day = Date.now() + viewDay * 86400000;
  const [start, end] = C.dayRange(day, S.zone);
  const hour = hourSizes[zoomIndex];
  const timeline = $('timeline');
  timeline.style.height = `${(end - start) * hour / 3600000}px`;
  const nodes = [];
  for (let at = start; at < end; at += 3600000) {
    nodes.push(el('div', { class: 'hour-line mono', style: `top:${(at - start) / 3600000 * hour}px` }, clock(at)));
  }
  const blocks = C.calendarBlocks(S.entries, start, end, Date.now());
  for (const { entry, start: from, end: to, column, columns } of blocks) {
    const top = (from - start) / 3600000 * hour, height = (to - from) / 3600000 * hour;
    const description = entry.description || 'Untitled';
    const range = `${clock(entry.start)} – ${entry.stop ? clock(entry.stop) : 'now'}`;
    const label = `${description} · ${range}`;
    const block = el('button', { type: 'button', class: 'cal-block', title: label, 'aria-label': label,
      'data-id': entry.id, style: `top:${top}px;height:${Math.max(1, height)}px;left:${100 * column / columns}%;width:${100 / columns}%`,
      onclick: (ev) => {
        if (!splitMode) { openForm({ mode: 'edit', id: entry.id }); return; }
        const rect = block.getBoundingClientRect();
        const fraction = ev.detail ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0.5;
        openSplit(entry, from + (to - from) * fraction);
      } }, `${description} · `, el('span', { class: 'mono' }, range));
    nodes.push(block);
  }
  timeline.replaceChildren(...nodes);
  $('zoomOut').disabled = zoomIndex === 0;
  $('zoomIn').disabled = zoomIndex === hourSizes.length - 1;
  if (scrollToEntries) {
    const at = blocks[0]?.start ?? Math.min(end, Math.max(start, Date.now()));
    $('calendarScroll').scrollTop = Math.max(0, (at - start) / 3600000 * hour - 40);
  }
}

// Draw on the same elapsed-time scale as the blocks and hour lines, including DST days.
$('timeline').addEventListener('pointerdown', (down) => {
  if (splitMode || down.button !== 0 || down.target.closest('button')) return;
  const timeline = $('timeline');
  const { accountGeneration } = S;
  const [dayStart, dayEnd] = C.dayRange(Date.now() + viewDay * 86400000, S.zone);
  const hour = hourSizes[zoomIndex];
  const minuteAt = (ev) => Math.min(dayEnd, Math.max(dayStart, dayStart +
    Math.round((ev.clientY - timeline.getBoundingClientRect().top) * 60 / hour) * 60000));
  const anchor = minuteAt(down);
  const ghost = el('div', { class: 'calendar-selection' });
  timeline.append(ghost);
  const move = (ev) => {
    if (ev.pointerId !== down.pointerId) return;
    const endpoint = minuteAt(ev);
    ghost.style.top = `${(Math.min(anchor, endpoint) - dayStart) / 3600000 * hour}px`;
    ghost.style.height = `${Math.max(1, Math.abs(endpoint - anchor) / 3600000 * hour)}px`;
  };
  const finish = (ev) => {
    if (ev.pointerId !== down.pointerId) return;
    timeline.removeEventListener('pointermove', move);
    timeline.removeEventListener('pointerup', finish);
    timeline.removeEventListener('lostpointercapture', finish);
    ghost.remove();
    if (ev.type !== 'pointerup' || S.accountGeneration !== accountGeneration) return;
    const endpoint = minuteAt(ev);
    const start = Math.min(anchor, endpoint, dayEnd - 60000);
    const stop = Math.max(anchor, endpoint, start + 60000);
    openForm({ mode: 'new', start, stop });
  };
  timeline.setPointerCapture(down.pointerId);
  timeline.addEventListener('pointermove', move);
  timeline.addEventListener('pointerup', finish);
  timeline.addEventListener('lostpointercapture', finish);
  move(down);
});

function openSplit(entry, selected) {
  const { accountGeneration } = S;
  const bounds = C.splitBounds(entry, Date.now());
  if (!bounds) { toast('There is no whole minute inside this entry.'); return; }
  const initial = Math.min(bounds.last, Math.max(bounds.first, Math.round((selected ?? (bounds.first + bounds.last) / 2) / 60000) * 60000));
  const local = localParts(initial);
  const date = el('input', { type: 'date', value: local.date, required: true });
  const time = entryTimeInput(local.time);
  const submit = el('button', { type: 'submit', class: 'btn primary' }, 'Split');
  formMode = { mode: 'split', id: entry.id };
  const w = $('formWrap');
  w.hidden = false;
  w.onkeydown = null;
  const form = el('form', { onsubmit: async (ev) => {
    ev.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const at = date.value === local.date && time.value === local.time ? initial : toMs(date.value, time.value);
      await tt.splitEntry(accountGeneration, entry.id, new Date(at).toISOString());
      if (S.accountGeneration !== accountGeneration) return;
      splitMode = false; $('splitTool').setAttribute('aria-pressed', 'false');
      closeForm();
    } catch (err) { if (S.accountGeneration === accountGeneration) toast(err.message); } finally { submit.disabled = false; }
  } }, el('h1', {}, 'Split entry'), el('p', {}, entry.description || 'Untitled'),
    el('div', { class: 'grid2' }, el('label', {}, 'Date', date), el('label', {}, 'Split at', time)),
    el('div', { class: 'row' }, submit, el('button', { class: 'btn', type: 'button', onclick: closeForm }, 'Cancel')));
  w.replaceChildren(form); time.focus(); w.scrollIntoView({ block: 'nearest' });
}

// ---------- manual / edit form
function openForm(f) { formMode = f; renderForm(); $('formWrap').scrollIntoView({ block: 'nearest' }); }
function closeForm() { formMode = null; renderForm(); }

function renderForm() {
  const w = $('formWrap');
  if (!formMode) { w.hidden = true; w.onkeydown = null; w.replaceChildren(); return; }
  const { accountGeneration } = S;
  w.hidden = false;
  const editing = formMode.mode === 'edit';
  const e = editing ? S.entries.find((x) => x.id === formMode.id) : null;
  if (editing && !e) { closeForm(); return; }
  const isRun = editing && !e.stop;
  const now = Date.now();
  const startMs = editing ? Date.parse(e.start) : formMode.start ?? now - 3600000 + viewDay * 86400000;
  const stopMs = editing && e.stop ? Date.parse(e.stop) : formMode.stop ?? startMs + 3600000;
  const sp = localParts(startMs), ep = localParts(stopMs);
  const f = {
    desc: el('input', { type: 'text', value: editing ? e.description : '', placeholder: 'Description' }),
    proj: el('select', {}, el('option', { value: '', disabled: true }, 'Choose a project'), ...recordingProjects(e?.workspace_id ?? S.workspaceId).map((p) => el('option', { value: p.id }, p.name))),
    date: el('input', { type: 'date', value: sp.date }),
    start: entryTimeInput(sp.time),
    end: entryTimeInput(ep.time),
    dur: el('input', { type: 'text', class: 'mono', placeholder: 'e.g. 1h 30m' }),
  };
  f.proj.value = editing && e.project_id != null ? String(e.project_id) : '';
  const tagSel = new Set(editing ? e.tag_ids || [] : []);
  const err = el('div', { class: 'error', role: 'alert', hidden: true });
  const formStart = () => f.date.value === sp.date && f.start.value === sp.time ? startMs : toMs(f.date.value, f.start.value);
  const formEnd = () => f.date.value === sp.date && f.end.value === ep.time ? stopMs : toMs(f.date.value, f.end.value);
  const syncDur = () => {
    if (!f.date.value || !validTime.test(f.start.value) || !validTime.test(f.end.value)) return;
    const s = formStart(), t = formEnd();
    if (t > s) f.dur.value = C.compact(Math.round((t - s) / 1000));
  };
  f.dur.addEventListener('change', () => {
    const secs = C.parseDuration(f.dur.value);
    if (secs == null || !f.date.value || !validTime.test(f.start.value)) return;
    const s = formStart();
    f.end.value = localParts(s + secs * 1000).time;
  });
  [f.start, f.end, f.date].forEach((x) => x.addEventListener('change', syncDur));
  if (!isRun) syncDur();
  const submit = async () => {
    err.hidden = true;
    try {
      const patch = { description: f.desc.value, project_id: f.proj.value ? Number(f.proj.value) : e?.project_id ?? null, tag_ids: [...tagSel] };
      const s = formStart();
      if (editing) {
        if (!isRun && (f.date.value !== sp.date || f.end.value !== ep.time)) {
          let t = formEnd();
          if (t <= s) { const dsec = C.parseDuration(f.dur.value); if (dsec) t = s + dsec * 1000; }
          if (t <= s) throw new Error('The end time must be after the start time.');
          patch.stop = new Date(t).toISOString();
        }
        if (f.date.value !== sp.date || f.start.value !== sp.time) patch.start = new Date(s).toISOString();
        await tt.updateEntry(accountGeneration, e.id, patch);
      } else {
        const t = formEnd();
        if (t <= s) throw new Error('The end time must be after the start time.');
        await tt.createEntry(accountGeneration, { ...patch, start: new Date(s).toISOString(), stop: new Date(t).toISOString() });
        if (S.accountGeneration !== accountGeneration) return;
        viewDay = Math.max(-13, Math.min(0, Math.round((C.dayRange(s, S.zone)[0] - C.dayRange(Date.now(), S.zone)[0]) / 86400000)));
      }
      if (S.accountGeneration === accountGeneration) { closeForm(); render(); }
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  };
  w.replaceChildren(
    el('h1', {}, editing ? 'Edit entry' : 'Manual entry'),
    el('label', {}, 'Description', descriptionAutocomplete(f.desc, { excludeId: e?.id })),
    el('div', { class: 'grid2' }, el('label', {}, 'Project', f.proj), el('label', {}, 'Date', f.date)),
    el('div', { class: 'grid2' }, el('label', {}, 'Start', f.start), isRun ? el('div', { class: 'muted small' }, 'Running: stop it to set an end time.') : el('label', {}, 'End', f.end)),
    isRun ? null : el('label', {}, 'Duration (optional, e.g. 1:30, 90m, 1.5)', f.dur),
    S.tags.length ? el('div', { class: 'row wrap' }, S.tags.map((t) => el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: tagSel.has(t.id), onchange: (ev) => (ev.target.checked ? tagSel.add(t.id) : tagSel.delete(t.id)) }), t.name))) : null,
    err,
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'button', onclick: submit }, editing ? 'Save' : 'Add entry'), el('button', { class: 'btn', type: 'button', onclick: closeForm }, 'Cancel')));
  w.onkeydown = (ev) => {
    if (ev.defaultPrevented || ev.isComposing) return;
    if (ev.key === 'Enter' && ev.target.tagName === 'INPUT' && ev.target.type !== 'checkbox') submit();
    if (ev.key === 'Escape') closeForm();
  };
  f.desc.focus();
}

// ---------- settings
const acceleratorFromEvent = (ev) => {
  const k = ev.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null;
  const mods = [ev.ctrlKey && 'Control', ev.altKey && 'Alt', ev.shiftKey && 'Shift', ev.metaKey && 'Super'].filter(Boolean);
  if (!mods.length) return null;
  let key = k.length === 1 ? k.toUpperCase() : k.replace('Arrow', '');
  if (key === ' ') key = 'Space';
  return [...mods, key].join('+');
};

function renderSettings() {
  const { accountGeneration } = S;
  const v = $('viewSettings');
  const prefs = S.prefs || {};
  const set = S.settings;
  const pref = (k, fallback) => (prefs[k] === undefined || prefs[k] === null ? fallback : prefs[k]);
  const savePref = (k, val) => run(() => tt.setPrefs(accountGeneration, { [k]: val }));
  const check = (label, val, onch) => el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: !!val, onchange: (e) => onch(e.target.checked) }), label);
  const num = (label, val, min, max, onch) => el('label', {}, label, el('input', { type: 'number', min, max, value: val, onchange: (e) => { const n = Number(e.target.value); if (n >= min && n <= max) onch(n); } }));
  const shortcutInput = (name, label) => {
    const inp = el('input', { type: 'text', class: 'mono', readonly: true, value: set.shortcuts[name] || '', placeholder: 'Click, then press keys' });
    inp.addEventListener('keydown', (ev) => {
      ev.preventDefault();
      if (ev.key === 'Backspace' || ev.key === 'Delete') { run(() => tt.setSettings({ shortcuts: { [name]: '' } })); return; }
      const a = acceleratorFromEvent(ev);
      if (a) run(() => tt.setSettings({ shortcuts: { [name]: a } }));
    });
    return el('label', {}, label, inp, S.shortcutErrors[name] ? el('span', { class: 'small', style: 'color:var(--danger)' }, S.shortcutErrors[name]) : null);
  };
  const days = pref('reminder_weekdays', [1, 2, 3, 4, 5]);
  const upd = S.update || {};
  const updText = { idle: '', checking: 'Checking…', none: upd.message || 'You are up to date.', downloading: `Downloading ${upd.version || ''} ${upd.percent || 0}%`, ready: `Version ${upd.version} ready to install.`, error: `Update check failed: ${upd.message || ''}` }[upd.status] || '';

  v.replaceChildren(
    el('button', { class: 'btn small tt-back', onclick: () => { navigate('main'); } }, '‹ Back'),
    el('section', { class: 'card' },
      el('h1', {}, 'Account'),
      S.connected ? [
        el('div', { class: 'kv' }, el('span', { class: 'muted' }, 'Signed in as'), el('b', {}, (S.user && (S.user.fullname || S.user.email)) || 'Unknown')),
        el('div', { class: 'kv' }, el('span', { class: 'muted' }, 'Server'), el('span', { class: 'small' }, S.base)),
        el('div', { class: 'kv' }, el('span', { class: 'muted' }, 'Token storage'), el('span', { class: 'small' }, { encrypted: S.platform === 'win32' ? 'Encrypted (Windows DPAPI)' : 'Encrypted (system keystore)', plain: 'Plain file (dev only)', memory: 'This session only', null: 'Encrypted' }[String(S.tokenStorage)])),
        el('div', { class: 'row', style: 'margin-top:10px' }, el('button', { class: 'btn', onclick: () => tt.openWeb('/app/profile') }, 'Open Profile'), el('button', { class: 'btn danger', onclick: () => confirm('Disconnect and remove the stored token?') && run(async () => { await tt.disconnect(); navigate('main'); }) }, 'Disconnect')),
      ] : el('p', { class: 'muted' }, 'Not connected.')),
    el('section', { class: 'card' }, el('h1', {}, 'General'),
      check('Start Time Tracker when I sign in to Windows', set.startAtLogin, (b) => run(() => tt.setSettings({ startAtLogin: b }))),
      S.connected ? el('label', {}, 'Time format',
        el('select', { id: 'timeFormat', onchange: (e) => savePref('time_format', e.target.value) },
          el('option', { value: 'H:mm', selected: !use12h() }, '24 hour (14:30)'),
          el('option', { value: 'h:mm A', selected: use12h() }, '12 hour (2:30 PM)'))) : null,
      el('h2', {}, 'Global shortcuts'), shortcutInput('toggle', 'Start / stop timer'), shortcutInput('show', 'Show window'),
      el('p', { class: 'small muted' }, 'Click a box and press the keys (with Ctrl, Alt or Shift). Backspace clears it.')),
    el('section', { class: 'card' }, el('h1', {}, 'Idle detection'),
      check('Ask what to do with idle time', pref('idle_detection', true), (b) => savePref('idle_detection', b)),
      num('Idle after (minutes)', pref('idle_minutes', 5), 1, 120, (n) => savePref('idle_minutes', n)),
      el('label', {}, 'Sleep and screen lock', el('select', { onchange: (e) => run(() => tt.setSettings({ sleepBehavior: e.target.value })) },
        ...[['treatAsIdle', 'Count as idle (ask when I return)'], ['ignore', 'Ignore'], ['stopAtSleep', 'Stop the timer when the PC sleeps']].map(([val, t]) => el('option', { value: val, selected: set.sleepBehavior === val }, t))))),
    el('section', { class: 'card' }, el('h1', {}, 'Reminders'),
      check('Remind me to track time when no timer runs', pref('reminder_enabled', false), (b) => savePref('reminder_enabled', b)),
      el('div', { class: 'grid2' },
        num('Every (minutes)', pref('reminder_interval_minutes', 60), 5, 480, (n) => savePref('reminder_interval_minutes', n)),
        el('span')),
      el('div', { class: 'grid2' },
        el('label', {}, 'From', el('input', { type: 'time', value: pref('reminder_from', '09:00'), onchange: (e) => savePref('reminder_from', e.target.value) })),
        el('label', {}, 'To', el('input', { type: 'time', value: pref('reminder_to', '17:00'), onchange: (e) => savePref('reminder_to', e.target.value) }))),
      el('div', { class: 'days' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n, i) => el('label', {}, el('input', { type: 'checkbox', checked: days.includes(i + 1), onchange: (e) => savePref('reminder_weekdays', e.target.checked ? [...new Set([...days, i + 1])].sort() : days.filter((x) => x !== i + 1)) }), n))),
      el('p', { class: 'small muted' }, 'The time-logging deadline reminder (12 PM CET / 2 PM IST) is always on.')),
    el('section', { class: 'card' }, el('h1', {}, 'Pomodoro'),
      check('Show Pomodoro controls', pref('pomodoro_enabled', false), (b) => savePref('pomodoro_enabled', b)),
      el('div', { class: 'grid2' }, num('Focus (minutes)', pref('pomodoro_focus_minutes', 25), 1, 180, (n) => savePref('pomodoro_focus_minutes', n)), num('Break (minutes)', pref('pomodoro_break_minutes', 5), 1, 60, (n) => savePref('pomodoro_break_minutes', n))),
      check('Track breaks as time entries', pref('pomodoro_track_breaks', false), (b) => savePref('pomodoro_track_breaks', b)),
      check('Start the break automatically', set.pomodoroAutoBreak, (b) => run(() => tt.setSettings({ pomodoroAutoBreak: b }))),
      check('Start the next focus automatically', set.pomodoroAutoFocus, (b) => run(() => tt.setSettings({ pomodoroAutoFocus: b })))),
    el('section', { class: 'card' }, el('h1', {}, 'About & updates'),
      el('div', { class: 'kv' }, el('span', { class: 'muted' }, 'Version'), el('b', {}, S.version)),
      el('div', { class: 'kv' }, el('span', { class: 'muted' }, 'Live updates'), el('span', {}, S.live === 'sse' ? 'Streaming' : S.live === 'polling' ? 'Polling every 30 s' : 'Off')),
      check('Check for updates automatically', set.autoUpdate, (b) => run(() => tt.setSettings({ autoUpdate: b }))),
      el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { class: 'btn', onclick: () => run(() => tt.checkUpdates()) }, 'Check for updates'),
        upd.status === 'ready' ? el('button', { class: 'btn primary', disabled: !C.canRestartUpdate(S.entries), title: !C.canRestartUpdate(S.entries) ? 'Stop active timers before restarting' : '', onclick: () => tt.installUpdate() }, 'Restart now') : null,
        upd.status === 'ready' && !upd.deferred ? el('button', { class: 'btn', onclick: () => tt.deferUpdate() }, 'Later') : null),
      el('div', { id: 'updText', class: 'small muted', style: 'margin-top:6px' }, updText)),
    el('div', { class: 'row', style: 'justify-content:center' }, el('button', { class: 'btn small', onclick: () => tt.quit() }, 'Quit Time Tracker')));
}

// ---------- root render
function render() {
  if (!S) return;
  renderHeader();
  const settingsOpen = view === 'settings';
  $('viewLogin').hidden = S.connected || settingsOpen;
  $('workSignIn').hidden = !S.workSignInAvailable;
  const base = $('loginBase');
  if (S.defaultServerUrl && !base.value && !base.dataset.prefilled) { base.value = S.defaultServerUrl; base.dataset.prefilled = '1'; }
  $('workCodeForm').hidden = !S.awaitingWorkCode || S.connected || !S.workSignInAvailable;
  if ($('workCodeForm').hidden) $('workCode').value = '';
  $('viewMain').hidden = !S.connected || settingsOpen;
  $('viewSettings').hidden = !settingsOpen;
  $('workspaceNav').hidden = !S.connected && !settingsOpen;
  $('navTimer').setAttribute('aria-current', settingsOpen ? 'false' : 'page');
  $('btnSettings').setAttribute('aria-current', settingsOpen ? 'page' : 'false');
  if (settingsOpen) {
    const v = $('viewSettings');
    if (!v.contains(document.activeElement) || !v.children.length) renderSettings();
  }
  if (S.connected && !settingsOpen) {
    bindTimerControls();
    renderPomodoro();
    renderTotals();
    renderList();
    if (formMode && formMode.mode === 'edit' && !S.entries.find((e) => e.id === formMode.id)) closeForm();
  }
}

function navigate(next) {
  if (view === next) return;
  view = next;
  render();
  window.scrollTo(0, 0);
  if (next === 'settings') $('btnSettings').focus();
  else if (S?.connected) $('navTimer').focus();
  else $('loginBase').focus();
}

// ---------- wiring
$('startStop').addEventListener('click', startStop);
$('newTagForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const { accountGeneration } = S;
  const field = $('newTagName');
  run(async () => {
    const tag = await tt.createTag(accountGeneration, field.value.trim());
    if (S.accountGeneration !== accountGeneration) return;
    S.tags = [...S.tags.filter((entry) => entry.id !== tag.id), tag];
    field.value = '';
    field.blur();
    setField('tag_ids', toggled(draft.tag_ids, tag.id, true));
  });
});
$('syncPill').addEventListener('click', () => { if (S.connected) run(() => tt.syncNow()); });
$('navTimer').addEventListener('click', () => navigate('main'));
$('btnReports').addEventListener('click', () => run(() => tt.openWeb('/app/reports')));
$('btnSettings').addEventListener('click', () => navigate('settings'));
$('parallel').addEventListener('click', () => {
  parallelDraft = !parallelDraft; bindTimerControls();
  if (parallelDraft) $('desc').focus();
});
$('calendarToggle').addEventListener('click', () => {
  calendarOpen = !calendarOpen;
  $('calendarToggle').setAttribute('aria-pressed', String(calendarOpen));
  renderList(calendarOpen);
});
$('splitTool').addEventListener('click', () => {
  splitMode = !splitMode; $('splitTool').setAttribute('aria-pressed', String(splitMode));
});
function zoom(delta) {
  const offset = $('calendarScroll').scrollTop / hourSizes[zoomIndex];
  zoomIndex = Math.min(hourSizes.length - 1, Math.max(0, zoomIndex + delta));
  renderCalendar(); $('calendarScroll').scrollTop = offset * hourSizes[zoomIndex];
}
$('zoomOut').addEventListener('click', () => zoom(-1));
$('zoomIn').addEventListener('click', () => zoom(1));
$('dayPrev').addEventListener('click', () => { viewDay = Math.max(-13, viewDay - 1); renderTotals(); renderList(true); });
$('dayNext').addEventListener('click', () => { viewDay = Math.min(0, viewDay + 1); renderTotals(); renderList(true); });
$('btnManual').addEventListener('click', () => (formMode ? closeForm() : openForm({ mode: 'new' })));
$('proj').addEventListener('change', (e) => setField('project_id', e.target.value ? Number(e.target.value) : null));
const desc = $('desc');
const descSlot = $('descriptionSlot');
descSlot.append(descriptionAutocomplete(desc, { onPick: (item) => {
  draft = { description: item.description, project_id: item.project_id, tag_ids: item.tag_ids };
  bindTimerControls();
} }));
desc.addEventListener('input', () => { draft.description = desc.value; });
desc.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.defaultPrevented && !event.isComposing) {
    event.preventDefault();
    startStop();
  }
});
document.addEventListener('click', (e) => { const d = $('tagPick'); if (d.open && !d.contains(e.target)) d.open = false; });

$('workSignIn').addEventListener('click', async () => {
  const error = $('loginError');
  error.hidden = true;
  $('workCode').value = '';
  try { await tt.workSignIn(); }
  catch { error.textContent = 'Could not open the browser. Try signing in again.'; error.hidden = false; }
});

$('workCodeForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('loginError');
  error.hidden = true;
  $('submitWorkCode').disabled = true;
  try { await tt.submitWorkCode($('workCode').value); }
  catch (ex) { error.textContent = ex.message; error.hidden = false; }
  finally { $('submitWorkCode').disabled = false; }
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('loginError'); err.hidden = true;
  $('loginBtn').disabled = true; $('loginBtn').textContent = 'Connecting…';
  try {
    if (await tt.connect($('loginBase').value, $('loginToken').value)) {
      $('loginToken').value = '';
      view = 'main';
    }
  }
  catch (ex) { err.textContent = ex.message; err.hidden = false; }
  finally { $('loginBtn').disabled = false; $('loginBtn').textContent = 'Connect'; }
});

function applyState(state) {
  if (S && state.accountGeneration < S.accountGeneration) return;
  if (S && state.accountGeneration !== S.accountGeneration) {
    draft = { description: '', project_id: null, tag_ids: [] };
    parallelDraft = false;
    splitMode = false;
    viewDay = 0;
    document.activeElement?.blur();
    $('desc').value = '';
    $('tagPick').open = false;
    $('newTagName').value = '';
    $('splitTool').setAttribute('aria-pressed', 'false');
    $('activeTimers').replaceChildren();
    $('viewSettings').replaceChildren();
    clearTimeout(toastTimer);
    $('toast')?.remove();
    closeForm();
  }
  S = state;
  render();
}

tt.onState(applyState);
tt.onPomodoro((p) => { if (S) { S.pomodoro = p; renderPomodoro(); } });
tt.onNav((v) => { if (v === 'main' || v === 'settings') navigate(v); });
tt.onTimerDraft((entry) => {
  draft = { ...entry, project_id: null };
  $('desc').value = draft.description || '';
  parallelDraft = !!running();
  render();
  toast('Not recorded. Choose a project and try again.');
  $('proj').focus();
});
setInterval(tickClock, 1000);
setInterval(() => { if (S?.connected && calendarOpen && view === 'main' && running() && !$('timeline').contains(document.activeElement)) renderCalendar(); }, 60000);
tt.state().then(applyState);
