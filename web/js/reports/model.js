// Report filter model: URL <-> filters <-> request bodies, and response -> table rows (pure).
import { addDays } from '../time.js';
import { PERIOD_IDS, resolvePeriod, validRange, weekWindow, isDayKey } from './ranges.js';
import { roundPercents } from './charts.js';

export const GROUPINGS = ['projects', 'users', 'clients', 'tasks', 'tags'];
export const SUB_GROUPINGS = ['projects', 'users', 'clients', 'tasks', 'tags', 'time_entries'];
export const STACK_DIMENSIONS = ['projects', 'clients', 'tasks', 'users'];
export const MAX_ADVANCED_RULES = 20;
export const ORDERS = ['date', 'duration', 'description', 'user'];

export function emptyFilters(today, firstDow = 1) {
  const r = resolvePeriod('this_week', today, firstDow);
  return {
    period: 'this_week', from: r.from, to: r.to,
    users: [], groups: [], projects: [], clients: [], tasks: [], tags: [],
    billable: 'all', q: '', advanced: null,
    rounding: '', roundingMinutes: 15, weeklyGroup: 'users', weeklySub: 'projects', duration: 'improved',
    grouping: 'projects', sub: '', slice: '', stack: 'none', similar: false, order: 'date', dir: 'asc',
  };
}

const idList = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number) : []);
function advancedConfig(config) {
  if (!['all', 'any'].includes(config?.match) || !Array.isArray(config.rules) ||
      config.rules.length < 1 || config.rules.length > MAX_ADVANCED_RULES) return null;
  const valid = config.rules.every((rule) => {
    const { field, op, value } = rule || {};
    if (field === 'description') return ['contains', 'not_contains'].includes(op) &&
      typeof value === 'string' && value.trim().length > 0 && Array.from(value.trim()).length <= 200;
    if (!['is', 'is_not'].includes(op)) return false;
    if (field === 'billable') return typeof value === 'boolean';
    return GROUPINGS.includes(field) && Number.isSafeInteger(value) && value >= 0 && (field !== 'users' || value > 0);
  });
  return valid ? config : null;
}

function parseAdvanced(value) {
  if (!value) return null;
  try { return advancedConfig(JSON.parse(value)); } catch { return null; }
}

const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);

/** Parse URLSearchParams (or a query string) into filters; unknown / invalid values fall back to defaults. */
export function parseFilters(query, today, firstDow = 1) {
  const q = query instanceof URLSearchParams ? query : new URLSearchParams(query || '');
  const f = emptyFilters(today, firstDow);
  const period = q.get('period');
  if (period && PERIOD_IDS.includes(period) && period !== 'custom') {
    f.period = period;
    Object.assign(f, resolvePeriod(period, today, firstDow));
  } else if (validRange(q.get('from'), q.get('to'))) {
    f.period = 'custom'; f.from = q.get('from'); f.to = q.get('to');
  }
  f.users = idList(q.get('users'));
  f.groups = idList(q.get('groups'));
  f.projects = idList(q.get('projects'));
  f.clients = idList(q.get('clients'));
  f.tasks = idList(q.get('tasks'));
  f.tags = idList(q.get('tags'));
  f.rounding = pick(q.get('rounding'), ['-1', '0', '1'], '');
  f.roundingMinutes = pick(Number(q.get('rounding_minutes')), [1, 5, 6, 10, 15, 30, 60], 15);
  f.weeklyGroup = pick(q.get('weekly_group'), ['users', 'projects'], 'users');
  f.weeklySub = pick(q.get('weekly_sub'), ['users', 'projects', ''], f.weeklyGroup === 'users' ? 'projects' : 'users');
  if (f.weeklySub === f.weeklyGroup) f.weeklySub = '';
  f.duration = pick(q.get('duration'), ['improved', 'decimal'], 'improved');
  f.billable = pick(q.get('billable'), ['all', 'yes', 'no'], 'all');
  f.q = (q.get('q') || '').slice(0, 200);
  f.advanced = parseAdvanced(q.get('advanced'));
  f.grouping = pick(q.get('group'), GROUPINGS, 'projects');
  f.sub = pick(q.get('sub'), SUB_GROUPINGS, '');
  f.slice = pick(q.get('slice'), GROUPINGS, '');
  f.stack = pick(q.get('stack'), ['none', ...STACK_DIMENSIONS], 'none');
  f.similar = q.get('similar') === '1';
  f.order = pick(q.get('order'), ORDERS, 'date');
  f.dir = pick(q.get('dir'), ['asc', 'desc'], 'asc');
  return f;
}

