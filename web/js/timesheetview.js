// Editable timesheet: rows = project + description, columns = days of the week.
import { h, icon, toast, toastError, emptyState } from './ui.js';
import { state, on } from './state.js';
import { entriesInRange, createEntry, updateEntry } from './data.js';
import { startMs } from './entries.js';
import { buildGrid, newEntryStart, cellAction } from './timesheet.js';
import { parseDuration, formatDuration } from './duration.js';
import { startOfDayMs, addDays, weekdayShort, dowOfKey, parseDayKey } from './time.js';
import { fmtDur, todayKey } from './fmt.js';
import { chooseRecordingProject, projectChip, openProjectPicker } from './components.js';
import { deleteWithUndo } from './editors.js';
import { iso } from './data.js';

export function createTimesheetView(container, getRange) {
  const root = h('div.timesheet');
  container.append(root);
  const extra = [];            // rows added by the user that have no entries yet
  const draft = { project_id: null, task_id: null, description: '' };

  function render() {
    const { days } = getRange();
    const lo = startOfDayMs(days[0], state.tz), hi = startOfDayMs(addDays(days[6], 1), state.tz);
    const entries = entriesInRange(lo, hi).filter((e) => startMs(e) >= lo && startMs(e) < hi);
    const g = buildGrid(entries, days, state.tz, extra);
    const t = todayKey();
    const head = h('tr', h('th', { scope: 'col' }, 'Project and description'),
      days.map((d) => h('th.num', { scope: 'col', class: d === t ? 'today' : '' }, weekdayShort(dowOfKey(d)), ' ', String(parseDayKey(d).d))), h('th.num', { scope: 'col' }, 'Total'));
    const body = g.rows.map((r) => h('tr',
      h('th', { scope: 'row' }, h('div.ts-row-head', projectChip({ project_id: r.project_id }), r.description && h('span', r.description))),
      r.cells.map((c, i) => cell(r, c, days[i], entries)),
      h('td.num.mono.ts-total', r.total ? fmtDur(r.total) : '')));
    root.replaceChildren(
      h('div.card', { style: { padding: '8px' } },
        h('p.hint', { style: { margin: '4px 8px 8px' } }, 'Type a duration (1h 30m, 1:30, 1.5) in a cell. An empty cell creates an entry starting at 09:00, or after the last entry of that day. A cell with one entry changes that entry\'s length; 0 deletes it. Cells with several entries are edited in the list.'),
        h('div.table-wrap', h('table.table.ts-table', h('caption.sr-only', 'Weekly timesheet'), h('thead', head),
          h('tbody', body.length ? body : h('tr', h('td', { colspan: 9 }, emptyState('No rows yet', 'Add a project row below, then type durations.'))),),
          h('tfoot', h('tr', h('th', { scope: 'row' }, 'Total'), g.dayTotals.map((v) => h('td.num.mono', v ? fmtDur(v) : '')), h('td.num.mono', fmtDur(g.grand)))))),
        addRow()));
  }

  function cell(row, c, day, entries) {
    const locked = c.entries.length > 1 || c.entries.some((e) => e.duration < 0);
    const input = h('input.input.input-sm.num.mono.ts-cell', { type: 'text', value: c.seconds ? formatDuration(c.seconds) : '', placeholder: '-', 'aria-label': `${row.description || 'Row'} on ${day}`,
      readonly: locked, title: locked ? (c.entries.length > 1 ? 'Several entries: edit them in the list view' : 'Timer running') : '' });
    input.addEventListener('change', async () => {
      const raw = input.value.trim();
      const secs = raw === '' ? 0 : parseDuration(raw);
      const act = cellAction(c.entries, secs);
      try {
        if (act.op === 'invalid') { toast('Enter a duration like 1h 30m, 1:30 or 1.5', { kind: 'error' }); render(); return; }
        if (act.op === 'create') {
          const dayEntries = entries.filter((e) => startMs(e) >= startOfDayMs(day, state.tz) && startMs(e) < startOfDayMs(addDays(day, 1), state.tz));
          const s = newEntryStart(day, dayEntries, state.tz);
          const project_id = row.project_id || await chooseRecordingProject('Add time entry');
          if (!project_id) { render(); return; }
          await createEntry({ description: row.description, project_id, task_id: row.task_id }, s, s + act.seconds * 1000);
        } else if (act.op === 'update') {
          const e = c.entries[0];
          await updateEntry(e.id, { start: e.start, stop: iso(startMs(e) + act.seconds * 1000) });
        } else if (act.op === 'delete') await deleteWithUndo(c.entries[0]);
      } catch (e) { toastError(e); }
      render();
    });
    return h('td.num', input);
  }

  function addRow() {
    const desc = h('input.input.input-sm', { type: 'text', placeholder: 'Description (optional)', 'aria-label': 'New row description', value: draft.description });
    const pbtn = h('span');
    const drawP = () => pbtn.replaceChildren(projectChip({ project_id: draft.project_id }, { clickable: true, onclick: (ev) => openProjectPicker(ev.currentTarget, { selectedId: draft.project_id, allowNone: false, onPick: (p) => { draft.project_id = p.project_id; draft.task_id = p.task_id; drawP(); } }) }));
    drawP();
    return h('div.row', { style: { padding: '8px' } }, pbtn, h('div.grow', desc),
      h('button.btn.btn-sm', { type: 'button', onclick: () => {
        if (!draft.project_id) { toast('Choose a project', { kind: 'error' }); return; }
        extra.push({ project_id: draft.project_id, task_id: draft.task_id, description: desc.value.trim() });
        draft.description = ''; render();
      } }, icon('plus', 14), 'Add row'));
  }

  const offs = [on('entries', () => { if (!root.contains(document.activeElement) || document.activeElement.tagName !== 'INPUT') render(); }), on('meta', render)];
  return { render, refresh: render, destroy() { offs.forEach((f) => f()); root.remove(); } };
}
