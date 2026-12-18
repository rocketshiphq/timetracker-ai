// Entry editors: time editor popover and the full entry editor used by the calendar.
import { descriptionAutocomplete } from './description-autocomplete.js';
import { h, popover, toast, toastError, icon, confirmDialog, dot } from './ui.js';
import { state, projectById } from './state.js';
import { updateEntry, deleteEntry, restoreEntry, duplicateEntry, splitEntry, iso } from './data.js';
import { isRunning, startMs, validateRange } from './entries.js';
import { chooseRecordingProject, openProjectPicker, openTagPicker, projectChip, clockInput, clockToMs, msToClockText, msToDay } from './components.js';
import { formatDuration, parseDuration } from './duration.js';
import { fmtDur } from './fmt.js';
import { addDays } from './time.js';
import { addFavorite } from './favorites.js';
import { loadMembers } from './state.js';
import { post } from './api.js';
import { continueEntry } from './commands.js';

/** Popover to edit date / start / stop / duration of one entry. */
export function openTimeEditor(anchor, entry, onSaved) {
  const running = isRunning(entry);
  const s = startMs(entry);
  const e = running ? null : Date.parse(entry.stop);
  const originalDay = msToDay(s);
  const originalStart = msToClockText(s);
  const originalStop = running ? '' : msToClockText(e);
  const date = h('input.input', { type: 'date', value: originalDay, 'aria-label': 'Date', required: true });
  const start = clockInput('input.input', { value: originalStart, 'aria-label': 'Start time', inputmode: 'numeric' });
  const stop = clockInput('input.input', { value: originalStop, 'aria-label': 'Stop time', disabled: running, inputmode: 'numeric' });
  const dur = h('input.input', { type: 'text', value: running ? '' : formatDuration((e - s) / 1000), 'aria-label': 'Duration', disabled: running });
  const err = h('div.err-text', { role: 'alert' });
  let durationEdited = false;
  const readStart = () => date.value === originalDay && start.value === originalStart ? s : clockToMs(date.value, start.value);
  const readStop = (sm) => {
    if (running) return null;
    const day = date.value;
    if (day === originalDay && sm === s && stop.value === originalStop) return e;
    const em = clockToMs(day, stop.value);
    // An earlier wall clock means the following day. Compare at the input's minute precision.
    return em != null && sm != null && em < Math.floor(sm / 60000) * 60000 ? clockToMs(addDays(day, 1), stop.value) : em;
  };
  const durationEnd = (sm) => {
    const seconds = parseDuration(dur.value);
    return seconds > 0 && sm != null ? new Date(sm + seconds * 1000).getTime() : NaN;
  };
  const syncPreview = () => {
    if (running || !date.value) return;
    const sm = readStart();
    if (durationEdited) {
      const em = durationEnd(sm);
      if (Number.isFinite(em)) { stop.value = msToClockText(em); dur.value = formatDuration((em - sm) / 1000); }
    } else {
      const em = readStop(sm);
      if (sm != null && em > sm) dur.value = formatDuration((em - sm) / 1000);
    }
  };
  dur.addEventListener('input', () => { durationEdited = true; });
  stop.addEventListener('input', () => { durationEdited = false; });
  for (const field of [date, start, stop, dur]) field.addEventListener('change', syncPreview);
  const save = async () => {
    const sm = readStart();
    const em = durationEdited ? durationEnd(sm) : readStop(sm);
    let msg = validateRange(sm, em);
    if (Number.isFinite(sm) && !running && !Number.isFinite(em)) {
      msg = durationEdited ? 'Enter a duration like 3h or 3:00' : 'Enter a valid stop time';
    }
    if (msg) { err.textContent = msg; return; }
    try {
      const changes = { start: iso(sm) };
      if (!running) changes.stop = iso(em);
      await updateEntry(entry.id, changes);
      pop.close(); onSaved && onSaved();
    } catch (x) { err.textContent = x.message; }
  };
  const form = h('form.time-editor', { onsubmit: (ev) => { ev.preventDefault(); save(); } },
    h('label.field', h('span.label', 'Date'), date),
    h('div.form-grid', h('label.field', h('span.label', 'Start'), start), h('label.field', h('span.label', 'Stop'), stop)),
    h('label.field', h('span.label', 'Duration'), dur), err,
    h('div.row', { style: { marginTop: '12px', justifyContent: 'flex-end' } }, h('button.btn.btn-primary', { type: 'submit' }, 'Save')));
  const pop = popover(anchor, form, { width: 260 });
  start.focus(); start.select();
  return pop;
}

