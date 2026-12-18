// List view: entries grouped by day with inline editing, bulk actions and overlap warnings.
import { descriptionAutocomplete } from './description-autocomplete.js';
import { h, icon, iconButton, menu, toast, toastError, popover, confirmDialog, openDialog, emptyState, dot } from './ui.js';
import { state, on } from './state.js';
import { cache, entriesInRange, updateEntry, bulkPatch, bulkDelete, deleteEntry, iso } from './data.js';
import { endMs, groupByDay, isRunning, startMs } from './entries.js';
import { computeOverlaps, overlapIds } from './layout.js';
import { fmtDur, fmtDurShort, fmtClockMs, fmtDayHeading, fmtDateKey } from './fmt.js';
import { addDays, startOfDayMs } from './time.js';
import { parseDuration, formatDuration } from './duration.js';
import { openProjectPicker, openTagPicker, projectChip } from './components.js';
import { openEntryEditor, openTimeEditor, deleteWithUndo, restoreWithProject, duplicateWithProject, splitDialogFor } from './editors.js';
import { continueEntry } from './commands.js';
import { addFavorite } from './favorites.js';
import { get, post } from './api.js';

export function createListView(container, getRange, openManual) {
  const selected = new Set();
  let tsheet = null; // timesheet of this week, if any
  let weekKey;
  const root = h('div.listview');
  container.append(root);

  async function loadTimesheet(startKey) {
    let sheet = null;
    try {
      const sheets = await get(`/tt/v1/workspaces/${state.wid}/timesheets`);
      sheet = (sheets || []).find((s) => s.start_date === startKey && s.user_id === state.user.id) || null;
    } catch {}
    if (getRange().startKey === startKey) tsheet = sheet;
  }

  function visibleEntries(now) {
    const { startKey, endKey } = getRange();
    const lo = startOfDayMs(startKey, state.tz), hi = startOfDayMs(addDays(endKey, 1), state.tz);
    const list = entriesInRange(lo, hi, now);
    return { startKey, endKey, list, days: groupByDay(list, state.tz, now, startKey, endKey) };
  }

  const weekSeconds = (days) => days.reduce((seconds, d) => seconds + d.seconds, 0);
  const readClock = () => Math.floor(Date.now() / 1000) * 1000;
  function render() {
    const now = readClock();
    const { startKey, endKey, list, days } = visibleEntries(now);
    if (weekKey !== startKey) {
      weekKey = startKey;
      selected.clear();
    }
    const pairs = computeOverlaps(list.map((e) => ({ id: e.id, start: startMs(e), end: endMs(e, now) })));
    const ov = overlapIds(pairs);
    root.replaceChildren();
    root.append(weekHeader(startKey, endKey, weekSeconds(days), list.length));
    if (selected.size) root.append(bulkBar());
    if (!days.length) root.append(h('div.card', emptyState('No time entries this week', state.current ? 'Your timer is running on another date.' : 'Start a timer or add an entry in Manual mode.')));
    for (const d of days) {
      const entries = d.slices.map((s) => s.entry);
      root.append(h('section.day', { 'aria-label': fmtDayHeading(d.key), 'data-day': d.key },
        h('header.day-head', h('label.check', h('input', { type: 'checkbox', 'aria-label': `Select all entries on ${d.key}`,
          checked: entries.every((e) => selected.has(e.id)), onchange: (ev) => { entries.forEach((e) => (ev.target.checked ? selected.add(e.id) : selected.delete(e.id))); render(); } })),
          h('strong', fmtDayHeading(d.key)), h('span.muted.small.day-date', fmtDateKey(d.key)), h('span.spacer'), h('span.day-total.mono', fmtDur(d.seconds)),
          openManual && iconButton('plus', `Add time on ${fmtDateKey(d.key)}`, () => openManual(d.key), { class: 'day-add' })),
        h('div.entries', d.slices.map((s) => row(s, ov.has(s.entry.id), now)))));
    }
  }

  function weekHeader(startKey, endKey, total, count) {
    const el = h('div.week-head', h('span.muted', 'Week total'), h('strong.week-total.mono', fmtDur(total)), h('span.muted.small', `${count} ${count === 1 ? 'entry' : 'entries'}`), h('span.spacer'));
    const ws = state.session.workspaces.find((w) => w.id === state.wid);
    if (tsheet) {
      const cls = tsheet.status === 'approved' ? 'badge-ok' : tsheet.status === 'rejected' ? 'badge-danger' : 'badge-warn';
      el.append(h('span.badge', { class: cls, title: tsheet.review_comment || '' }, `Timesheet ${tsheet.status}`));
    }
    if ((!tsheet || tsheet.status === 'rejected') && count) {
      el.append(h('button.btn.btn-sm', { type: 'button', title: 'Submit this week for approval', onclick: () => submitWeek(startKey) }, icon('check', 14), 'Submit week'));
    }
    void ws; void endKey;
    return el;
  }
  async function submitWeek(startKey) {
    const ok = await confirmDialog('Submit this week for approval? Approved weeks are locked and can no longer be edited.', { confirmLabel: 'Submit' });
    if (!ok) return;
    try { tsheet = await post(`/tt/v1/workspaces/${state.wid}/timesheets`, { start_date: startKey }); toast('Week submitted for approval'); render(); } catch (e) { toastError(e); }
  }

  function bulkBar() {
    const ids = [...selected];
    return h('div.bulk-bar', { role: 'toolbar', 'aria-label': 'Bulk actions' }, h('strong', `${ids.length} selected`),
      h('button.btn.btn-sm', { type: 'button', onclick: (ev) => openProjectPicker(ev.currentTarget, { allowNone: false, onPick: (p) => bulkApply(ids, { project_id: p.project_id }) }) }, icon('folder', 14), 'Project'),
      h('button.btn.btn-sm', { type: 'button', onclick: (ev) => openTagPicker(ev.currentTarget, { selected: [], onChange: (t) => bulkApply(ids, { tag_ids: t }, true) }) }, icon('tag', 14), 'Tags'),
      h('button.btn.btn-sm.btn-danger', { type: 'button', onclick: async () => {
        const ok = await confirmDialog(`Delete ${ids.length} time entries?`, { confirmLabel: 'Delete', danger: true });
        if (!ok) return;
        const olds = await bulkDelete(ids); selected.clear(); render();
        toast(`${olds.length} entries deleted`, { actionLabel: 'Undo', timeout: 8000, onAction: async () => { for (const o of olds) await restoreWithProject(o).catch(toastError); } });
      } }, icon('trash', 14), 'Delete'),
      h('span.spacer'), h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { selected.clear(); render(); } }, 'Clear'));
  }
  async function bulkApply(ids, changes) {
    try {
      const res = await bulkPatch(ids, changes);
      if (res && res.failure && res.failure.length) toast(`${res.failure.length} entries could not be changed: ${res.failure[0].message || 'error'}`, { kind: 'error' });
      else toast(`Updated ${ids.length} entries`);
      render();
    } catch (e) { toastError(e); }
  }

  function row(slice, overlaps, now) {
    const e = slice.entry;
    const running = isRunning(e);
    const edit = async (changes) => { try { await updateEntry(e.id, changes); } catch (x) { toastError(x); } };
    const descBtn = h('button.desc', { type: 'button', title: 'Edit description', onclick: () => startDescEdit() }, e.description || h('span.muted', '(no description)'));
    const descWrap = h('div.desc-wrap', descBtn);
    function startDescEdit() {
      const input = h('input.input.input-sm', { type: 'text', value: e.description, 'aria-label': 'Description' });
      let done = false;
      const finish = (save) => { if (done) return; done = true; if (save && input.value.trim() !== e.description) edit({ description: input.value.trim() }); else render(); };
      const description = descriptionAutocomplete(input, { entry: () => e, onPick: () => finish(true) });
      description.addEventListener('keydown', (ev) => {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') finish(true);
        if (ev.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(true));
      descWrap.replaceChildren(description); input.focus(); input.select();
    }
    const tagNames = (e.tag_ids || []).map((id) => (state.tags.find((t) => t.id === id) || {}).name).filter(Boolean);
    const tagBtn = h('button.tags-btn', { type: 'button', title: 'Edit tags', 'aria-label': 'Edit tags', onclick: (ev) => openTagPicker(ev.currentTarget, { selected: e.tag_ids || [], onChange: (ids) => edit({ tag_ids: ids }) }) },
      icon('tag', 14), tagNames.length ? h('span.small', tagNames.join(', ')) : null);
    const range = h('button.range.mono', { type: 'button', title: 'Edit entry times', onclick: (ev) => openTimeEditor(ev.currentTarget, e) },
      `${fmtClockMs(slice.start)} - ${running && slice.end === now ? 'now' : fmtClockMs(slice.end)}`);
    const dur = h('button.dur.mono', { type: 'button', title: running ? 'Running' : 'Edit entry duration', 'data-running': running ? '1' : null, onclick: (ev) => !running && editDuration(ev.currentTarget) }, fmtDur(slice.seconds));
    function editDuration(anchor) {
      const input = h('input.input', { type: 'text', value: formatDuration(e.duration), 'aria-label': 'Duration' });
      const err = h('div.err-text', { role: 'alert' });
      const save = async () => {
        const d = parseDuration(input.value);
        if (d == null || d <= 0) { err.textContent = 'Enter a duration like 1h 30m, 1:30 or 90'; return; }
        try { await updateEntry(e.id, { start: e.start, stop: iso(startMs(e) + d * 1000) }); pop.close(); } catch (x) { err.textContent = x.message; }
      };
      const pop = popover(anchor, h('form.time-editor', { onsubmit: (ev) => { ev.preventDefault(); save(); } },
        h('label.field', h('span.label', 'Duration'), input), err,
        h('div.row', { style: { marginTop: '12px', justifyContent: 'flex-end' } },
          h('button.btn.btn-primary', { type: 'submit' }, 'Save'))), { width: 200 });
      input.focus(); input.select();
    }
    const more = iconButton('more', 'More actions', () => menu(more, [
      { label: 'Edit entry', icon: 'edit', onclick: () => openEntryEditor(more, { ...e }) },
      { label: 'Duplicate', icon: 'copy', onclick: async () => { try { if (!await duplicateWithProject(e)) return; toast('Entry duplicated'); render(); } catch (x) { toastError(x); } } },
      !running && { label: 'Split...', icon: 'split', onclick: () => splitDialogFor(e, render) },
      { label: 'Add to favourites', icon: 'star', onclick: () => addFavorite(e) },
      { separator: true },
      { label: 'Delete', icon: 'trash', danger: true, onclick: () => deleteWithUndo(e) },
    ]), { class: 'more' });
    return h('div.entry', { class: `${running ? 'running ' : ''}${overlaps ? 'overlap' : ''}`, 'data-id': e.id },
      h('input.sel', { type: 'checkbox', 'aria-label': 'Select entry', checked: selected.has(e.id), onchange: (ev) => { ev.target.checked ? selected.add(e.id) : selected.delete(e.id); render(); } }),
      h('div.main', descWrap,
        e._pendingStop && h('span.badge.badge-warn', { title: 'This timer stop will sync when your account reconnects.' }, 'Saved on device'),
        projectChip(e, { clickable: true, onclick: (ev) => openProjectPicker(ev.currentTarget, { selectedId: e.project_id, allowNone: false, onPick: (p) => edit({ project_id: p.project_id, task_id: p.task_id }) }) })),
      tagBtn,
      overlaps ? h('span.warn-icon', { title: 'This entry overlaps with another entry', role: 'img', 'aria-label': 'Overlaps with another entry' }, icon('warn')) : h('span.warn-icon'),
      range, dur,
      running ? h('span.badge.badge-accent.cont', 'Running') : iconButton('play', 'Continue this entry', () => continueEntry(e), { class: 'cont' }),
      more);
  }

  const offs = [on('entries', render), on('meta', render)];
  const timer = setInterval(() => {
    const weekTotal = root.querySelector('.week-total');
    if (!state.current || !weekTotal) return;
    const { days } = visibleEntries(readClock());
    const sections = root.querySelectorAll('section.day');
    if (sections.length !== days.length || days.some((d, i) => d.key !== sections[i].dataset.day)) { render(); return; }
    weekTotal.textContent = fmtDur(weekSeconds(days));
    for (const d of days) {
      const section = root.querySelector(`[data-day="${d.key}"]`);
      section.querySelector('.day-total').textContent = fmtDur(d.seconds);
      for (const s of d.slices) {
        if (!isRunning(s.entry)) continue;
        const duration = section.querySelector(`[data-id="${s.entry.id}"] .dur`);
        if (!duration) { render(); return; }
        duration.textContent = fmtDur(s.seconds);
      }
    }
  }, 1000);
  return {
    async refresh() { const { startKey } = getRange(); await loadTimesheet(startKey); render(); },
    render,
    destroy() { clearInterval(timer); offs.forEach((f) => f()); root.remove(); },
  };
}
void dot; void cache; void deleteEntry; void openDialog; void get;
