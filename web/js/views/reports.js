import { appPath, basePath } from '../base.js';
// Reports: Summary | Detailed | Weekly | Saved reports.
import { h, icon, menu, openDialog, confirmDialog, toast, toastError, emptyState, spinner, copyText, dot } from '../ui.js';
import { state, loadMembers } from '../state.js';
import { api, get, post, put, del, download } from '../api.js';
import { navigate } from '../router.js';
import { fmtDur, fmtDurShort, fmtDateKey, fmtClockMs, todayKey } from '../fmt.js';
import { addDays, dowOfKey, weekdayShort, parseDayKey, monthShort, dayLabel } from '../time.js';
import { parseFilters, filtersToQuery, buildBody, paramsFromFilters, filtersFromParams, summaryRows, bucketSeries, stackSeries, editableReportIds, noneLabel, KIND_FOR_TAB, TAB_FOR_KIND, GROUPINGS, SUB_GROUPINGS, STACK_DIMENSIONS } from '../reports/model.js';
import { formatDuration, parseDuration } from '../duration.js';
import { openProjectPicker, openTagPicker, clockInput, clockToMs, msToClockText, msToDay } from '../components.js';
import { formDialog, FormError } from '../admin/common.js';
import { applyRemote } from '../data.js';
import { toPatch, withProjectAssignmentDefault } from '../entries.js';
import { weekWindow } from '../reports/ranges.js';
import { collapseTail, roundPercents } from '../reports/charts.js';
import { filterBar } from '../reports/filters.js';
import { barChart, donutChart, responsive } from '../reports/svg.js';
import { summaryLookup, projectName, projectColor, tagNames, memberLabel } from '../reports/lookup.js';

const TABS = [['summary', 'Summary'], ['detailed', 'Detailed'], ['weekly', 'Weekly'], ['custom', 'Custom'], ['saved', 'Saved reports']];
const GROUP_LABEL = { projects: 'Project', users: 'Member', clients: 'Client', tasks: 'Task', tags: 'Tag', time_entries: 'Description' };
const KIND_LABEL = { summary: 'Summary', search: 'Detailed', weekly: 'Weekly' };
const PAGE_SIZE = 50;
const visibleDimensions = (dimensions, selected) =>
  dimensions.filter((dimension) => dimension === selected || !['clients', 'tags'].includes(dimension));
const base = () => `/reports/api/v3/workspace/${state.wid}`;
const savedBase = () => `/tt/v1/workspaces/${state.wid}/saved_reports`;
const fdow = () => state.prefs.first_day_of_week ?? 1;