/** Undo toast for deletions: re-creates the entry. */
export async function duplicateWithProject(entry) {
  const projectId = entry.project_id || await chooseRecordingProject('Duplicate entry', entry.workspace_id);
  if (!projectId) return null;
  return duplicateEntry(entry.id, undefined, projectId);
}

export async function restoreWithProject(entry) {
  const projectId = entry.project_id || await chooseRecordingProject('Restore entry');
  if (projectId) return restoreEntry(entry, projectId);
  return null;
}

export function deleteWithUndo(entry) {
  return deleteEntry(entry.id).then(() => {
    toast('Time entry deleted', { actionLabel: 'Undo', timeout: 8000, onAction: async () => {
      try { if (await restoreWithProject(entry)) toast('Entry restored'); } catch (e) { toastError(e); }
    } });
  }).catch(toastError);
}

/** Full editor popover for one entry (calendar click). */
export function openEntryEditor(anchor, entry, { onChange } = {}) {
  const wrap = h('div.entry-editor');
  let pop;
  const render = () => {
    const e = state_entry();
    const desc = h('input.input', { type: 'text', value: e.description, placeholder: 'Description', 'aria-label': 'Description' });
    const saveDescription = () => save({ description: desc.value.trim() });
    desc.addEventListener('change', saveDescription);
    const description = descriptionAutocomplete(desc, { entry: () => e, onPick: saveDescription });
    const projBtn = h('div.row', projectChip(e, { clickable: true, onclick: (ev) => openProjectPicker(ev.currentTarget, { selectedId: e.project_id, allowNone: false, onPick: (p) => save({ project_id: p.project_id, task_id: p.task_id }) }) }));
    const tagNames = (e.tag_ids || []).map((id) => (state.tags.find((t) => t.id === id) || {}).name).filter(Boolean);
    const tagBtn = h('button.btn.btn-sm', { type: 'button', onclick: (ev) => openTagPicker(ev.currentTarget, { selected: e.tag_ids || [], onChange: (ids) => save({ tag_ids: ids }) }) }, icon('tag', 14), tagNames.length ? tagNames.join(', ') : 'Tags');
    const times = h('button.btn.btn-sm', { type: 'button', onclick: (ev) => openTimeEditor(ev.currentTarget, state_entry(), () => { render(); onChange && onChange(); }) },
      icon('clock', 14), `${msToClockText(startMs(e))} - ${isRunning(e) ? 'now' : msToClockText(Date.parse(e.stop))}`);
    wrap.replaceChildren(
      h('label.field', h('span.label', 'Description'), description),
      h('div.row', { style: { marginTop: '8px' } }, projBtn, tagBtn),
      h('div.row', { style: { marginTop: '8px' } }, times, h('span.mono', isRunning(e) ? 'running' : fmtDur(e.duration))),
      h('div.row.entry-editor-actions',
        !isRunning(e) && h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => { pop.close(); continueEntry(e); } }, icon('play', 14), 'Continue'),
        !state.session?.guest && h('button.btn.btn-sm', { type: 'button', onclick: async () => { try { if (!await duplicateWithProject(e)) return; toast('Duplicated'); pop.close(); onChange && onChange(); } catch (x) { toastError(x); } } }, icon('copy', 14), 'Duplicate'),
        !state.session?.guest && h('button.btn.btn-sm', { type: 'button', onclick: () => splitDialogFor(e, onChange, pop) }, icon('split', 14), 'Split'),
        h('button.btn.btn-sm', { type: 'button', onclick: () => { addFavorite(e); } }, icon('star', 14), 'Favourite'),
        !state.session?.guest && !isRunning(e) && h('button.btn.btn-sm', { type: 'button', onclick: () => { pop.close(); shareDialog(e); } }, icon('plus', 14), 'Share'),
        h('span.spacer'),
        h('button.btn.btn-sm.btn-danger', { type: 'button', onclick: async () => { pop.close(); await deleteWithUndo(e); onChange && onChange(); } }, icon('trash', 14), 'Delete')));
  };
  const state_entry = () => entry._cache ? entry._cache() : entry;
  const save = async (changes) => {
    try {
      const updated = await updateEntry(entry.id, changes);
      Object.assign(entry, updated);
      render(); onChange && onChange();
    } catch (x) { toastError(x); }
  };
  render();
  pop = popover(anchor, wrap, { width: 320 });
  wrap.querySelector('input')?.focus({ preventScroll: true });
  return pop;
}

