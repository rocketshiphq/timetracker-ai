import { appPath } from '../base.js';
// Editable saved dashboards. Each chart keeps its own dates, filters and grouping.
import { h, toast, toastError, spinner, emptyState, confirmDialog, copyText } from '../ui.js';
import { state, loadMembers } from '../state.js';
import { get, post, put, del, download } from '../api.js';
import { navigate } from '../router.js';
import { fmtDur, fmtDurShort, fmtDateKey, todayKey } from '../fmt.js';
import { summaryRows } from '../reports/model.js';
import { summaryLookup, chartVar } from '../reports/lookup.js';
import { barChart, donutChart, responsive, s } from '../reports/svg.js';
import { niceScale, collapseTail } from '../reports/charts.js';

const root = () => `/tt/v1/workspaces/${state.wid}/custom_reports`;
const TYPES = [['total', 'Total'], ['bar', 'Bar'], ['donut', 'Donut'], ['line', 'Line'], ['table', 'Grouped table'], ['pivot', 'Pivot table'], ['entries', 'Time entries']];
const PERIODS = [['this_week', 'This week'], ['last_week', 'Last week'], ['this_month', 'This month'], ['last_month', 'Last month'], ['this_year', 'This year'], ['custom', 'Custom dates']];
const GROUPS = [['projects', 'Projects'], ['users', 'Members'], ['clients', 'Clients'], ['tasks', 'Tasks'], ['tags', 'Tags'], ['weekday', 'Weekday']];
const SUBS = [...GROUPS.filter(([id]) => id !== 'weekday'), ['time_entries', 'Descriptions']];
const chart = (type = 'bar') => ({ id: `chart-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: 'Time by project', type,
  description: '', period: 'this_week', start_date: null, end_date: null, grouping: 'projects', sub_grouping: 'users', order_dir: 'asc', filters: {} });
const newReport = () => ({ name: 'Custom report', description: '', team_visible: false, charts: [chart()] });
const pick = (options, value, label) => h('select.input.input-sm', { 'aria-label': label }, options.map(([id, title]) => h('option', { value: id, selected: id === value }, title)));
const field = (label, input) => h('label.field', h('span.label', label), input);

/** A pivot is a matrix with independent row and column totals. */
export function pivotMatrix(groups) {
  const columns = [];
  const seen = new Set();
  for (const group of groups) for (const sub of group.subs) {
    const key = `${sub.id ?? ''}:${sub.label}`;
    if (!seen.has(key)) { seen.add(key); columns.push({ key, label: sub.label }); }
  }
  return { columns, rows: groups.map((group) => {
    const values = new Map(group.subs.map((sub) => [`${sub.id ?? ''}:${sub.label}`, sub.seconds]));
    return { label: group.name, values: columns.map((col) => values.get(col.key) || 0), total: group.seconds };
  }) };
}

/** Sort grouped table rows and their subrows the same way as CSV exports. */
export function sortGroupRows(groups, orderBy = 'name', orderDir = 'asc') {
  const sign = orderDir === 'desc' ? -1 : 1;
  const compare = (a, b, label) => {
    const names = String(a[label]).localeCompare(String(b[label]));
    return sign * (orderBy === 'duration' ? (a.seconds - b.seconds || names) : names);
  };
  return groups.map((g) => ({ ...g, subs: [...g.subs].sort((a, b) => compare(a, b, 'label')) }))
    .sort((a, b) => compare(a, b, 'name'));
}

function lineSvg(width, dates, values) {
  const height = 220, left = 44, top = 16, right = 10, bottom = 36;
  const pw = width - left - right, ph = height - top - bottom;
  const scale = niceScale(Math.max(0, ...values.map((v) => v / 3600)), 4);
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img',
    'aria-label': `Daily tracked time, ${fmtDur(values.reduce((a, b) => a + b, 0))} total`, class: 'chart chart-line' });
  for (const tick of scale.ticks) {
    const y = top + ph - tick / scale.max * ph;
    svg.append(s('line', { x1: left, x2: width - right, y1: y, y2: y, class: tick ? 'grid' : 'axis' }),
      s('text', { x: left - 6, y: y + 4, 'text-anchor': 'end', class: 'tick' }, `${tick}h`));
  }
  if (values.length) {
    const xy = values.map((v, i) => [left + (values.length === 1 ? pw / 2 : i * pw / (values.length - 1)), top + ph - v / 3600 / scale.max * ph]);
    svg.append(s('polyline', { points: xy.map((p) => p.join(',')).join(' '), fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2.5 }));
    const stride = Math.max(1, Math.ceil(dates.length / Math.max(1, Math.floor(pw / 65))));
    xy.forEach(([x, y], i) => {
      svg.append(s('circle', { cx: x, cy: y, r: 3, fill: 'var(--accent)' }, s('title', {}, `${dates[i]}: ${fmtDur(values[i])}`)));
      if (i % stride === 0 || i === xy.length - 1) svg.append(s('text', { x, y: height - 8, 'text-anchor': 'middle', class: 'tick' }, dates[i].slice(5)));
    });
  }
  return svg;
}

function resultNode(result, cleanups) {
  const c = result.chart;
  const period = h('p.muted.small', `${fmtDateKey(result.start_date)} – ${fmtDateKey(result.end_date)}`,
    typeof c.filters?.billable === 'boolean' && ' · Legacy filter applied');
  if (c.type === 'entries') {
    const rows = result.data || [];
    return h('div', period, h('p.muted.small', `${rows.length} entries · ${fmtDur(rows.reduce((n, row) => n + row.seconds, 0))} tracked`),
      rows.length ? h('div.table-wrap', h('table.table.rp-table', h('caption.sr-only', c.title),
        h('thead', h('tr', ['Start', 'Stop', 'Member', 'Client', 'Project', 'Task', 'Description', 'Tags', 'Duration'].map((name) => h('th', { scope: 'col' }, name)))),
        h('tbody', rows.map((row) => h('tr', h('td', row.start), h('td', row.stop), h('td', row.user), h('td', row.client), h('td', row.project),
          h('td', row.task), h('td', row.description), h('td', (row.tags || []).join(', ')), h('td.num', fmtDur(row.seconds)))))))
        : emptyState('No time entries', 'Try a different date range or filter.'));
  }
  if (c.type === 'line') {
    const { dates, seconds } = result.data;
    const total = seconds.reduce((a, b) => a + b, 0);
    const plot = responsive((w) => lineSvg(w, dates, seconds));
    cleanups.push(plot.destroy);
    return h('div', period, h('p', h('strong', fmtDur(total)), ' tracked'), plot.el);
  }
  const lookup = c.grouping === 'weekday' ? { ...summaryLookup,
    name: (by, id) => by === 'weekday' ? ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][id] : summaryLookup.name(by, id),
    color: (by, id, i, hex) => by === 'weekday' ? chartVar(i) : summaryLookup.color(by, id, i, hex) } : summaryLookup;
  const model = summaryRows(result.data, c.grouping, c.sub_grouping, lookup);
  if (c.type === 'total') {
    const stats = result.stats || { total_seconds: model.totalSeconds, active_days: 0, average_daily_seconds: 0 };
    return h('div', period, h('div.stat-grid',
      h('div.stat', h('div.v', fmtDur(stats.total_seconds)), h('div.l', 'Tracked time')),
      h('div.stat', h('div.v', fmtDur(stats.average_daily_seconds)), h('div.l', `Average per tracked day · ${stats.active_days} days`))));
  }
  if (!model.groups.length) return h('div', period, emptyState('No time tracked', 'Try a different date range or filter.'));
  if (c.type === 'bar') {
    const series = model.groups.slice(0, 20).map((g) => ({ label: g.name, seconds: g.seconds, title: `${g.name}: ${fmtDur(g.seconds)}` }));
    const plot = responsive((w) => barChart(w, series, { valueLabel: fmtDurShort, ariaLabel: `${c.title}: ${fmtDur(model.totalSeconds)}` }));
    cleanups.push(plot.destroy);
    return h('div', period, plot.el);
  }
  if (c.type === 'donut') {
    const items = collapseTail(model.groups.map((g, i) => ({ label: g.name, value: g.seconds, color: g.color || chartVar(i), title: `${g.name}: ${fmtDur(g.seconds)}` })), 8);
    return h('div', period, donutChart(items, { centre: [fmtDurShort(model.totalSeconds), 'total'], ariaLabel: c.title }),
      h('p.muted.small', items.map((i) => `${i.label}: ${fmtDur(i.value)}`).join(' · ')));
  }
  if (c.type === 'pivot') {
    const matrix = pivotMatrix(model.groups);
    const bodyRows = matrix.rows.map((row) => h('tr', h('th', { scope: 'row' }, row.label),
      row.values.map((v) => h('td.num', v ? fmtDur(v) : '–')), h('td.num', h('strong', fmtDur(row.total)))));
    bodyRows.push(h('tr', h('th', { scope: 'row' }, 'Total'),
      matrix.columns.map((_, i) => h('td.num', fmtDur(matrix.rows.reduce((n, row) => n + row.values[i], 0)))),
      h('td.num', h('strong', fmtDur(model.totalSeconds)))));
    const table = h('table.table.rp-table', h('caption.sr-only', c.title),
      h('thead', h('tr', h('th', { scope: 'col' }, c.grouping), matrix.columns.map((x) => h('th', { scope: 'col' }, x.label)), h('th', { scope: 'col' }, 'Total'))),
      h('tbody', bodyRows));
    return h('div', period, h('div.table-wrap', table));
  }
  const orderedGroups = sortGroupRows(model.groups, c.order_by || 'name', c.order_dir || 'asc');
  const bodyRows = orderedGroups.flatMap((g) => [
    h('tr', h('th', { scope: 'row' }, h('strong', g.name)), h('td.num', h('strong', fmtDur(g.seconds))), h('td.num', `${g.pct}%`)),
    ...(c.grouping === 'weekday' ? [] : g.subs.map((sub) => h('tr', h('td.rp-indent', sub.label), h('td.num', fmtDur(sub.seconds)), h('td.num', g.seconds ? `${Math.round(sub.seconds / g.seconds * 100)}%` : '0%')))),
  ]);
  bodyRows.push(h('tr', h('th', { scope: 'row' }, 'Total'), h('td.num', h('strong', fmtDur(model.totalSeconds))), h('td.num', '100%')));
  const table = h('table.table.rp-table', h('caption.sr-only', c.title),
    h('thead', h('tr', h('th', { scope: 'col' }, c.grouping), h('th', { scope: 'col' }, 'Duration'), h('th', { scope: 'col' }, '%'))),
    h('tbody', bodyRows));
  return h('div', period, h('div.table-wrap', table));
}

export async function mount(el, info = {}) {
  let alive = true, report = newReport(), savedId = Number(info.query?.get('id')) || null;
  const runFilters = { project_ids: [], client_ids: [] };
  const cleanups = [];
  if (!state.members.length) await loadMembers();
  if (savedId) {
    try { report = await get(`${root()}/${savedId}`); } catch (e) { el.replaceChildren(h('p.err-text', { role: 'alert' }, e.message)); return () => { alive = false; }; }
  }
  const title = h('input.input', { type: 'text', value: report.name, maxlength: 120, 'aria-label': 'Report name' });
  const description = h('textarea.input', { rows: 2, maxlength: 1000, 'aria-label': 'Report description' }, report.description || '');
  description.value = report.description || '';
  const team = h('input', { type: 'checkbox', checked: !!report.team_visible });
  const results = h('div', { 'aria-live': 'polite' });
  const editor = h('div');
  let editing = !savedId;
  let runSeq = 0;

  function clearPlots() { while (cleanups.length) cleanups.pop()(); }
  function multi(label, source, selected, set) {
    const select = h('select.input.input-sm', { multiple: true, size: Math.min(5, Math.max(2, source.length + 1)), 'aria-label': label,
      onchange: () => set([...select.selectedOptions].map((o) => Number(o.value))) },
    source.map(({ id, name }) => h('option', { value: id, selected: selected.includes(id) }, name)));
    return field(label, select);
  }
  function paintEditor() {
    editor.replaceChildren();
    if (!editing) return;
    editor.append(h('div.card', field('Name', title), field('Description', description), h('label.field.check', team, h('span', 'Visible to workspace members'))));
    report.charts.forEach((c, index) => {
      const heading = h('input.input', { value: c.title, maxlength: 120, 'aria-label': `Chart ${index + 1} title`, oninput: (e) => { c.title = e.target.value; } });
      const chartDescription = h('input.input', { value: c.description || '', maxlength: 1000, 'aria-label': `Chart ${index + 1} description`, oninput: (e) => { c.description = e.target.value; } });
      const type = pick(TYPES, c.type, `Chart ${index + 1} type`);
      type.addEventListener('change', () => { c.type = type.value; if (c.grouping === 'weekday' && ['line', 'pivot'].includes(c.type)) c.grouping = 'projects'; paintEditor(); });
      const period = pick(PERIODS, c.period, `Chart ${index + 1} period`);
      period.addEventListener('change', () => { c.period = period.value; if (c.period === 'custom') { c.start_date ||= todayKey(); c.end_date ||= todayKey(); } paintEditor(); });
      const start = h('input.input.input-sm', { type: 'date', value: c.start_date || todayKey(), 'aria-label': `Chart ${index + 1} start date`, onchange: (e) => { c.start_date = e.target.value; } });
      const end = h('input.input.input-sm', { type: 'date', value: c.end_date || todayKey(), 'aria-label': `Chart ${index + 1} end date`, onchange: (e) => { c.end_date = e.target.value; } });
      const grouping = pick(GROUPS, c.grouping, `Chart ${index + 1} group by`);
      grouping.addEventListener('change', () => { c.grouping = grouping.value; if (c.grouping === 'weekday' && ['line', 'pivot'].includes(c.type)) c.type = 'bar'; if (c.sub_grouping === c.grouping) c.sub_grouping = c.grouping === 'users' ? 'projects' : 'users'; paintEditor(); });
      const sub = pick(SUBS.filter(([id]) => id !== c.grouping), c.sub_grouping, `Chart ${index + 1} columns or detail`);
      sub.addEventListener('change', () => { c.sub_grouping = sub.value; });
      const f = c.filters ||= {};
      const order = pick([['asc', 'Oldest first'], ['desc', 'Newest first']], c.order_dir || 'asc', `Chart ${index + 1} entry order`);
      order.addEventListener('change', () => { c.order_dir = order.value; });
      const tableOrder = pick([['name', 'Name'], ['duration', 'Duration']], c.order_by || 'name', `Chart ${index + 1} table order by`);
      tableOrder.addEventListener('change', () => { c.order_by = tableOrder.value; });
      const tableDir = pick([['asc', 'Ascending'], ['desc', 'Descending']], c.order_dir || 'asc', `Chart ${index + 1} table direction`);
      tableDir.addEventListener('change', () => { c.order_dir = tableDir.value; });
      editor.append(h('div.card', h('div.page-head', h('h3', `Chart ${index + 1}`), h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { if (report.charts.length > 1) { report.charts.splice(index, 1); paintEditor(); } }, disabled: report.charts.length === 1 }, 'Remove')),
        field('Title', heading), field('Description', chartDescription), h('div.row', field('Type', type), field('Period', period), period.value === 'custom' && [field('From', start), field('To', end)]),
        h('div.row', c.type !== 'entries' && field('Group by / rows', grouping), !['entries', 'line'].includes(c.type) && c.grouping !== 'weekday' && field('Then by / columns', sub), c.type === 'entries' && field('Entry order', order)),
        typeof f.billable === 'boolean' && h('div.row', h('span.muted.small', 'A legacy filter limits this chart.'),
          h('button.btn.btn-link', { type: 'button', onclick: () => { delete f.billable; paintEditor(); } }, 'Remove legacy filter')),
        c.type === 'table' && h('div.row', field('Order by', tableOrder), field('Direction', tableDir)),
        h('div.row', multi('Members', state.members.map((m) => ({ id: m.id, name: m.fullname || m.email })), f.user_ids || [], (ids) => { f.user_ids = ids; }),
          multi('Projects', state.projects.map((p) => ({ id: p.id, name: p.name })), f.project_ids || [], (ids) => { f.project_ids = ids; }),
          multi('Clients', state.clients.map((x) => ({ id: x.id, name: x.name })), f.client_ids || [], (ids) => { f.client_ids = ids; })),
        h('p.muted.small', 'Use Ctrl or Command to select multiple filters. Leave a list empty for all.')));
    });
    editor.append(h('button.btn', { type: 'button', onclick: () => { report.charts.push(chart()); paintEditor(); } }, 'Add chart'));
  }
  async function run() {
    if (!savedId) return;
    const seq = ++runSeq;
    clearPlots(); results.replaceChildren(spinner());
    try {
      const query = { project_ids: runFilters.project_ids.join(','), client_ids: runFilters.client_ids.join(',') };
      const data = await get(`${root()}/${savedId}/run`, query);
      if (!alive || seq !== runSeq) return;
      results.replaceChildren(...data.charts.map((item) => h('section.card',
        h('div.page-head', h('h2', item.chart.title), h('div.row', ['csv', 'xlsx', 'pdf'].map((fmt) => h('button.btn.btn-sm', { type: 'button', onclick: async () => {
          try { await download('GET', `${root()}/${savedId}/charts/${encodeURIComponent(item.chart.id)}/export`, undefined, undefined,
            { format: fmt, ...query }); } catch (e) { toastError(e); }
        } }, fmt.toUpperCase())))), item.chart.description && h('p.muted', item.chart.description), resultNode(item, cleanups))));
    } catch (e) { if (alive && seq === runSeq) results.replaceChildren(h('p.err-text', { role: 'alert' }, e.message)); }
  }
  async function save() {
    report.name = title.value.trim(); report.description = description.value.trim(); report.team_visible = team.checked;
    if (!report.name || report.charts.some((c) => !c.title.trim())) { toast('Enter a report name and chart titles', { kind: 'error' }); return; }
    try {
      report = savedId ? await put(`${root()}/${savedId}`, report) : await post(root(), report);
      savedId = report.id; editing = false;
      history.replaceState({}, '', appPath(`/app/reports/custom?id=${savedId}`));
      document.dispatchEvent(new Event('saved-reports-changed'));
      toast('Custom report saved'); paint(); run();
    } catch (e) { toastError(e); }
  }
  async function share() {
    try {
      const result = await post(`${root()}/${savedId}/share`, { enabled: !report.share_token });
      report.share_token = result.share_token;
      if (result.url) await copyText(result.url);
      toast(result.url ? 'Share link copied' : 'Sharing turned off'); paint();
    } catch (e) { toastError(e); }
  }
  async function remove() {
    if (!await confirmDialog(`Delete the custom report "${report.name}"?`, { title: 'Delete report', confirmLabel: 'Delete', danger: true })) return;
    try { await del(`${root()}/${savedId}`); document.dispatchEvent(new Event('saved-reports-changed')); navigate('/app/reports/saved'); } catch (e) { toastError(e); }
  }
  function paint() {
    paintEditor();
    const actions = h('div.row', editing ? h('button.btn.btn-primary', { type: 'button', onclick: save }, 'Save and run') : [
      (!savedId || report.user_id === state.user?.id) && h('button.btn', { type: 'button', onclick: () => { editing = true; paint(); } }, 'Edit'),
      savedId && report.user_id === state.user?.id && h('button.btn', { type: 'button', onclick: share }, report.share_token ? 'Stop sharing' : 'Share link'),
      savedId && report.user_id === state.user?.id && h('button.btn.btn-ghost', { type: 'button', onclick: remove }, 'Delete')]);
    const filters = !editing && savedId && h('div.card', h('h3', 'Filter this run'), h('p.muted.small', 'Narrow every chart by project or client. Saved chart filters and dates remain in place.'),
      h('div.row', multi('Run projects', state.projects.map((p) => ({ id: p.id, name: p.name })), runFilters.project_ids, (ids) => { runFilters.project_ids = ids; run(); }),
        multi('Run clients', state.clients.map((x) => ({ id: x.id, name: x.name })), runFilters.client_ids, (ids) => { runFilters.client_ids = ids; run(); }),
        h('button.btn.btn-sm', { type: 'button', onclick: () => { runFilters.project_ids = []; runFilters.client_ids = []; paint(); run(); } }, 'Clear run filters')));
    el.replaceChildren(h('div.page-head', h('h2', editing ? (savedId ? 'Edit custom report' : 'New custom report') : report.name), actions),
      !editing && report.description && h('p.muted', report.description), editor, filters, results);
  }
  paint(); if (savedId) run();
  return () => { alive = false; runSeq++; clearPlots(); };
}
