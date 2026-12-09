import { appPath } from '../base.js';
// Admin profitability: aggregate finance only, with workspace rate privacy and minimum contributor rules.
import { h, menu, toastError } from '../ui.js';
import { post, download } from '../api.js';
import { money, todayKey } from '../fmt.js';
import { state, loadMeta } from '../state.js';
import { parseFilters, filtersToQuery } from '../reports/model.js';
import { PERIODS, resolvePeriod } from '../reports/ranges.js';
import { multiSelect } from '../reports/multiselect.js';
import { sectionHead, sortTh, table, tableWrap, panel, tt, loadWorkspaceInfo, infoNote } from './common.js';
import { sortRows, barShare } from './logic.js';

const GROUPS = [['projects', 'Project'], ['clients', 'Client']];

export async function mount(el, info = {}) {
  await Promise.all([loadMeta(), loadWorkspaceInfo()]);
  const query = info.query || new URLSearchParams();
  const f = parseFilters(query, todayKey(), state.prefs.first_day_of_week ?? 1);
  const ui = { grouping: query.get('profit_group') === 'clients' ? 'clients' : 'projects',
    sort: { key: 'hours', dir: 'desc' } };
  const body = () => ({ start_date: f.from, end_date: f.to, grouping: ui.grouping,
    ...(f.projects.length ? { project_ids: f.projects.map((id) => id || null) } : {}),
    ...(f.clients.length ? { client_ids: f.clients.map((id) => id || null) } : {}),
    ...(f.rounding !== '' ? { rounding: Number(f.rounding), rounding_minutes: f.roundingMinutes } : {}) });
  const commit = () => {
    const q = new URLSearchParams(filtersToQuery(f));
    // Other Reports filters never enter this financial report or its URL.
    for (const key of ['users', 'groups', 'tasks', 'tags', 'billable', 'q']) q.delete(key);
    if (ui.grouping !== 'projects') q.set('profit_group', ui.grouping);
    history.replaceState({}, '', appPath(`/app/admin/profitability?${q}`));
    holder.reload();
  };
  f.users = []; f.groups = []; f.tasks = []; f.tags = []; f.billable = 'all'; f.q = '';
  const period = h('select.input.input-sm', { 'aria-label': 'Period', onchange: () => {
    f.period = period.value;
    if (f.period !== 'custom') Object.assign(f, resolvePeriod(f.period, todayKey(), state.prefs.first_day_of_week ?? 1));
    commit();
  } }, PERIODS.map((p) => h('option', { value: p.id, selected: f.period === p.id }, p.label)));
  const from = h('input.input.input-sm', { type: 'date', value: f.from, 'aria-label': 'From date' });
  const to = h('input.input.input-sm', { type: 'date', value: f.to, 'aria-label': 'To date' });
  const setDates = () => {
    if (!from.value || !to.value || from.value > to.value) return;
    f.from = from.value; f.to = to.value; f.period = 'custom'; period.value = 'custom'; commit();
  };
  from.addEventListener('change', setDates); to.addEventListener('change', setDates);
  period.addEventListener('change', () => { from.value = f.from; to.value = f.to; });
  const projects = multiSelect({ label: 'Projects', noun: 'projects',
    options: [{ value: 0, label: 'Without project' }, ...state.projects.map((p) => ({ value: p.id, label: p.name }))],
    selected: f.projects, onChange: (ids) => { f.projects = ids.map(Number); commit(); } });
  const clients = multiSelect({ label: 'Clients', noun: 'clients',
    options: [{ value: 0, label: 'Without client' }, ...state.clients.map((c) => ({ value: c.id, label: c.name }))],
    selected: f.clients, onChange: (ids) => { f.clients = ids.map(Number); commit(); } });
  const grouping = h('select.input.input-sm', { 'aria-label': 'Group profitability by', onchange: () => { ui.grouping = grouping.value; commit(); } },
    GROUPS.map(([key, label]) => h('option', { value: key, selected: ui.grouping === key }, `Group by ${label}`)));
  const rounding = h('select.input.input-sm', { 'aria-label': 'Rounding', onchange: () => { f.rounding = rounding.value; minutes.disabled = !f.rounding; commit(); } },
    [['', 'No rounding'], ['0', 'Round to nearest'], ['1', 'Round up'], ['-1', 'Round down']].map(([v, label]) => h('option', { value: v, selected: f.rounding === v }, label)));
  const minutes = h('select.input.input-sm', { 'aria-label': 'Rounding interval', disabled: !f.rounding, onchange: () => { f.roundingMinutes = Number(minutes.value); commit(); } },
    [1, 5, 6, 10, 15, 30, 60].map((v) => h('option', { value: v, selected: f.roundingMinutes === v }, `${v} min`)));
  const exportBtn = h('button.btn', { type: 'button', 'aria-haspopup': 'menu', onclick: (event) => menu(event.currentTarget,
    ['csv', 'xlsx', 'pdf'].map((format) => ({ label: `Export ${format.toUpperCase()}`, onclick: async () => {
      try { await download('POST', `${tt()}/profitability/report.${format}`, body()); } catch (e) { toastError(e); }
    } }))) }, 'Export');
  const holder = panel(() => post(`${tt()}/profitability/report`, body()), (report) => render(report, ui, holder));
  el.append(sectionHead('Profitability', 'Project and client revenue, known labour cost and margin. Admins only.', exportBtn),
    h('div.card.rp-filters', { role: 'group', 'aria-label': 'Profitability filters' },
      h('div.rp-row', period, from, h('span.muted', 'to'), to),
      h('div.rp-row.rp-multis', projects.el, clients.el, grouping, rounding, minutes)), holder);
  return () => holder.dispose();
}