/** Filters -> query string (no leading '?'). Presets are stored as `period`, custom ranges as from/to. */
export function filtersToQuery(f) {
  const q = new URLSearchParams();
  if (f.period && f.period !== 'custom') q.set('period', f.period);
  else { q.set('from', f.from); q.set('to', f.to); }
  for (const [k, key] of [['users', 'users'], ['groups', 'groups'], ['projects', 'projects'], ['clients', 'clients'], ['tasks', 'tasks'], ['tags', 'tags']]) {
    if (f[k].length) q.set(key, f[k].join(','));
  }
  if (f.rounding !== '') { q.set('rounding', f.rounding); q.set('rounding_minutes', f.roundingMinutes); }
  if (f.weeklyGroup !== 'users') q.set('weekly_group', f.weeklyGroup);
  if (f.weeklySub !== 'projects') q.set('weekly_sub', f.weeklySub);
  if (f.duration !== 'improved') q.set('duration', f.duration);
  if (f.billable !== 'all') q.set('billable', f.billable);
  if (f.q) q.set('q', f.q);
  if (f.grouping !== 'projects') q.set('group', f.grouping);
  if (f.sub) q.set('sub', f.sub);
  if (f.slice) q.set('slice', f.slice);
  if (STACK_DIMENSIONS.includes(f.stack)) q.set('stack', f.stack);
  if (f.advanced) q.set('advanced', JSON.stringify(f.advanced));
  if (f.similar) q.set('similar', '1');
  if (f.order !== 'date') q.set('order', f.order);
  if (f.dir !== 'asc') q.set('dir', f.dir);
  return q.toString();
}

/** Server filter fields shared by every report kind. */
export function filterBody(f) {
  const b = { start_date: f.from, end_date: f.to };
  if (f.users.length) b.user_ids = [...f.users];
  if (f.groups.length) b.group_ids = [...f.groups];
  if (f.projects.length) b.project_ids = f.projects.map((p) => (p === 0 ? null : p));
  if (f.clients.length) b.client_ids = [...f.clients];
  if (f.tasks.length) b.task_ids = f.tasks.map((t) => (t === 0 ? null : t));
  if (f.rounding !== '') { b.rounding = Number(f.rounding); b.rounding_minutes = f.roundingMinutes; }
  if (f.tags.length) b.tag_ids = f.tags.map((t) => (t === 0 ? null : t));
  if (f.billable === 'yes') b.billable = true;
  if (f.billable === 'no') b.billable = false;
  if (f.q.trim()) b.description = f.q.trim();
  if (f.advanced) b.advanced_filters = f.advanced;
  return b;
}

/**
 * Request body for a report kind: 'summary' | 'search' | 'weekly'.
 * opts: {pageSize, firstId, firstRow, firstDow}
 */
export function buildBody(f, kind, opts = {}) {
  const b = filterBody(f);
  if (kind === 'summary') {
    b.grouping = f.grouping;
    if (STACK_DIMENSIONS.includes(f.stack)) b.stack_by = f.stack;
    if (f.sub && f.sub !== f.grouping) b.sub_grouping = f.sub;
  } else if (kind === 'search') {
    if (f.similar) b.grouped = true;
    b.order_by = f.order; b.order_dir = f.dir;
    if (opts.pageSize) b.page_size = opts.pageSize;
    if (opts.firstId) b.first_id = opts.firstId;
    if (opts.firstRow) b.first_row_number = opts.firstRow;
  } else if (kind === 'weekly') {
    const w = weekWindow(f.from, opts.firstDow ?? 1);
    b.start_date = w.from; b.end_date = w.to;
    b.grouping = f.weeklyGroup; b.sub_grouping = f.weeklySub;
    b.duration_format = f.duration;
  }
  return b;
}

/** Parameters stored in a saved report. `relative` keeps a preset period instead of fixed dates. */
export function paramsFromFilters(f, kind, { relative = false, firstDow = 1 } = {}) {
  const p = buildBody(f, kind, { firstDow });
  if (kind === 'summary') {
    if (f.slice) p.slice_by = f.slice;
    if (f.stack === 'none') p.stack = 'none';
  }
  if (relative && f.period !== 'custom') p.period = f.period;
  return p;
}