export async function splitDialogFor(e, onChange, pop, selectedMs) {
  const start = startMs(e), stop = isRunning(e) ? Date.now() : Date.parse(e.stop);
  const first = (Math.floor(start / 60000) + 1) * 60000;
  const last = (Math.ceil(stop / 60000) - 1) * 60000;
  if (first > last) { toastError(new Error('There is no whole-minute split point inside this entry')); return; }
  const selected = Math.max(first, Math.min(last, Math.round((selectedMs ?? (start + stop) / 2) / 60000) * 60000));
  const { openDialog } = await import('./ui.js');
  const clock = msToClockText(selected);
  const input = clockInput('input.input', { value: clock, 'aria-label': 'Split at' });
  const day = msToDay(selected);
  const date = h('input.input', { type: 'date', value: day, min: msToDay(first), max: msToDay(last), 'aria-label': 'Split date' });
  const err = h('div.err-text', { role: 'alert' });
  let at;
  const validate = () => {
    at = date.value === day && input.value === clock ? selected : date.value ? clockToMs(date.value, input.value) : null;
    if (at > start && at < stop) return true;
    err.textContent = 'Choose a time inside the entry.';
    input.focus();
    return false;
  };
  const v = await openDialog({ title: 'Split time entry', body: h('div',
    msToDay(first) !== msToDay(last) && h('label.field', h('span.label', 'Split date'), date),
    h('label.field', h('span.label', `Split at (${msToClockText(start)} - ${isRunning(e) ? 'now' : msToClockText(stop)})`), input), isRunning(e) && h('p.small.muted', 'The second part will keep running.'), err),
    actions: [{ label: 'Cancel', value: false }, { label: 'Split', value: true, primary: true, validate }] });
  if (!v) return;
  let projectId = e.project_id;
  if (isRunning(e) && !projectId) {
    projectId = await chooseRecordingProject('Continue timer', e.workspace_id);
    if (!projectId) return;
  }
  try { await splitEntry(e.id, at, projectId); toast('Entry split'); pop && pop.close(); onChange && onChange(); } catch (x) { toastError(x); }
}
void projectById; void dot; void confirmDialog;

/** Share an entry with teammates: they get an invitation to accept or decline. */
export async function shareDialog(e) {
  const { openDialog } = await import('./ui.js');
  const members = (state.members && state.members.length ? state.members : await loadMembers()).filter((m) => m.id !== state.user.id && m.is_active !== false);
  if (!members.length) { toast('There is nobody else in this workspace to share with'); return; }
  const list = h('div.check-list', members.map((m) => h('label.check', h('input', { type: 'checkbox', value: m.id }), `${m.fullname || m.email}`)));
  const v = await openDialog({ title: 'Share time entry', body: h('div', h('p.muted', 'Teammates see an invitation and can accept it into their own timesheet.'), list),
    actions: [{ label: 'Cancel', value: false }, { label: 'Share', value: true, primary: true }] });
  if (!v) return;
  const ids = [...list.querySelectorAll('input:checked')].map((i) => Number(i.value));
  if (!ids.length) return;
  try { await post(`/tt/v1/workspaces/${e.workspace_id || state.wid}/time_entries/${e.id}/share`, { user_ids: ids }); toast(`Shared with ${ids.length} ${ids.length === 1 ? 'person' : 'people'}`); } catch (x) { toastError(x); }
}