export async function mount(el, info) {
  const tab = TABS.some((t) => t[0] === info.sub) ? info.sub : 'summary';
  const cleanups = [];
  let alive = true;
  cleanups.push(() => { alive = false; });

  if (state.admin && !state.members.length) await loadMembers();
  let groups = [];
  if (state.admin) { try { groups = await get(`/api/v9/workspaces/${state.wid}/groups`); } catch { groups = []; } }
  if (!alive) return;

  // Run a saved report: translate ?saved=<id> to explicit filters and open the matching tab.
  if (info.query.get('saved')) {
    try {
      const list = await get(savedBase());
      const r = list.find((x) => String(x.id) === info.query.get('saved'));
      if (r) {
        if (r.kind === 'custom') { navigate(`/app/reports/custom?id=${r.id}`, { replace: true }); return; }
        const f = filtersFromParams(r.params, r.kind, todayKey(), fdow());
        navigate(`/app/reports/${TAB_FOR_KIND[r.kind]}?${filtersToQuery(f)}`, { replace: true });
        return;
      }
      toast('That saved report was not found', { kind: 'error' });
    } catch (e) { toastError(e); }
  }

  const tabs = h('nav.tabs', { 'aria-label': 'Report type' });
  const head = h('div.page-head', h('h1', 'Reports'));
  el.replaceChildren(head, tabs);
  const f = parseFilters(info.query, todayKey(), fdow());
  if (tab === 'summary' && state.admin && !info.query.size) Object.assign(f, { grouping: 'users', sub: 'projects' });
  const hrefFor = (t) => `/app/reports/${t}${t === 'saved' || t === 'custom' ? '' : '?' + filtersToQuery(f)}`;
  const paintTabs = () => tabs.replaceChildren(...TABS.map(([id, label]) => h('a', { href: hrefFor(id), 'aria-current': id === tab ? 'page' : null }, label)),
    state.admin && h('a', { href: '/app/admin/profitability' }, 'Profitability'));
  paintTabs();

  if (tab === 'saved') { await renderSaved(el, () => alive); return () => cleanups.forEach((c) => c()); }
  if (tab === 'custom') {
    const section = h('section.rp-custom');
    el.append(section);
    const custom = await import('./custom-reports.js');
    const cleanup = await custom.mount(section, info);
    if (typeof cleanup === 'function') cleanups.push(cleanup);
    return () => cleanups.forEach((c) => c());
  }

  // ------------------------------------------------------------------ filters + toolbar
  const kind = KIND_FOR_TAB[tab];
  const results = h('div.rp-results', { 'aria-live': 'polite' });
  let bar;
  let seq = 0;
  let loader = null;
  let destroyChart = null;
  cleanups.push(() => destroyChart?.());

  const bodyForExport = () => buildBody(f, kind, { firstDow: fdow() });
  const exportBtn = h('button.btn', { type: 'button', 'aria-haspopup': 'menu', onclick: (e) => menu(e.currentTarget, ['csv', 'xlsx', 'pdf'].map((ext) => ({
    label: `Export ${ext.toUpperCase()}`, icon: 'list', onclick: () => doExport(ext) }))) }, 'Export', icon('chevD', 14));
  const saveBtn = h('button.btn', { type: 'button', onclick: () => saveDialog() }, icon('star', 14), 'Save report');
  async function doExport(ext) {
    try {
      toast(`Preparing ${ext.toUpperCase()} export...`, { timeout: 2500 });
      await download('POST', `${base()}/${kind}/time_entries.${ext}`, bodyForExport());
    } catch (e) { toastError(e); }
  }
  async function saveDialog() {
    const name = h('input.input', { type: 'text', value: `${KIND_LABEL[kind]} report`, 'aria-label': 'Report name', maxlength: 120 });
    const rel = h('input', { type: 'checkbox', checked: f.period !== 'custom', disabled: f.period === 'custom' });
    const team = h('input', { type: 'checkbox' });
    const v = await openDialog({
      title: 'Save report',
      body: h('div', h('label.field', h('span.label', 'Name'), name),
        h('label.field.check', rel, h('span', f.period === 'custom' ? 'Fixed dates (pick a preset period to keep it relative)' : 'Keep the period relative (re-run with the current dates)')),
        h('label.field.check', team, h('span', 'Visible to the team'))),
      actions: [{ label: 'Cancel', value: false }, { label: 'Save', value: 'ok', primary: true, validate: () => !!name.value.trim() }],
    });
    if (v !== 'ok') return;
    try {
      const params = paramsFromFilters(f, kind, { relative: rel.checked, firstDow: fdow() });
      const saved = await post(savedBase(), { name: name.value.trim(), kind, params, team_visible: team.checked });
      toast(`Saved "${saved.name}"`, { actionLabel: 'View saved', onAction: () => navigate('/app/reports/saved') });
    } catch (e) { toastError(e); }
  }

  const viewControls = h('div.rp-view-controls');
  function paintViewControls() {
    if (tab === 'summary') {
      viewControls.replaceChildren();
    } else if (tab === 'detailed') {
      const ord = h('select.input.input-sm', { 'aria-label': 'Order by', onchange: () => { f.order = ord.value; commit(); } },
        [['date', 'Date'], ['duration', 'Duration'], ['description', 'Description'], ['user', 'User']].map(([v, l]) => h('option', { value: v, selected: f.order === v }, `Order: ${l}`)));
      const dir = h('button.btn.btn-sm', { type: 'button', 'aria-label': f.dir === 'asc' ? 'Ascending, switch to descending' : 'Descending, switch to ascending', onclick: () => { f.dir = f.dir === 'asc' ? 'desc' : 'asc'; commit(); } }, f.dir === 'asc' ? 'Asc' : 'Desc');
      const sim = h('label.check', h('input', { type: 'checkbox', checked: f.similar, onchange: (e) => { f.similar = e.target.checked; commit(); } }), 'Group similar entries');
      viewControls.replaceChildren(ord, dir, sim);
    } else {
      const group = h('select.input.input-sm', { 'aria-label': 'Weekly group by', onchange: () => {
        f.weeklyGroup = group.value; if (f.weeklySub === group.value) f.weeklySub = group.value === 'users' ? 'projects' : 'users'; commit();
      } }, ['users', 'projects'].map((g) => h('option', { value: g, selected: f.weeklyGroup === g }, `Group: ${GROUP_LABEL[g]}`)));
      const sub = h('select.input.input-sm', { 'aria-label': 'Weekly then by', onchange: () => { f.weeklySub = sub.value; commit(); } },
        h('option', { value: '', selected: !f.weeklySub }, 'No second breakdown'),
        ['users', 'projects'].filter((g) => g !== f.weeklyGroup).map((g) => h('option', { value: g, selected: f.weeklySub === g }, `Then by: ${GROUP_LABEL[g]}`)));
      const duration = h('select.input.input-sm', { 'aria-label': 'Duration format', onchange: () => { f.duration = duration.value; commit(); } },
        [['improved', 'Hours:minutes:seconds'], ['decimal', 'Decimal hours']].map(([v, label]) => h('option', { value: v, selected: f.duration === v }, label)));
      viewControls.replaceChildren(group, sub, duration);
    }
    const rounding = h('select.input.input-sm', { 'aria-label': 'Rounding', onchange: () => { f.rounding = rounding.value; commit(); } },
      [['', 'No rounding'], ['0', 'Round to nearest'], ['1', 'Round up'], ['-1', 'Round down']].map(([v, label]) => h('option', { value: v, selected: f.rounding === v }, label)));
    const minutes = h('select.input.input-sm', { 'aria-label': 'Rounding interval', disabled: f.rounding === '', onchange: () => { f.roundingMinutes = Number(minutes.value); commit(); } },
      [1, 5, 6, 10, 15, 30, 60].map((v) => h('option', { value: v, selected: f.roundingMinutes === v }, `${v} min`)));
    viewControls.append(h('div.rp-rounding', rounding, minutes));
  }

  function commit() {
    history.replaceState({}, '', appPath(`/app/reports/${tab}?${filtersToQuery(f)}`));
    paintTabs();
    paintViewControls();
    load();
  }

  bar = filterBar({ f, weekly: tab === 'weekly', groups, onChange: commit });
  const actions = h('div.row', exportBtn, saveBtn);
  head.append(actions);
  el.append(bar.el, h('div.rp-toolbar', viewControls), results);
  paintViewControls();
  history.replaceState({}, '', appPath(`/app/reports/${tab}?${filtersToQuery(f)}`));
  paintTabs();

  async function load() {
    const my = ++seq;
    destroyChart?.();
    destroyChart = null;
    results.setAttribute('aria-busy', 'true');
    results.replaceChildren(spinner());
    try {
      const node = await loader(my);
      if (my !== seq || !alive) return;
      results.replaceChildren(node);
    } catch (e) {
      if (my !== seq || !alive) return;
      results.replaceChildren(h('div.card.error-card', { role: 'alert' }, `Could not load the report: ${e.message || e}`,
        h('div', h('button.btn.btn-sm', { type: 'button', onclick: load }, 'Try again'))));
    } finally { if (my === seq) results.removeAttribute('aria-busy'); }
  }

  // ------------------------------------------------------------------ data helpers
  function statTiles(items) {
    return h('div.stat-grid', items.map(([l, v, sub]) => h('div.stat', h('div.v', v), h('div.l', l), sub && h('div.l', sub))));
  }

  // ------------------------------------------------------------------ summary
  async function loadSummary(my) {
    const body = buildBody(f, 'summary');
    const slice = f.slice || (state.admin ? 'users' : 'projects');
    const res = await post(`${base()}/summary/time_entries`, { ...body, slice_by: slice });
    if (my !== seq || !alive) return null;
    const sub = body.sub_grouping || (f.grouping === 'clients' || f.grouping === 'tags' ? 'projects' : f.grouping === 'projects' || f.grouping === 'tasks' || f.grouping === 'users' ? 'time_entries' : 'projects');
    const sum = summaryRows(res, f.grouping, sub, summaryLookup);
    if (!sum.groups.length) return emptyState('No time tracked in this period', 'Try a different date range or clear some filters.');

    const subLabel = GROUP_LABEL[sub] || 'Detail';
    const grp = h('select.input.input-sm', { 'aria-label': 'Group by', onchange: () => { f.grouping = grp.value; if (f.sub === f.grouping) f.sub = ''; commit(); } },
      visibleDimensions(GROUPINGS, f.grouping).map((g) => h('option', { value: g, selected: f.grouping === g }, GROUP_LABEL[g])));
    const subSelect = h('select.input.input-sm', { 'aria-label': 'Then group by', onchange: () => { f.sub = subSelect.value; commit(); } },
      visibleDimensions(SUB_GROUPINGS, sub).filter((g) => g !== f.grouping).map((g) => h('option', { value: g, selected: sub === g }, GROUP_LABEL[g])));
    const tbody = h('tbody');
    for (const g of sum.groups) {
      const open = sum.groups.length <= 12;
      const name = drillDown(f.grouping, g.id, g.name);
      const row = h('tr.rp-group',
        h('th', { scope: 'row' }, h('button.rp-toggle', { type: 'button', 'aria-expanded': String(open), 'aria-label': `${open ? 'Collapse' : 'Expand'} ${g.name}`, onclick: (e) => toggle(g, e.currentTarget) }, icon(open ? 'chevD' : 'chevR', 14)),
          dot(g.color), ' ', h('strong', name)),
        h('td.num', h('strong', fmtDur(g.seconds))), h('td.num', `${g.pct}%`));
      tbody.append(row);
      g.rows = g.subs.map((s) => h('tr.rp-sub', { hidden: !open },
        h('td.rp-indent', s.label),
        h('td.num', fmtDur(s.seconds)), h('td.num.muted', g.seconds ? `${Math.round((s.seconds / g.seconds) * 100)}%` : '')));
      tbody.append(...g.rows);
    }
    function toggle(g, btn) {
      const open = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(open));
      g.rows.forEach((r) => { r.hidden = !open; });
      btn.replaceChildren(icon(open ? 'chevD' : 'chevR', 14));
      btn.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${g.name}`);
    }
    const table = h('div.table-wrap', h('table.table.rp-table',
      h('caption.sr-only', `Time by ${GROUP_LABEL[f.grouping].toLowerCase()}, then by ${subLabel.toLowerCase()}`),
      h('thead', h('tr', h('th', { scope: 'col' }, GROUP_LABEL[f.grouping]), h('th.num', { scope: 'col' }, 'Duration'), h('th.num', { scope: 'col' }, 'Share'))),
      tbody,
      h('tfoot', h('tr', h('th', { scope: 'row' }, 'Breakdown total'), h('td.num', h('strong', fmtDur(sum.totalSeconds))), h('td.num', '100%')))));

    return h('div',
      res.metrics && summaryOverview(res.metrics, slice),
      h('section.card', h('div.rp-panel-head', h('h2', `${GROUP_LABEL[f.grouping]} and ${subLabel.toLowerCase()} breakdown`),
        h('div.rp-panel-controls', h('label.rp-ctl', 'Group by', grp), h('label.rp-ctl', 'Then by', subSelect),
          h('a.btn.btn-sm', { href: hrefFor('detailed') }, 'View detailed entries'))),
        res.metrics && res.metrics.total_seconds !== sum.totalSeconds && h('p.hint', 'Entries with multiple tags appear in each matching breakdown group.'),
        table));
  }

  function drillDown(key, id, label) {
    const filterId = id ?? 0;
    if (id == null && !['projects', 'tasks', 'tags'].includes(key)) return label;
    if (f[key].length && !f[key].includes(filterId)) return label;
    const query = filtersToQuery({ ...f, [key]: [filterId] });
    return h('a.rp-drill', { href: `/app/reports/detailed?${query}`, 'aria-label': `View detailed entries for ${label}` }, label);
  }

  function summaryOverview(metrics, slice) {
    const { total_seconds: total, tracked_days: tracked } = metrics;
    const asNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
    const totals = bucketSeries(new Map(Object.entries(metrics.by_day).map(([day, value]) => [day, value.seconds])), f.from, f.to);
    const stack = metrics.stack_by_day ? stackSeries(metrics.stack_by_day, totals) : null;
    const stackKeys = (stack?.ids || []).map((id, i) => ({
      label: id === 'other' ? 'Other' : summaryLookup.name(f.stack, id) || noneLabel(f.stack),
      color: id === 'other' ? 'var(--border-strong)' : summaryLookup.color(f.stack, id, i),
    }));
    const series = totals.map((day, i) => {
      const item = seriesItem(day);
      if (stack) {
        const segments = stack.buckets[i].map((seconds, j) => ({ ...stackKeys[j], seconds, title: `${stackKeys[j].label}: ${fmtDur(seconds)}` })).filter((segment) => segment.seconds > 0);
        const details = segments.map((segment) => segment.title).join(', ');
        return { ...item, segments, title: details ? `${item.title} · ${details}` : item.title };
      }
      return item;
    });
    const period = totals[0]?.kind === 'month' ? 'month' : 'day';
    const chart = responsive((w) => barChart(w, series, {
      ariaLabel: `Duration by ${period}, ${fmtDateKey(f.from)} to ${fmtDateKey(f.to)}. Total ${fmtDur(total)}.${stackKeys.length ? ` Stacked by ${GROUP_LABEL[f.stack].toLowerCase()}. ${stackKeys.map((key) => key.label).join(', ')}.` : ''}`,
      valueLabel: fmtDurShort,
      height: 260,
    }));
    destroyChart = chart.destroy;
    const sorted = metrics.distribution.filter((p) => p.seconds > 0).sort((a, b) => b.seconds - a.seconds);
    const palette = collapseTail(sorted.map((p, i) => ({
      label: summaryLookup.name(slice, p.id) || noneLabel(slice),
      value: p.seconds,
      color: summaryLookup.color(slice, p.id, i),
    })), 8);
    const shares = roundPercents(palette.map((p) => p.value));
    palette.forEach((p, i) => {
      p.color ||= 'var(--muted)';
      p.title = `${p.label}: ${fmtDur(p.value)} (${shares[i]}%)`;
    });
    const donut = donutChart(palette, {
      ariaLabel: `${GROUP_LABEL[slice]} distribution. ${palette.map((p) => p.title).join(', ')}`,
      centre: [fmtDurShort(total), 'tracked time'],
    });
    const slices = h('select.input.input-sm', { 'aria-label': 'Slice by', onchange: () => { f.slice = slices.value; commit(); } },
      visibleDimensions(GROUPINGS, slice).map((key) => h('option', { value: key, selected: key === slice }, GROUP_LABEL[key])));
    const stacks = h('select.input.input-sm', { 'aria-label': 'Stack by', onchange: () => { f.stack = stacks.value; commit(); } },
      h('option', { value: 'none', selected: f.stack === 'none' }, 'Total time'),
      visibleDimensions(STACK_DIMENSIONS, f.stack).map((key) => h('option', { value: key, selected: key === f.stack }, GROUP_LABEL[key])));
    const legend = h('ul.rp-slice-list', palette.map((p, i) => h('li', dot(p.color), h('span', p.label), h('span.num', `${shares[i]}%`))));
    return h('div',
      statTiles([['Total hours', fmtDur(total)],
        ['Average daily hours', `${asNumber.format(tracked ? total / tracked / 3600 : 0)} h`, `${tracked} tracked ${tracked === 1 ? 'day' : 'days'}`]]),
      h('div.rp-summary-charts',
        h('section.card.rp-chart-panel', h('div.rp-panel-head', h('h2', `Duration by ${period}`), h('label.rp-ctl', 'Stack by', stacks)), chart.el,
          stackKeys.length > 0 && h('div.rp-chart-legend', stackKeys.map((key) => h('span', dot(key.color), key.label)))),
        h('section.card.rp-chart-panel', h('div.rp-panel-head', h('h2', `${GROUP_LABEL[slice]} distribution`), h('label.rp-ctl', 'Slice by', slices)), h('div.rp-donut', donut), legend)));
  }

  function seriesItem(b) {
    if (b.kind === 'month') {
      const { y, m } = parseDayKey(b.from);
      return { ...b, label: monthShort(m - 1), sub: String(y), title: `${monthShort(m - 1)} ${y}: ${fmtDur(b.seconds)}` };
    }
    const { d } = parseDayKey(b.key);
    return { ...b, label: String(d), sub: weekdayShort(dowOfKey(b.key)), title: `${dayLabel(b.key)}: ${fmtDur(b.seconds)}` };
  }

  // ------------------------------------------------------------------ detailed
  async function loadDetailed() {
    const first = await fetchPage(null);
    const totals = await post(`${base()}/summary/time_entries`, buildBody({ ...f, grouping: 'projects', sub: '' }, 'summary'));
    const t = summaryRows(totals, 'projects', 'time_entries', summaryLookup);
    if (!first.rows.length) return emptyState('No time entries found', 'Try a different date range or clear some filters.');
    const tbody = h('tbody');
    const selected = new Set(), loaded = [];
    const selection = h('div.rp-selection', { role: 'toolbar', 'aria-label': 'Selected entry actions', hidden: true });
    const eligible = (r) => editableReportIds(r, { admin: state.admin, userId: state.user.id });
    const selectAll = h('input', { type: 'checkbox', 'aria-label': 'Select all loaded editable entries', onchange: () => {
      loaded.flatMap(eligible).forEach((id) => selectAll.checked ? selected.add(id) : selected.delete(id)); paintSelection();
    } });
    async function bulk(changes) {
      try {
        const operations = toPatch(withProjectAssignmentDefault(changes));
        const result = await api('PATCH', `/api/v9/workspaces/${state.wid}/time_entries/${[...selected].join(',')}`, operations);
        const failed = result.failure || [];
        if (failed.length) toast(`${failed.length} entries could not be changed: ${failed[0].message || 'Permission or lock restriction'}`, { kind: 'error' });
        else toast(`Updated ${(result.success || []).length} entries`);
        load();
      } catch (e) { toastError(e); }
    }
    function paintSelection() {
      const ids = loaded.flatMap(eligible);
      selectAll.checked = ids.length > 0 && ids.every((id) => selected.has(id));
      selectAll.indeterminate = selected.size > 0 && !selectAll.checked;
      selectAll.disabled = !ids.length;
      tbody.querySelectorAll('input[data-entries]').forEach((input) => {
        const rowIds = input.dataset.entries.split(',').map(Number);
        input.checked = rowIds.every((id) => selected.has(id));
        input.indeterminate = !input.checked && rowIds.some((id) => selected.has(id));
      });
      selection.hidden = !selected.size;
      selection.replaceChildren(h('strong', `${selected.size} selected`),
        h('button.btn.btn-sm', { type: 'button', onclick: (e) => openProjectPicker(e.currentTarget, { onPick: (p) => bulk({ project_id: p.project_id, task_id: p.task_id }) }) }, 'Project'),
        h('button.btn.btn-sm', { type: 'button', onclick: async () => {
          const description = h('input.input', { 'aria-label': 'Description for selected entries' });
          if (await openDialog({ title: `Change description for ${selected.size} entries`, body: description, actions: [{ label: 'Cancel', value: false }, { label: 'Apply', value: true, primary: true }] })) bulk({ description: description.value });
        } }, 'Description'),
        h('button.btn.btn-sm', { type: 'button', onclick: async () => {
          const choices = h('div.check-list', state.tags.map((tag) => h('label.check', h('input', { type: 'checkbox', value: tag.id }), tag.name)));
          if (await openDialog({ title: `Replace tags on ${selected.size} entries`, body: h('div', h('p.hint', 'Selected tags replace each entry’s current tags. Leave all unchecked to clear tags.'), choices), actions: [{ label: 'Cancel', value: false }, { label: 'Apply tags', value: true, primary: true }] })) bulk({ tag_ids: [...choices.querySelectorAll('input:checked')].map((input) => Number(input.value)) });
        } }, 'Tags'),
        h('button.btn.btn-sm', { type: 'button', onclick: () => { selected.clear(); paintSelection(); } }, 'Clear'));
    }
    const more = h('div.rp-more');
    const count = h('span.muted.small', { role: 'status' });
    let next = first.next, shown = 0;
    function add(rows) {
      for (const r of rows) {
        loaded.push(r);
        const ids = eligible(r);
        const checkbox = ids.length ? h('input', { type: 'checkbox', 'data-entries': ids.join(','), 'aria-label': `Select ${r.description || 'entry'} (${ids.length})`, onchange: (e) => {
          ids.forEach((id) => e.target.checked ? selected.add(id) : selected.delete(id)); paintSelection();
        } }) : null;
        tbody.append(detailRow(r, checkbox, ids));
      }
      paintSelection();
      shown += rows.length;
      count.textContent = `Showing ${shown} ${f.similar ? 'rows' : 'entries'}`;
      more.replaceChildren(...[count, next && h('button.btn', { type: 'button', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { const p = await fetchPage(next); next = p.next; add(p.rows); } catch (err) { toastError(err); e.currentTarget.disabled = false; }
      } }, 'Load more')].filter(Boolean));
    }
    add(first.rows);
    return h('div',
      statTiles([['Total hours', fmtDur(t.totalSeconds)]]),
      h('div.card', selection, h('div.table-wrap', h('table.table.rp-table',
        h('caption.sr-only', 'Detailed time entries'),
        h('thead', h('tr', h('th.rp-check', { scope: 'col' }, selectAll), ['Date', 'User', 'Description', 'Project', 'Tags', 'Time', 'Duration', 'Edit'].map((c) => h('th', { scope: 'col', class: c === 'Duration' ? 'num' : '' }, c)))),
        tbody)), more));
  }
  async function fetchPage(cursor) {
    const body = buildBody(f, 'search', { pageSize: PAGE_SIZE, firstId: cursor && cursor.id, firstRow: cursor && cursor.row });
    const res = await api('POST', `${base()}/search/time_entries`, body, { raw: true });
    const rows = await res.json();
    const id = res.headers.get('X-Next-Id'), row = res.headers.get('X-Next-Row-Number');
    return { rows, next: id || row ? { id, row } : null };
  }
  function detailRow(r, checkbox, editableIds) {
    const te = r.time_entries || [];
    const secs = te.reduce((a, x) => a + (x.seconds || 0), 0);
    const first = te[0];
    const tags = tagNames(r.tag_ids);
    const time = !first ? '' : te.length > 1 ? `${te.length} entries` : `${fmtClockMs(Date.parse(first.start))} - ${fmtClockMs(Date.parse(first.stop))}`;
    return h('tr',
      h('td.rp-check', checkbox),
      h('td.nowrap', first ? fmtDateKey(String(first.start).slice(0, 10)) : ''),
      h('td', r.username || memberLabel(r.user_id) || ''),
      h('td.rp-desc', r.description || h('span.muted', '(no description)'), te.length > 1 && h('span.chip', { title: 'Similar entries grouped' }, `x${te.length}`)),
      h('td', r.project_id ? h('span.rp-proj', dot(projectColor(r.project_id)), projectName(r.project_id)) : h('span.muted', 'No project')),
      h('td', tags.map((t) => h('span.chip', t))),
      h('td.nowrap.muted', time),
      h('td.num.nowrap', fmtDur(secs)),
      h('td', editableIds.length > 0 && h('button.btn.btn-sm', { type: 'button', 'aria-label': `Edit ${r.description || 'time entry'}`, onclick: (e) => {
        if (editableIds.length === 1) editReportEntry(editableIds[0]);
        else menu(e.currentTarget, te.map((entry) => ({ label: `${fmtDateKey(entry.start.slice(0, 10))} ${fmtClockMs(Date.parse(entry.start))}`, onclick: () => editReportEntry(entry.id) })));
      } }, 'Edit')));
  }

  async function editReportEntry(id) {
    let entry;
    try { entry = await get(`/api/v9/workspaces/${state.wid}/time_entries/${id}`); }
    catch (e) { toastError(e); return; }
    if (!state.admin && entry.user_id !== state.user.id) return;
    if (entry.duration < 0) { toast('Stop this timer before editing it from Reports.', { kind: 'error' }); return; }
    const originalStart = Date.parse(entry.start);
    const originalDay = msToDay(originalStart), originalClock = msToClockText(originalStart);
    const description = h('input.input', { 'aria-label': 'Description', value: entry.description || '' });
    const date = h('input.input', { type: 'date', 'aria-label': 'Entry date', value: originalDay });
    const start = clockInput('input.input', { 'aria-label': 'Start time', value: originalClock });
    const duration = h('input.input', { 'aria-label': 'Duration', value: formatDuration(entry.duration) });
    let projectId = entry.project_id, taskId = entry.task_id, tagIds = [...(entry.tag_ids || [])];
    const project = h('button.btn', { type: 'button', 'aria-haspopup': 'dialog', onclick: (e) => openProjectPicker(e.currentTarget, { selectedId: projectId, onPick: (p) => {
      projectId = p.project_id; taskId = p.task_id; paintPickers(); project.focus();
    } }) });
    const tags = h('button.btn', { type: 'button', onclick: (e) => openTagPicker(e.currentTarget, { selected: tagIds, onChange: (ids) => { tagIds = ids; paintPickers(); } }) });
    function paintPickers() {
      const name = projectId ? projectName(projectId) : 'Choose project';
      const task = taskId ? ` / ${(state.tasks.find((t) => t.id === taskId) || {}).name || 'Task'}` : '';
      project.replaceChildren(h('span', name + task), icon('chevD', 14));
      tags.replaceChildren(h('span', tagNames(tagIds).join(', ') || 'No tags'), icon('chevD', 14));
    }
    paintPickers();
    const field = (label, input) => h('label.field', h('span.label', label), input);
    formDialog({ title: 'Edit time entry',
      body: h('div.stack', field('Description', description),
        h('div.form-grid', field(`Date (${state.tz})`, date), field('Start time', start), field('Duration (h:mm:ss)', duration)),
        h('div.form-grid.compact.rp-entry-pickers', field('Project', project), field('Tags', tags)),
        h('p.hint', 'Edits use the actual entry duration, including seconds. Report rounding does not change the stored time.')),
      onSubmit: async () => {
        const seconds = parseDuration(duration.value);
        if (seconds == null || seconds <= 0) throw new FormError('Enter a duration greater than zero.');
        const editedClock = date.value !== originalDay || start.value !== originalClock;
        let startMs = editedClock ? clockToMs(date.value, start.value) : originalStart;
        if (startMs == null) throw new FormError('Enter a valid date and start time.');
        if (editedClock && start.value === originalClock) startMs += originalStart % 60000;
        const changes = {};
        if (description.value !== entry.description) changes.description = description.value;
        if (projectId !== entry.project_id) changes.project_id = projectId;
        if (taskId !== entry.task_id) changes.task_id = taskId;
        if (JSON.stringify(tagIds) !== JSON.stringify(entry.tag_ids || [])) changes.tag_ids = tagIds;
        if (startMs !== originalStart) changes.start = new Date(startMs).toISOString();
        if (seconds !== entry.duration) changes.duration = seconds;
        if (Object.keys(changes).length) {
          const updated = await put(`/api/v9/workspaces/${entry.workspace_id}/time_entries/${entry.id}`, {
            ...withProjectAssignmentDefault(changes),
            _base: Object.fromEntries(Object.keys(changes).map((key) => [key, entry[key]])),
          });
          applyRemote([updated]);
          toast('Entry saved'); load();
        }
      },
    });
  }

  // ------------------------------------------------------------------ weekly
  async function loadWeekly() {
    const w = weekWindow(f.from, fdow());
    const rows = await post(`${base()}/weekly/time_entries`, buildBody(f, 'weekly', { firstDow: fdow() }));
    if (!rows.length) return emptyState('No time tracked this week', 'Try another week or clear some filters.');
    const days = Array.from({ length: 7 }, (_, i) => addDays(w.from, i));
    const groupings = [f.weeklyGroup, ...(f.weeklySub && f.weeklySub !== f.weeklyGroup ? [f.weeklySub] : [])];
    const label = (r, g) => g === 'users' ? memberLabel(r.user_id) || (r.user_id === state.user.id ? state.user.fullname : `User ${r.user_id}`) : projectName(r.project_id);
    rows.sort((a, b) => groupings.map((g) => label(a, g)).join(' / ').localeCompare(groupings.map((g) => label(b, g)).join(' / ')));
    const duration = (s) => formatDuration(s, f.duration);
    const colTotals = Array(7).fill(0);
    let grand = 0;
    const tbody = h('tbody', rows.map((r) => {
      const total = r.seconds.reduce((a, b) => a + b, 0);
      r.seconds.forEach((s, i) => { colTotals[i] += s; });
      grand += total;
      return h('tr',
        groupings.map((g, i) => h(i ? 'td' : 'th', { scope: i ? null : 'row' }, label(r, g))),
        r.seconds.map((s) => h('td.num.nowrap', s ? duration(s) : h('span.muted', '-'))),
        h('td.num.nowrap', h('strong', duration(total))));
    }));
    return h('div.card',
      h('h2', `Week of ${fmtDateKey(w.from)}`),
      h('div.table-wrap', h('table.table.rp-table.rp-weekly',
        h('caption.sr-only', `Weekly time per ${groupings.map((g) => GROUP_LABEL[g].toLowerCase()).join(' and ')}, ${fmtDateKey(w.from)} to ${fmtDateKey(w.to)}`),
        h('thead', h('tr', groupings.map((g) => h('th', { scope: 'col' }, GROUP_LABEL[g])),
          days.map((d) => h('th.num', { scope: 'col' }, weekdayShort(dowOfKey(d)), h('div.muted.small', String(parseDayKey(d).d)))), h('th.num', { scope: 'col' }, 'Total'))),
        tbody,
        h('tfoot', h('tr', h('th', { scope: 'row', colspan: groupings.length }, 'Total'), colTotals.map((s) => h('td.num.nowrap', s ? duration(s) : '-')), h('td.num.nowrap', h('strong', duration(grand))))))));
  }

  loader = tab === 'summary' ? loadSummary : tab === 'detailed' ? loadDetailed : loadWeekly;
  load();
  return () => cleanups.forEach((c) => c());
}

// ---------------------------------------------------------------------- saved reports
async function renderSaved(el, alive) {
  const box = h('div.card', spinner());
  el.append(box);
  const periodLabel = (p) => (p.period ? ({ this_week: 'This week', last_week: 'Last week', this_month: 'This month', last_month: 'Last month', this_year: 'This year' }[p.period] || p.period)
    : `${fmtDateKey(p.start_date || '')} - ${fmtDateKey(p.end_date || '')}`);
  const shareUrl = (token, kind) => `${(basePath() ?
    state.session.api_base_url : state.session?.web_base_url) || location.origin}/tt/v1/shared/${kind === 'custom' ? 'custom/' : ''}${token}`;

  async function paint() {
    let list;
    try { list = await get(savedBase()); } catch (e) { box.replaceChildren(h('p.error-card', e.message)); return; }
    if (!alive()) return;
    if (!list.length) { box.replaceChildren(emptyState('No saved reports yet', 'Set up a report, then use "Save report" to find it here.')); return; }
    const mine = (r) => state.user && r.user_id === state.user.id;
    const reportHref = (r) => r.kind === 'custom' ? `/app/reports/custom?id=${r.id}` : `/app/reports/${TAB_FOR_KIND[r.kind]}?saved=${r.id}`;
    const rows = [...list].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)).map((r) => h('tr',
      h('th', { scope: 'row' }, h('a', { href: reportHref(r) }, r.name)),
      h('td', mine(r) ? 'You' : memberLabel(r.user_id) || 'Teammate'),
      h('td', KIND_LABEL[r.kind] || (r.kind === 'custom' ? 'Custom' : r.kind)),
      h('td', r.kind === 'custom' ? 'Per chart' : periodLabel(r.params || {})),
      h('td', r.kind === 'custom' ? '—' : (r.schedule?.frequency || 'Not scheduled')),
      h('td', r.team_visible ? h('span.badge.badge-accent', 'Team') : h('span.badge', 'Private'), ' ', r.share_token && h('span.badge.badge-warn', 'Shared link')),
      h('td', r.share_token ? h('button.btn.btn-sm', { type: 'button', onclick: () => copyText(shareUrl(r.share_token, r.kind)) }, 'Copy link') : h('span.muted', 'No shared link')),
      h('td.nowrap',
        h('button.btn.btn-sm', { type: 'button', 'aria-label': `${r.pinned ? 'Unpin' : 'Pin'} ${r.name}`, 'aria-pressed': String(!!r.pinned),
          onclick: () => togglePin(r) }, icon('star', 14), r.pinned ? 'Unpin' : 'Pin'), ' ',
        h('a.btn.btn-sm', { href: reportHref(r) }, r.kind === 'custom' ? 'Open' : 'Run'), ' ',
        r.kind !== 'custom' && h('button.btn.btn-sm', { type: 'button', 'aria-haspopup': 'menu', onclick: (e) => menu(e.currentTarget, ['csv', 'xlsx', 'pdf'].map((fmt) => ({
          label: `Download ${fmt.toUpperCase()}`, icon: 'list',
          onclick: async () => { try { await download('GET', `${savedBase()}/${r.id}/run`, undefined, undefined, { format: fmt }); } catch (err) { toastError(err); } } }))) }, 'Download', icon('chevD', 14)),
        mine(r) && r.kind !== 'custom' && [' ', h('button.btn.btn-sm', { type: 'button', onclick: () => schedule(r) }, r.schedule?.frequency ? `Scheduled: ${r.schedule.frequency}` : 'Schedule'), ' ',
          h('button.btn.btn-sm', { type: 'button', onclick: () => share(r) }, r.share_token ? 'Sharing' : 'Share'), ' ',
          h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete ${r.name}`, onclick: () => remove(r) }, icon('trash', 14))],
        mine(r) && r.kind === 'custom' && h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete ${r.name}`, onclick: () => remove(r) }, icon('trash', 14)))));
    box.replaceChildren(h('div.table-wrap', h('table.table.rp-table',
      h('caption.sr-only', 'Saved reports'),
      h('thead', h('tr', ['Name', 'Creator', 'Type', 'Period', 'Schedule', 'Visibility', 'Link', 'Actions'].map((c) => h('th', { scope: 'col' }, c)))),
      h('tbody', rows))));
  }
  async function togglePin(r) {
    try {
      if (r.pinned) await del(`${savedBase()}/${r.id}/pin`);
      else await put(`${savedBase()}/${r.id}/pin`, {});
      await paint();
      document.dispatchEvent(new Event('saved-reports-changed'));
    } catch (e) { toastError(e); }
  }
  async function remove(r) {
    if (!await confirmDialog(`Delete the saved report "${r.name}"? Any shared link stops working.`, { title: 'Delete saved report', confirmLabel: 'Delete', danger: true })) return;
    try { await del(`${savedBase()}/${r.id}`); toast('Saved report deleted'); paint(); document.dispatchEvent(new Event('saved-reports-changed')); } catch (e) { toastError(e); }
  }
  async function schedule(r) {
    const sch = r.schedule || {};
    const freq = h('select.input', { 'aria-label': 'Frequency' }, [['', 'Not scheduled'], ['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month']].map(([v, t]) => h('option', { value: v, selected: (sch.frequency || '') === v }, t)));
    const wd = h('select.input', { 'aria-label': 'Weekday' }, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((t, i) => h('option', { value: i, selected: Number(sch.weekday ?? 0) === i }, t)));
    const day = h('input.input', { type: 'number', min: 1, max: 28, value: sch.day || 1, 'aria-label': 'Day of month' });
    const rcp = h('input.input', { type: 'text', value: (sch.recipients || []).join(', '), placeholder: 'name@company.com, other@company.com', 'aria-label': 'Recipients' });
    const err = h('div.err-text', { role: 'alert' });
    const wdW = h('label.field', h('span.label', 'On'), wd), dW = h('label.field', h('span.label', 'Day of month (1-28)'), day);
    const sync = () => { wdW.hidden = freq.value !== 'weekly'; dW.hidden = freq.value !== 'monthly'; };
    const rcpList = () => rcp.value.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    freq.addEventListener('change', sync); sync();
    const v = await openDialog({
      title: `Schedule "${r.name}"`,
      body: h('div', h('label.field', h('span.label', 'Run'), freq), wdW, dW,
        h('label.field', h('span.label', 'Email recipients (optional)'), rcp), err,
        h('p.hint', 'Email delivery follows workspace settings. Saving this schedule does not send a report immediately.'),
        sch.last_run && h('p.muted.small', `Last run: ${fmtDateKey(sch.last_run)}`),
        h('p.hint', 'Scheduled runs use the saved filters and your report permissions.')),
      actions: [{ label: 'Cancel', value: false }, { label: 'Save schedule', value: true, primary: true, validate: () => {
        const bad = rcpList().filter((m) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m));
        err.textContent = bad.length ? `These do not look like email addresses: ${bad.join(', ')}` : '';
        return !bad.length;
      } }],
    });
    if (!v) return;
    const body = freq.value ? { recipients: rcpList(), frequency: freq.value, ...(freq.value === 'weekly' ? { weekday: Number(wd.value) } : {}), ...(freq.value === 'monthly' ? { day: Math.min(28, Math.max(1, Number(day.value) || 1)) } : {}), ...(sch.last_run ? { last_run: sch.last_run } : {}) } : {};
    try { await put(`${savedBase()}/${r.id}/schedule`, body); toast(freq.value ? 'Schedule saved' : 'Schedule removed'); paint(); } catch (e) { toastError(e); }
  }
  async function share(r) {
    try {
      let url = r.share_token ? shareUrl(r.share_token) : null;
      if (!url) { const res = await post(`${savedBase()}/${r.id}/share`, { enabled: true }); url = res.url || shareUrl(res.share_token); }
      if (url.startsWith('/')) url = location.origin + url;
      const input = h('input.input.mono', { type: 'text', readonly: true, value: url, 'aria-label': 'Shared report link', onfocus: (e) => e.target.select() });
      const v = await openDialog({
        title: `Share "${r.name}"`,
        body: h('div', h('p', 'Anyone with this link can view this report, without signing in. The report always runs with your permissions.'),
          h('div.row', h('div.grow', input), h('button.btn', { type: 'button', onclick: () => copyText(url) }, icon('copy', 14), 'Copy'))),
        actions: [{ label: 'Stop sharing', value: 'stop', danger: true }, { label: 'Done', value: 'done', primary: true }],
      });
      if (v === 'stop') { await post(`${savedBase()}/${r.id}/share`, { enabled: false }); toast('Sharing stopped. The old link no longer works.'); }
      paint();
    } catch (e) { toastError(e); }
  }
  await paint();
}