function render(report, ui, holder) {
  const { rows, totals_by_currency: totals, hidden_groups_by_currency: hidden } = report;
  if (!rows.length) return h('div.card', 'No tracked time matches these filters.');
  const currencies = new Set(rows.map((r) => r.currency));
  const sorted = sortRows(rows, ui.sort.key, ui.sort.dir);
  const onSort = (key) => { ui.sort = { key, dir: ui.sort.key === key && ui.sort.dir === 'desc' ? 'asc' : 'desc' }; holder.replaceChildren(render(report, ui, holder)); };
  const th = (label, key, num = true) => sortTh(label, key, ui.sort, onSort, num);
  const amount = (v, cur) => v == null ? '—' : money(v, cur);
  const pm = (v) => v == null ? '—' : `${v}%`;
  const body = sorted.map((r) => {
    const bar = r.profit == null ? { widthPct: 0, negative: false } : barShare(r.profit, rows, 'profit');
    return h('tr', h('td', h('strong', r.name), r.client && h('div.small.muted', r.client),
      r.financials_hidden && h('div.small.muted', r.financials_hidden)),
      currencies.size > 1 && h('td', r.currency),
      h('td.num', amount(r.revenue, r.currency)), h('td.num', amount(r.labor_cost, r.currency)),
      h('td.num', { class: r.profit < 0 ? 'neg' : '' }, amount(r.profit, r.currency)),
      h('td.bar-cell', h('div.pbar', { 'aria-hidden': 'true' }, h('span', { class: bar.negative ? 'neg' : '', style: { width: `${bar.widthPct}%` } }))),
      h('td.num', { class: r.margin_pct < 0 ? 'neg' : '' }, pm(r.margin_pct)),
      h('td.num', String(r.hours)), h('td.num', String(r.billable_hours)),
      h('td.num', String(r.uncosted_hours)));
  });
  return h('div',
    ...[...currencies].map((cur) => {
      const t = totals[cur];
      const omitted = hidden[cur] || 0;
      return h('div', currencies.size > 1 && h('h3', cur),
        t && h('div.stat-grid', stat(money(t.revenue, cur), omitted ? 'Shown revenue' : 'Revenue'),
          stat(money(t.labor_cost, cur), omitted ? 'Shown known labour cost' : 'Known labour cost'),
          stat(money(t.profit, cur), omitted ? 'Shown profit upper bound' : t.cost_complete ? 'Profit' : 'Profit upper bound', t.profit < 0),
          stat(pm(t.margin_pct), 'Shown margin', t.margin_pct < 0)),
        omitted > 0 && infoNote(`${omitted} ${omitted === 1 ? 'row has' : 'rows have'} financial values hidden by workspace privacy or fewer than 3 people. Hidden values are excluded from shown totals.`),
        t && (t.uncosted_hours > 0 || t.unrated_hours > 0) && infoNote(
          `${t.uncosted_hours} h have no labour cost; ${t.unrated_hours} billable h have no rate. Financial results use known values only.`));
    }),
    h('div.card.flush', tableWrap(table([th(ui.grouping === 'projects' ? 'Project' : 'Client', 'name', false),
      currencies.size > 1 && h('th', { scope: 'col' }, 'Currency'), th('Revenue', 'revenue'), th('Labour cost', 'labor_cost'),
      th('Profit', 'profit'), h('th', { scope: 'col' }, h('span.sr-only', 'Profit bar')),
      th('Margin', 'margin_pct'), th('Hours', 'hours'), th('Billable hours', 'billable_hours'),
      th('Uncosted hours', 'uncosted_hours')].filter(Boolean), body, { caption: `Profitability by ${ui.grouping}` }))),
    infoNote(report.fixed_fee_note));
}
function stat(v, l, bad) { return h('div.stat', h('div.v', { class: bad ? 'neg' : '' }, v), h('div.l', l)); }