/** Saved params -> filters (inverse of paramsFromFilters). */
export function filtersFromParams(params, kind, today, firstDow = 1) {
  const f = emptyFilters(today, firstDow);
  const p = params || {};
  if (p.period && PERIOD_IDS.includes(p.period) && p.period !== 'custom') {
    f.period = p.period; Object.assign(f, resolvePeriod(p.period, today, firstDow));
  } else if (validRange(p.start_date, p.end_date)) {
    f.period = 'custom'; f.from = p.start_date; f.to = p.end_date;
  }
  const ids = (a) => (Array.isArray(a) ? a.map((x) => (x == null ? 0 : Number(x))) : []);
  f.users = ids(p.user_ids); f.groups = ids(p.group_ids); f.projects = ids(p.project_ids);
  f.clients = ids(p.client_ids); f.tasks = ids(p.task_ids); f.tags = ids(p.tag_ids);
  f.billable = p.billable === true ? 'yes' : p.billable === false ? 'no' : 'all';
  f.q = p.description || '';
  f.advanced = advancedConfig(p.advanced_filters);
  f.rounding = p.rounding == null ? '' : pick(String(p.rounding), ['-1', '0', '1'], '');
  f.roundingMinutes = pick(Number(p.rounding_minutes), [1, 5, 6, 10, 15, 30, 60], 15);
  if (kind === 'weekly') {
    f.weeklyGroup = pick(p.grouping, ['users', 'projects'], 'users');
    f.weeklySub = pick(p.sub_grouping, ['users', 'projects', ''], f.weeklyGroup === 'users' ? 'projects' : 'users');
    if (f.weeklySub === f.weeklyGroup) f.weeklySub = '';
    f.duration = pick(p.duration_format, ['improved', 'decimal'], 'improved');
  }
  if (kind === 'summary') {
    f.grouping = pick(p.grouping, GROUPINGS, 'projects');
    f.sub = pick(p.sub_grouping, SUB_GROUPINGS, '');
    f.slice = pick(p.slice_by, GROUPINGS, '');
    f.stack = pick(p.stack_by || p.stack, ['none', ...STACK_DIMENSIONS], 'none');
  }
  if (kind === 'search') { f.similar = !!p.grouped; f.order = pick(p.order_by, ORDERS, 'date'); f.dir = pick(p.order_dir, ['asc', 'desc'], 'asc'); }
  return f;
}

export const TAB_FOR_KIND = { summary: 'summary', search: 'detailed', weekly: 'weekly' };
export const KIND_FOR_TAB = { summary: 'summary', detailed: 'search', weekly: 'weekly' };

// ------------------------------------------------------------------------------ responses -> rows
const NONE_LABEL = { projects: 'Without project', users: 'Unknown user', clients: 'Without client', tasks: 'Without task', tags: 'Without tag', time_entries: '(no description)' };
export const noneLabel = (by) => NONE_LABEL[by] || '(none)';

/**
 * Convert a summary response into display rows.
 * res: {groups:[{id, project_hex_color, sub_groups:[{id,title,seconds,billable_seconds,rates:[{billable_seconds,hourly_rate_in_cents,currency}]}]}]}
 * lookup: {name(by, id) -> string|null, color(by, id, index, hex) -> string}
 * Returns {groups, totalSeconds, billableSeconds, amount: {cents, currency, mixed}|null}.
 */
