// The timer bar: description with autocomplete, project/tags, start/stop, manual mode.
import { descriptionAutocomplete } from './description-autocomplete.js';
import { h, icon, toastError, toast, debounce } from './ui.js';
import { state, on, taskById } from './state.js';
import { startTimer, stopTimer, updateEntry, createEntry, entriesList, latestStopMs, entryFields } from './data.js';
import { secondsOf, startMs, suggestDescriptions, triggerToken, validateRange } from './entries.js';
import { openProjectPicker, openTagPicker, projectChip, clockInput, clockToMs, msToClockText, msToDay } from './components.js';
import { formatDuration, parseDuration } from './duration.js';
import { fmtDur } from './fmt.js';
import { addDays, dayKey } from './time.js';
import { openEntryEditor } from './editors.js';
import { post } from './api.js';

export function createTimerBar({ getDate = () => dayKey(Date.now(), state.tz), onManualAdded } = {}) {
  const draft = { description: '', project_id: null, task_id: null, tag_ids: [] };
  let manual = false;
  let submitting = false;
  const offs = [];

  const desc = h('input.input.tb-desc', { type: 'text', placeholder: 'What are you working on?', 'aria-label': 'Description', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false', 'aria-autocomplete': 'list' });
  const projSlot = h('div.tb-slot');
  const tagBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Tags', title: 'Tags (#)' }, icon('tag'));
  const startBtn = h('button.btn.btn-primary.tb-go', { type: 'submit', 'aria-label': 'Start timer' }, icon('play', 16), h('span', 'Start'));
  const timerMode = h('button', { type: 'button', onclick: () => setManual(false) }, icon('clock', 14), 'Timer');
  const manualMode = h('button', { type: 'button', title: 'Manual entry (M)', onclick: () => setManual(true) }, icon('plus', 14), 'Manual');
  const modes = h('div.seg.tb-modes', { role: 'group', 'aria-label': 'Entry mode' }, timerMode, manualMode);
  // manual fields
  const field = (label, input) => h('label.tb-field', h('span.small.muted', label), input);
  const mDate = h('input.input.input-sm', { type: 'date', 'aria-label': 'Date' });
  const mStart = clockInput('input.input.input-sm.mono', { placeholder: 'Start', 'aria-label': 'Start time', inputmode: 'numeric', size: 7 });
  const mEnd = clockInput('input.input.input-sm.mono', { placeholder: 'End', 'aria-label': 'Stop time', inputmode: 'numeric', size: 7 });
  const mDur = h('input.input.input-sm.mono', { type: 'text', placeholder: '0:00:00', 'aria-label': 'Duration', size: 8 });
  const lastStopBtn = h('button.btn.btn-sm.btn-ghost', { type: 'button', title: 'Set start to the stop time of your last entry' }, 'Last stop');
  const manualBox = h('div.tb-manual', field('Date', mDate), field('Start', mStart), field('End', mEnd), field('Duration', mDur), lastStopBtn);
  const err = h('div.err-text.tb-err', { role: 'alert' });
  const suggest = h('div.tb-suggest', { role: 'listbox', hidden: true });
  const form = h('form.timerbar', { novalidate: true, onsubmit: (e) => { e.preventDefault(); return submit(); } },
    h('div.tb-main', h('div.tb-descwrap', desc, suggest), h('div.tb-meta', projSlot, tagBtn)),
    manualBox, h('div.tb-actions', startBtn), modes, err);
  const runningRows = h('ul.tb-running-rows');
  const runningPanel = h('section.tb-running', { 'aria-label': 'Running timers', hidden: true },
    h('h2', 'Running timers'), runningRows);
  let composing = false;
  const another = h('div.tb-actions',
    h('button.btn.btn-sm.tb-new', { type: 'button', onclick: () => setManual(false) }, icon('plus', 14), 'New timer'),
    h('button.btn.btn-sm', { type: 'button', onclick: () => setManual(true) }, 'Manual entry'));
  const root = h('div', runningPanel, another, form);
  const rows = new Map();

  function renderComposer() {
    form.hidden = state.running.length > 0 && !composing && !manual;
    another.hidden = !form.hidden;
  }

  const setFields = (f) => { Object.assign(draft, f); render(); };

  function render() {
    renderComposer();
    if (document.activeElement !== desc) desc.value = draft.description;
    projSlot.replaceChildren(projectChip(draft, { clickable: true, onclick: (e) => pickProject(e.currentTarget) }));
    const tagCount = draft.tag_ids.length;
    tagBtn.classList.toggle('on', tagCount > 0); tagBtn.title = tagCount ? `Tags: ${draft.tag_ids.map((i) => (state.tags.find((t) => t.id === i) || {}).name).join(', ')}` : 'Tags (#)';
    form.classList.toggle('manual', manual);
    manualBox.hidden = !manual;
    startBtn.replaceChildren(icon(manual ? 'plus' : 'play', 16), h('span', manual ? 'Add' : 'Start'));
    startBtn.setAttribute('aria-label', manual ? 'Add time entry' : 'Start timer');
    timerMode.setAttribute('aria-pressed', String(!manual));
    manualMode.setAttribute('aria-pressed', String(manual));
  }

  function createRunningRow(entry) {
    const input = h('input.input.tb-running-name', { type: 'text', value: entry.description || '',
      placeholder: 'Add a description', 'aria-label': 'Running timer description' });
    let picked = null;
    const pick = h('button.btn.btn-sm.tb-running-pick', { type: 'button', 'aria-haspopup': 'dialog', onclick: () => {
      row.picker = openProjectPicker(pick, {
        selectedId: (picked || row.entry).project_id,
        onPick: (selection) => { picked = selection; renderRow(); pick.focus(); },
        onClose: () => { row.picker = null; },
      });
    } }, 'Project', icon('chevD', 14));
    const save = h('button.btn.btn-sm', { type: 'submit' }, 'Save');
    const edit = h('button.icon-btn', { type: 'button', title: 'Edit running entry', 'aria-label': 'Edit running entry',
      onclick: (event) => openEntryEditor(event.currentTarget, row.entry) }, icon('edit', 16));
    const clock = h('span.tb-clock', { 'aria-label': 'Elapsed time' });
    const stop = h('button.btn.btn-sm.btn-danger', { type: 'button', onclick: () => persist(true) }, icon('stop', 16), 'Stop');
    const project = h('span.tb-running-project');
    const description = descriptionAutocomplete(input, { entry: () => row.entry, onInput: updateSave });
    const controls = h('form.tb-running-row', { onsubmit: (event) => { event.preventDefault(); return persist(false); } },
      description, pick, save, project, edit, clock, stop);
    const row = { entry, input, clock, renderRow, picker: null, el: h('li', controls) };
    function updateSave() {
      save.disabled = input.disabled || (!picked && input.value.trim() === (row.entry.description || ''));
    }
    function renderRow() {
      if (picked && picked.project_id === (row.entry.project_id ?? null) && picked.task_id === (row.entry.task_id ?? null)) {
        picked = null;
      }
      const current = picked || row.entry;
      const task = taskById(current.task_id);
      project.replaceChildren();
      if (current.project_id) project.append(projectChip(current));
      if (task) project.append(h('span.small.muted', ' / ' + task.name));
      pick.title = project.textContent || 'Choose project';
      stop.setAttribute('aria-label', 'Stop timer: ' + (row.entry.description || 'Untitled timer'));
      updateSave();
    }
    async function persist(stopping) {
      if (input.disabled) return;
      const stopAt = Date.now();
      input.disabled = pick.disabled = edit.disabled = stop.disabled = save.disabled = true;
      try {
        const description = input.value.trim();
        const changes = { ...picked };
        if (description !== (row.entry.description || '')) changes.description = description;
        if (Object.keys(changes).length) {
          await updateEntry(row.entry.id, changes);
          input.value = description;
        }
        if (stopping) await stopTimer(stopAt, row.entry.id);
      } catch (error) { toastError(error); }
      finally {
        input.disabled = pick.disabled = edit.disabled = stop.disabled = false;
        updateSave();
      }
    }
    return row;
  }

  function renderRunning() {
    renderComposer();
    runningPanel.hidden = !state.running.length;
    const ids = new Set(state.running.map((entry) => entry.id));
    for (const [id, row] of rows) {
      if (!ids.has(id)) {
        row.picker?.close();
        row.el.remove();
        rows.delete(id);
      }
    }
    state.running.forEach((entry, index) => {
      const row = rows.get(entry.id) || createRunningRow(entry);
      rows.set(entry.id, row);
      if (row.input.value === (row.entry.description || '')) row.input.value = entry.description || '';
      row.entry = entry;
      row.renderRow();
      if (runningRows.children[index] !== row.el) runningRows.insertBefore(row.el, runningRows.children[index] || null);
    });
    tick();
  }

  function tick() {
    const now = Date.now();
    for (const { entry, clock } of rows.values()) clock.textContent = fmtDur(secondsOf(entry, now));
  }

  function pickProject(anchor, initialQuery = '', after) {
    openProjectPicker(anchor, {
      selectedId: draft.project_id, initialQuery, allowNone: false,
      onPick: (p) => { setFields({ project_id: p.project_id, task_id: p.task_id }); after && after(); },
      onClose: () => {},
    });
  }

  tagBtn.addEventListener('click', () => pickTags(tagBtn));
  function pickTags(anchor, after) {
    openTagPicker(anchor, { selected: draft.tag_ids, onChange: (ids) => { setFields({ tag_ids: ids }); after && after(); } });
  }

  // ------------------------------------------------ description + autocomplete
  let sugItems = [], sugIdx = -1;
  function hideSuggest() { suggest.hidden = true; desc.setAttribute('aria-expanded', 'false'); sugIdx = -1; }
  function showSuggest() {
    const tok = triggerToken(desc.value);
    if (tok) { hideSuggest(); return; }
    sugItems = suggestDescriptions(entriesList(), desc.value, 8);
    if (!desc.value.trim()) { hideSuggest(); return; }
    if (!sugItems.length) { suggest.replaceChildren(); suggest.hidden = false; desc.setAttribute('aria-expanded', 'true'); fetchSuggestions(desc.value); return; }
    suggest.replaceChildren(...sugItems.map((e, i) => h('button.tb-sug', { type: 'button', role: 'option', onmousedown: (ev) => { ev.preventDefault(); applySuggestion(e); } },
      h('span.grow', e.description), e.project_id ? projectChip(e) : null)));
    suggest.hidden = false; desc.setAttribute('aria-expanded', 'true'); sugIdx = -1;
    fetchSuggestions(desc.value);
  }
  let suggestOff = false;
  const fetchSuggestions = debounce(async (text) => {
    if (suggestOff || !text.trim() || !state.online) return;
    try {
      const r = await post('/tt/v1/me/suggest', { text });
      if (desc.value !== text || suggest.hidden) return;
      const have = new Set(sugItems.map((e) => `${(e.description || '').toLowerCase()}|${e.project_id || ''}`));
      const extra = (r.suggestions || []).filter((x) => x.description && !have.has(`${x.description.toLowerCase()}|${x.project_id || ''}`)).slice(0, 4);
      if (!extra.length) return;
      sugItems = sugItems.concat(extra);
      for (const e of extra) suggest.append(h('button.tb-sug', { type: 'button', role: 'option', onmousedown: (ev) => { ev.preventDefault(); applySuggestion(e); } },
        h('span.grow', e.description), e.project_id ? projectChip(e) : null, h('span.chip', 'suggested')));
    } catch (e) { if (e.status === 404 || e.status === 501 || e.status === 503) suggestOff = true; }
  }, 350);
  function applySuggestion(e) {
    hideSuggest();
    const f = { description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids || [] };
    desc.value = e.description;
    setFields(f);
  }
  desc.addEventListener('input', () => {
    const tok = triggerToken(desc.value);
    if (tok) {
      const before = desc.value.slice(0, tok.index).trimEnd();
      if (tok.kind === 'project') {
        pickProject(desc, tok.query, () => { desc.value = before; setFields({ description: before }); desc.focus(); });
      } else {
        pickTags(desc, () => { desc.value = before; draft.description = before; });
      }
    } else showSuggest();
    draft.description = desc.value;
  });
  desc.addEventListener('keydown', (e) => {
    if (suggest.hidden || !suggest.children.length) return;
    const btns = [...suggest.children];
    if (e.key === 'ArrowDown') { e.preventDefault(); sugIdx = (sugIdx + 1) % btns.length; }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sugIdx = sugIdx < 0 ? btns.length - 1 : (sugIdx - 1 + btns.length) % btns.length; }
    else if (e.key === 'Enter' && sugIdx >= 0) { e.preventDefault(); applySuggestion(sugItems[sugIdx]); return; }
    else if (e.key === 'Escape') { hideSuggest(); return; }
    else return;
    btns.forEach((b, i) => b.classList.toggle('active', i === sugIdx));
  });
  desc.addEventListener('blur', () => setTimeout(hideSuggest, 120));
  desc.addEventListener('focus', () => { if (desc.value.trim()) showSuggest(); });

  // ------------------------------------------------ start / stop / add
  async function submit() {
    if (submitting) return;
    submitting = true;
    startBtn.disabled = true;
    err.textContent = '';
    try {
      if (manual) { await addManual(); return; }
      const f = { ...draft, description: desc.value.trim() };
      const started = await startTimer(f);
      composing = false;
      draft.description = ''; draft.project_id = null; draft.task_id = null; draft.tag_ids = [];
      desc.value = '';
      render();
      if (!f.description) rows.get(started.id)?.input.focus();
    } catch (e) { err.textContent = e.message; }
    finally { submitting = false; startBtn.disabled = false; }
  }

  // ------------------------------------------------ manual mode
  function manualTimes() {
    const day = mDate.value;
    const sm = clockToMs(day, mStart.value);
    let em = clockToMs(day, mEnd.value);
    if (sm != null && em != null && em <= sm && mEnd.value) em = clockToMs(addDays(day, 1), mEnd.value);
    return { sm, em, day };
  }
  async function addManual() {
    if (!mDate.value) throw new Error('Choose a date');
    let { sm, em } = manualTimes();
    if (sm == null) throw new Error('Enter a valid start time, for example 9:30');
    if (em == null) {
      if (mEnd.value.trim()) throw new Error('Enter a valid end time, for example 10:30');
      const d = parseDuration(mDur.value);
      if (d == null || d <= 0) throw new Error('Enter an end time or a duration, for example 1h 30m');
      em = sm + d * 1000;
    }
    const msg = validateRange(sm, em);
    if (msg) throw new Error(msg);
    const entry = await createEntry({ ...draft, description: desc.value.trim() }, sm, em);
    toast('Time entry added');
    desc.value = ''; draft.description = '';
    mStart.value = mEnd.value = mDur.value = '';
    onManualAdded?.(msToDay(startMs(entry)));
  }
  mDur.addEventListener('change', () => {
    const d = parseDuration(mDur.value); const { sm } = manualTimes();
    if (d != null) { mDur.value = formatDuration(d); if (sm != null) mEnd.value = msToClockText(sm + d * 1000); }
  });
  const recalcDur = () => { const { sm, em } = manualTimes(); if (sm != null && em != null && em > sm) mDur.value = formatDuration((em - sm) / 1000); };
  mStart.addEventListener('change', () => { const d = parseDuration(mDur.value); const { sm } = manualTimes(); if (d != null && sm != null && !mEnd.value) mEnd.value = msToClockText(sm + d * 1000); else recalcDur(); });
  mEnd.addEventListener('change', recalcDur);
  lastStopBtn.addEventListener('click', () => {
    const day = mDate.value || dayKey(Date.now(), state.tz);
    const dayEnd = clockToMs(addDays(day, 1), '00:00');
    const t = latestStopMs(dayEnd);
    if (t == null) { err.textContent = 'No earlier entry found'; return; }
    mDate.value = msToDay(t); mStart.value = msToClockText(t);
    const d = parseDuration(mDur.value);
    if (d != null) mEnd.value = msToClockText(t + d * 1000);
    err.textContent = '';
  });
  function setManual(on_, date) {
    if (on_ && (!manual || date)) mDate.value = date || getDate();
    manual = on_;
    composing = true;
    err.textContent = '';
    if (manual) {
      const now = Date.now();
      if (!mStart.value) { mEnd.value = msToClockText(now); mStart.value = msToClockText(now - 3600000); mDur.value = formatDuration(3600); }
    }
    render();
    (manual ? mStart : desc).focus();
  }

  offs.push(on('entry-id', ({ previous, id }) => {
    const row = rows.get(previous);
    if (row) { rows.delete(previous); row.entry = { ...row.entry, id }; rows.set(id, row); }
  }), on('current', renderRunning), on('meta', () => { render(); renderRunning(); }));
  const timer = setInterval(tick, 1000);
  render();
  renderRunning();
  return {
    el: root,
    focusDescription() { setManual(false); desc.select(); },
    toggleManual() { setManual(!manual); },
    openManual(key) { setManual(true, key); },
    startFavorite(f) { return startTimer(entryFields(f)); },
    destroy() {
      clearInterval(timer);
      offs.forEach((f) => f());
      for (const row of rows.values()) row.picker?.close();
    },
  };
}