export function summaryRows(res, grouping, subGrouping, lookup) {
  const groups = [];
  let total = 0, billable = 0, cents = 0, currency = null, mixed = false;
  for (const g of (res && res.groups) || []) {
    const subs = (g.sub_groups || []).map((s) => {
      const bill = s.billable_seconds ?? (s.rates || []).reduce((a, r) => a + (r.billable_seconds || 0), 0);
      const amt = (s.rates || []).reduce((a, r) => a + Math.round((r.billable_seconds || 0) * (r.hourly_rate_in_cents || 0) / 3600), 0);
      for (const r of s.rates || []) {
        if (!(r.hourly_rate_in_cents > 0)) continue;
        if (currency && r.currency && r.currency !== currency) mixed = true;
        currency = currency || r.currency || null;
      }
      const sid = s.id == null ? null : s.id;
      const label = s.title || lookup.name(subGrouping, sid) || noneLabel(subGrouping);
      return { id: sid, label, seconds: s.seconds || 0, billableSeconds: bill, cents: amt };
    });
    subs.sort((a, b) => b.seconds - a.seconds);
    const seconds = subs.reduce((a, s) => a + s.seconds, 0);
    const bs = subs.reduce((a, s) => a + s.billableSeconds, 0);
    const ac = subs.reduce((a, s) => a + s.cents, 0);
    total += seconds; billable += bs; cents += ac;
    const id = g.id == null ? null : g.id;
    groups.push({ id, name: lookup.name(grouping, id) || noneLabel(grouping), seconds, billableSeconds: bs, cents: ac, subs, hex: g.project_hex_color || null });
  }
  groups.sort((a, b) => b.seconds - a.seconds);
  const pcts = roundPercents(groups.map((g) => g.seconds));
  groups.forEach((g, i) => { g.pct = pcts[i]; g.color = lookup.color(grouping, g.id, i, g.hex); });
  return { groups, totalSeconds: total, billableSeconds: billable, amount: cents > 0 ? { cents, currency: currency || 'USD', mixed } : null };
}

/** Sum seconds per local day from search rows (each row has time_entries with ISO local `start`). */
export function aggregateByDay(rows) {
  const m = new Map();
  for (const r of rows) for (const t of r.time_entries || []) {
    const d = String(t.start).slice(0, 10);
    m.set(d, (m.get(d) || 0) + (t.seconds || 0));
  }
  return m;
}

export const MAX_DAILY_BARS = 62;

/**
 * Continuous series between from..to. Up to 62 days -> one bar per day; longer ranges -> one bar per month.
 * byDay: Map|object date -> seconds. Returns [{key, from, to, seconds, kind}]
 */
export function bucketSeries(byDay, from, to) {
  const get = byDay instanceof Map ? (k) => byDay.get(k) || 0 : (k) => byDay[k] || 0;
  const out = [];
  if (!isDayKey(from) || !isDayKey(to) || from > to) return out;
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) n++;
  if (n <= MAX_DAILY_BARS) {
    for (let d = from; d <= to; d = addDays(d, 1)) out.push({ key: d, from: d, to: d, seconds: get(d), kind: 'day' });
    return out;
  }
  const months = new Map();
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const k = d.slice(0, 7);
    if (!months.has(k)) months.set(k, { key: k, from: d, to: d, seconds: 0, kind: 'month' });
    const b = months.get(k); b.to = d; b.seconds += get(d);
  }
  return [...months.values()];
}

/** Rank categories across the report and combine the tail consistently across time buckets. */
export function stackSeries(byDay, buckets, limit = 7) {
  const totals = new Map();
  for (const segments of Object.values(byDay)) {
    for (const { id, seconds } of segments) totals.set(id, (totals.get(id) || 0) + seconds);
  }
  const ids = [...totals.keys()].filter((id) => totals.get(id) > 0)
    .sort((a, b) => totals.get(b) - totals.get(a) || (a ?? -1) - (b ?? -1));
  const visible = ids.slice(0, limit);
  if (ids.length > limit) visible.push('other');
  const indexes = new Map(visible.map((id, i) => [id, i]));
  return {
    ids: visible,
    buckets: buckets.map(({ from, to }) => {
      const counts = visible.map(() => 0);
      for (let day = from; day <= to; day = addDays(day, 1)) {
        for (const { id, seconds } of byDay[day] || []) {
          const i = indexes.get(id) ?? indexes.get('other');
          if (i != null) counts[i] += seconds;
        }
      }
      return counts;
    }),
  };
}

/** Sum per-day totals from the dashboard response `by_day`. */
export function dayMapFromDashboard(byDay) {
  return new Map((byDay || []).map((x) => [x.date, x.seconds]));
}


/** Billable and total series share identical day/month buckets, including empty days. */
export function billableSeries(rows, from, to) {
  const totals = bucketSeries(aggregateByDay(rows), from, to);
  const bills = bucketSeries(aggregateByDay(rows.filter((r) => r.billable)), from, to);
  return totals.map((item, i) => ({ ...item, billableSeconds: bills[i].seconds }));
}

/** A grouped row can only expose editing/selection to its owner or a workspace admin. */
export function editableReportIds(row, { admin = false, userId } = {}) {
  if (!admin && row.user_id !== userId) return [];
  return [...new Set((row.time_entries || []).map((entry) => entry.id).filter((id) => Number.isSafeInteger(id) && id > 0))];
}
