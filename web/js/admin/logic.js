// Pure (DOM-free) logic for the admin section: request bodies, validation, sorting, formatting.
import { addDays, parseDayKey } from '../time.js';

const pad = (n) => String(n).padStart(2, '0');

// ------------------------------------------------------------------------------------ numbers
/** Parse an optional non-negative number typed into a field. '' -> null. Returns {value, error}. */
export function parseOptNumber(v, { min = 0, max = Infinity, label = 'Value', integer = false } = {}) {
  if (v === null || v === undefined) return { value: null };
  const s = String(v).trim().replace(',', '.');
  if (s === '') return { value: null };
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { value: null, error: `${label} must be a number` };
  const n = Number(s);
  if (integer && !Number.isInteger(n)) return { value: null, error: `${label} must be a whole number` };
  if (n < min) return { value: null, error: `${label} must be at least ${min}` };
  if (n > max) return { value: null, error: `${label} must be at most ${max}` };
  return { value: n };
}

export function hoursToSeconds(h) { return h === null || h === undefined ? null : Math.round(h * 3600); }
export function secondsToHours(s) { return s ? Math.round((s / 3600) * 100) / 100 : null; }

// ------------------------------------------------------------------------------------ colours
export const PALETTE = ['#2da608', '#0b83d9', '#d92b2b', '#c9806b', '#9e5bd9', '#e36a00', '#566614', '#06a893',
  '#ea4a8a', '#7a7a7a', '#d94182', '#465bb3'];

/** '#abc' -> '#aabbcc', '#AABBCC' -> '#aabbcc', anything else -> null. */
export function normalizeHex(s) {
  let t = String(s || '').trim().toLowerCase();
  if (!t) return null;
  if (t[0] !== '#') t = '#' + t;
  if (/^#[0-9a-f]{3}$/.test(t)) t = '#' + t.slice(1).split('').map((c) => c + c).join('');
  return /^#[0-9a-f]{6}$/.test(t) ? t : null;
}

// ------------------------------------------------------------------------------------ projects
/**
 * Build the request body for creating/editing a project from the form values.
 * f: {name, client_id, color, is_private, billable, estimated_hours, fixed_fee, template, template_id}
 * ctx: {mode: 'create'|'edit', editId, projects: existing projects (for duplicate-name check)}
 * -> {ok, errors: {field: msg}, body}
 */
export function buildProjectBody(f, ctx = {}) {
  const errors = {};
  const name = String(f.name || '').trim();
  if (!name) errors.name = 'Project name must not be empty';
  else if (name.length > 255) errors.name = 'Project name is too long (255 characters max)';
  const clientId = f.client_id === '' || f.client_id === null || f.client_id === undefined ? null : Number(f.client_id);
  if (!errors.name) {
    const dup = (ctx.projects || []).some((p) => p.id !== ctx.editId && !p.server_deleted_at
      && String(p.name).toLowerCase() === name.toLowerCase() && (p.client_id || null) === clientId);
    if (dup) errors.name = 'A project with this name already exists for this client';
  }
  let color = null;
  if (f.color) {
    color = normalizeHex(f.color);
    if (!color) errors.color = 'Colour must be a hex value like #0b83d9';
  }
  const est = parseOptNumber(f.estimated_hours, { label: 'Estimated hours', max: 100000 });
  if (est.error) errors.estimated_hours = est.error;
  const fee = parseOptNumber(f.fixed_fee, { label: 'Fixed fee', max: 1e9 });
  if (fee.error) errors.fixed_fee = fee.error;
  const body = {
    name, is_private: !!f.is_private, billable: !!f.billable,
    estimated_hours: est.value, fixed_fee: fee.value,
  };
  if (ctx.mode !== 'edit') body.client_id = clientId;
  if (color) body.color = color;
  if (f.template !== undefined) body.template = !!f.template;
  if (ctx.mode !== 'edit' && f.template_id) body.template_id = Number(f.template_id);
  return { ok: Object.keys(errors).length === 0, errors, body };
}

/** Estimate vs actual. Returns pct (uncapped, null without estimate), barPct (0-100), over, remaining hours. */
export function estimateProgress(trackedHours, estimatedHours) {
  const tracked = Number(trackedHours) || 0;
  const est = Number(estimatedHours) || 0;
  if (!est) return { hasEstimate: false, pct: null, barPct: 0, over: false, remaining: null, tracked };
  const pct = Math.round((tracked / est) * 1000) / 10;
  return {
    hasEstimate: true, pct, barPct: Math.max(0, Math.min(100, pct)), over: tracked > est,
    remaining: Math.round((est - tracked) * 100) / 100, tracked,
  };
}

/** Case-insensitive filter by project name and status ('active'|'archived'|'both'). */
export function filterProjects(projects, { q = '', status = 'active' } = {}) {
  const s = q.trim().toLowerCase();
  return projects.filter((p) => {
    if (p.server_deleted_at) return false;
    if (status === 'active' && p.active === false) return false;
    if (status === 'archived' && p.active !== false) return false;
    if (!s) return true;
    return String(p.name).toLowerCase().includes(s);
  });
}

// ------------------------------------------------------------------------------------ members & invites
export function buildMemberBody({ admin, active }) {
  return { ok: true, errors: {}, body: { role: admin ? 'admin' : 'user', inactive: !active } };
}

const EMAIL_RE = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/;
/** Split pasted text into emails. -> {valid: [...], invalid: [...]} (lower-cased, de-duplicated). */
export function parseEmails(text) {
  const valid = [], invalid = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    // accept "Name <a@b.co>" style leftovers
    const t = raw.replace(/^[<"']+|[>"']+$/g, '').trim().toLowerCase();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    (EMAIL_RE.test(t) ? valid : invalid).push(t);
  }
  return { valid, invalid };
}

export function buildInviteBody(emails, workspaceId, admin = false) {
  return { emails, workspaces: [{ workspace_id: workspaceId, admin: !!admin }] };
}

/** Link people should open to sign in (no email is ever sent). */
export function appLink(session, origin = '') {
  const base = String((session && session.web_base_url) || origin || '').replace(/\/+$/, '');
  return base ? `${base}/app/` : '/app/';
}

/** Names of the groups a user belongs to, derived from the groups list (the source of truth). */
export function groupsForUser(groups, uid) {
  return (groups || []).filter((g) => (g.users || []).some((u) => u.user_id === uid)).map((g) => g.name);
}

export function groupBody(name, userIds) {
  const n = String(name || '').trim();
  const errors = {};
  if (!n) errors.name = 'Group name must not be empty';
  return { ok: !errors.name, errors, body: { name: n, users: [...new Set(userIds.map(Number))] } };
}

// ------------------------------------------------------------------------------------ workspace
export const CURRENCIES = ['USD', 'EUR', 'GBP', 'INR', 'CAD', 'AUD', 'CHF', 'JPY', 'SEK', 'NOK', 'DKK', 'AED', 'SGD', 'BRL', 'MXN'];
export const ROUNDING_MINUTES = [0, 1, 5, 6, 10, 12, 15, 30, 60];

/** f: raw form values -> {ok, errors, body} for PUT /workspaces/{wid}. */
export function buildWorkspaceBody(f) {
  const errors = {};
  const name = String(f.name || '').trim();
  if (!name) errors.name = 'Workspace name must not be empty';
  const cur = String(f.default_currency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) errors.default_currency = 'Currency must be a 3-letter code such as USD';
  let lock = null;
  if (f.report_locked_at) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.report_locked_at) || Number.isNaN(Date.parse(f.report_locked_at))) {
      errors.report_locked_at = 'Lock date must be a valid date';
    } else lock = f.report_locked_at;
  }
  const rounding = Number(f.rounding);
  if (![-1, 0, 1].includes(rounding)) errors.rounding = 'Choose a rounding direction';
  const rm = parseOptNumber(f.rounding_minutes, { label: 'Rounding step', max: 1440, integer: true });
  if (rm.error) errors.rounding_minutes = rm.error;
  const body = {
    name, default_currency: cur, report_locked_at: lock,
    rounding, rounding_minutes: rm.value || 0,
  };
  for (const k of ['only_admins_see_team_dashboard', 'projects_billable_by_default', 'projects_private_by_default',
    'only_admins_may_create_projects', 'only_admins_may_create_tags', 'projects_enforce_billable', 'disable_approvals']) {
    body[k] = !!f[k];
  }
  return { ok: Object.keys(errors).length === 0, errors, body };
}

/** First day of the month containing key, as the suggested "lock everything before this" date. */
export function startOfMonthKey(key) { const { y, m } = parseDayKey(key); return `${y}-${pad(m)}-01`; }

// ------------------------------------------------------------------------------------ approvals
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function shortDay(key) {
  if (!key) return '';
  const { y, m, d } = parseDayKey(key.slice(0, 10));
  return `${d} ${MON[m - 1]} ${y}`;
}
export function weekLabel(start, end) {
  if (!start) return '';
  const s = parseDayKey(start.slice(0, 10));
  const e = parseDayKey((end || addDays(start.slice(0, 10), 6)).slice(0, 10));
  if (s.y === e.y) return `${s.d} ${MON[s.m - 1]} - ${e.d} ${MON[e.m - 1]} ${e.y}`;
  return `${shortDay(start)} - ${shortDay(end)}`;
}
export const TIMESHEET_STATUS = {
  submitted: { label: 'Waiting for approval', cls: 'badge-warn' },
  approved: { label: 'Approved', cls: 'badge-ok' },
  rejected: { label: 'Rejected', cls: 'badge-danger' },
};
export function timesheetStatus(s) { return TIMESHEET_STATUS[s] || { label: s || 'Unknown', cls: '' }; }
/** Rejecting needs an explanation so the member knows what to fix. */
export function validateReview(action, comment) {
  const c = String(comment || '').trim();
  if (action === 'reject' && !c) return { ok: false, error: 'Please add a comment so the person knows what to change' };
  return { ok: true, comment: c };
}

// ------------------------------------------------------------------------------------ alerts
/** f: {threshold_hours, frequency: '1'|'7', user_ids, group_ids} -> {ok, errors, body}. Mirrors the server rules. */
export function validateAlert(f) {
  const errors = {};
  const freq = Number(f.frequency);
  if (![1, 7].includes(freq)) errors.frequency = 'Choose daily or weekly';
  const t = parseOptNumber(f.threshold_hours, { label: 'Threshold', min: 0 });
  const max = freq === 7 ? 168 : 24;
  if (t.error) errors.threshold_hours = t.error;
  else if (t.value === null || t.value <= 0) errors.threshold_hours = 'Enter the number of hours (more than 0)';
  else if (t.value > max) errors.threshold_hours = `Threshold can be at most ${max} hours for a ${freq === 7 ? 'weekly' : 'daily'} alert`;
  return {
    ok: Object.keys(errors).length === 0, errors,
    body: { threshold_hours: t.value, frequency: freq, user_ids: (f.user_ids || []).map(Number), group_ids: (f.group_ids || []).map(Number) },
  };
}
export function describeAlert(a, memberName, groupName) {
  const who = [];
  for (const u of a.user_ids || []) who.push(memberName(u));
  for (const g of a.group_ids || []) who.push(`Group: ${groupName(g)}`);
  return {
    rule: `Under ${a.threshold_hours} h per ${Number(a.frequency) === 7 ? 'week' : 'day'}`,
    who: who.length ? who : ['Everyone'],
  };
}

// ------------------------------------------------------------------------------------ webhooks
/** Decide filters: all events or the ticked "entity:action" pairs. */
export function buildFilters(allEvents, selected) {
  if (allEvents) return [{ entity: '*', action: '*' }];
  return [...selected].map((s) => { const [entity, action] = s.split(':'); return { entity, action }; });
}
export function filtersToSelection(filters) {
  const all = !filters || !filters.length || filters.some((f) => f.entity === '*' && f.action === '*');
  return { all, selected: new Set(all ? [] : filters.map((f) => `${f.entity}:${f.action}`)) };
}
export function describeFilters(filters) {
  const { all, selected } = filtersToSelection(filters);
  if (all) return ['All events'];
  return [...selected].map((s) => s.replace(':', ' '));
}
/** f: {url_callback, description, enabled, allEvents, selected} -> {ok, errors, body}. */
export function validateWebhook(f) {
  const errors = {};
  const url = String(f.url_callback || '').trim();
  let parsed = null;
  try { parsed = new URL(url); } catch { /* invalid */ }
  if (!url) errors.url_callback = 'Enter the URL that should receive events';
  else if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname) errors.url_callback = 'The URL must start with https://';
  const filters = buildFilters(f.allEvents, f.selected || []);
  if (!filters.length) errors.event_filters = 'Pick at least one event, or choose all events';
  const description = String(f.description || '').trim();
  if (description.length > 255) errors.description = 'Description is too long (255 characters max)';
  return { ok: Object.keys(errors).length === 0, errors, body: { url_callback: url, description, event_filters: filters, enabled: !!f.enabled } };
}
export function pingLabel(status, error) {
  if (error) return { text: error, cls: 'badge-danger' };
  if (status === null || status === undefined) return { text: 'No response from the URL', cls: 'badge-danger' };
  if (status >= 200 && status < 300) return { text: `Delivered (HTTP ${status})`, cls: 'badge-ok' };
  return { text: `Receiver answered HTTP ${status}`, cls: 'badge-warn' };
}
export function randomHex(bytes = 16, rnd = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  return [...rnd(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------------------------ sorting & profitability
/** Stable sort by key accessor; null/undefined always last. dir: 'asc' | 'desc'. */
export function sortRows(rows, key, dir = 'asc', get = (r, k) => r[k]) {
  const m = dir === 'desc' ? -1 : 1;
  return rows.map((r, i) => [r, i]).sort((a, b) => {
    const x = get(a[0], key), y = get(b[0], key);
    const xn = x === null || x === undefined, yn = y === null || y === undefined;
    if (xn || yn) return xn && yn ? a[1] - b[1] : xn ? 1 : -1;
    let c;
    if (typeof x === 'string' || typeof y === 'string') c = String(x).localeCompare(String(y), undefined, { sensitivity: 'base' });
    else c = x - y;
    return c ? c * m : a[1] - b[1];
  }).map((p) => p[0]);
}

/** Date presets for profitability. today = 'YYYY-MM-DD'. -> {start, end} inclusive. */
export function presetRange(preset, today) {
  const { y, m } = parseDayKey(today);
  const first = (yy, mm) => `${yy}-${pad(mm)}-01`;
  const lastOf = (yy, mm) => addDays(first(mm === 12 ? yy + 1 : yy, mm === 12 ? 1 : mm + 1), -1);
  switch (preset) {
    case 'this_month': return { start: first(y, m), end: today };
    case 'last_month': { const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1; return { start: first(py, pm), end: lastOf(py, pm) }; }
    case 'last_30': return { start: addDays(today, -29), end: today };
    case 'last_90': return { start: addDays(today, -89), end: today };
    case 'this_year': return { start: `${y}-01-01`, end: today };
    case 'last_year': return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31` };
    default: return { start: first(y, m), end: today };
  }
}

export function profitTotals(rows) {
  const t = { revenue: 0, labor_cost: 0, profit: 0, hours: 0, billable_hours: 0 };
  for (const r of rows) {
    t.revenue += r.revenue || 0; t.labor_cost += r.labor_cost || 0; t.profit += r.profit || 0;
    t.hours += r.hours || 0; t.billable_hours += r.billable_hours || 0;
  }
  t.margin_pct = t.revenue ? Math.round((1000 * t.profit) / t.revenue) / 10 : null;
  t.revenue_per_hour = t.hours ? Math.round((100 * t.revenue) / t.hours) / 100 : null;
  for (const k of ['revenue', 'labor_cost', 'profit', 'hours', 'billable_hours']) t[k] = Math.round(t[k] * 100) / 100;
  return t;
}
/** Bar geometry for a value in a signed series: returns {widthPct, negative} relative to the largest magnitude. */
export function barShare(value, rows, key) {
  const max = Math.max(0, ...rows.map((r) => Math.abs(r[key] || 0)));
  if (!max || !value) return { widthPct: 0, negative: false };
  return { widthPct: Math.round((Math.abs(value) / max) * 1000) / 10, negative: value < 0 };
}

// ------------------------------------------------------------------------------------ reminders
export const REMINDER_STATE = {
  ok: { label: 'OK', cls: 'badge-ok' }, due: { label: 'Due', cls: 'badge-warn' },
  overdue: { label: 'Overdue', cls: 'badge-danger' }, on_leave: { label: 'On leave', cls: 'badge-accent' },
};
export function reminderBadge(s) { return REMINDER_STATE[s] || { label: s || '-', cls: '' }; }
export function reminderCounts(rows) {
  const c = { ok: 0, due: 0, overdue: 0, on_leave: 0 };
  for (const r of rows) if (r.state in c) c[r.state]++;
  return c;
}

// ------------------------------------------------------------------------------------ audit log
export const AUDIT_ENTITIES = ['time_entry', 'project', 'client', 'tag', 'task', 'group', 'workspace', 'workspace_user',
  'project_user', 'timesheet', 'alert', 'webhook', 'invitation'];
const ENTITY_LABEL = {
  time_entry: 'Time entry', project: 'Project', client: 'Client', tag: 'Tag', task: 'Task', group: 'Group', workspace: 'Workspace',
  workspace_user: 'Member', project_user: 'Project member', timesheet: 'Timesheet', alert: 'Alert', webhook: 'Webhook', invitation: 'Invitation',
};
export const entityLabel = (e) => ENTITY_LABEL[e] || String(e || '').replace(/_/g, ' ');
const NOISE = new Set(['at', 'updated_at', 'at_ts', 'created_ts']);

export function formatValue(v) {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'object') { const s = JSON.stringify(v); return s.length > 240 ? s.slice(0, 237) + '...' : s; }
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return String(v);
}
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Field-level changes between two records. -> [{field, before, after}] (display strings). */
export function diffRecords(before, after) {
  const out = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of [...keys].sort()) {
    if (NOISE.has(k)) continue;
    const b = before ? before[k] : undefined, a = after ? after[k] : undefined;
    if (before && after && same(a, b)) continue;
    out.push({ field: k, before: before ? formatValue(b) : '', after: after ? formatValue(a) : '' });
  }
  return out;
}

export function formatDateTime(iso, tz = 'UTC') {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

/** Readable row for an audit record {action, entity, entity_id, user_email, before, after, at}. */
export function formatAudit(r, tz = 'UTC', userName = () => null) {
  const rec = r.after || r.before || {};
  const title = rec.name || rec.description || rec.email || rec.url_callback || rec.threshold_hours || '';
  const verb = { created: 'Created', updated: 'Updated', deleted: 'Deleted' }[r.action] || r.action;
  const changes = diffRecords(r.before, r.after);
  return {
    id: r.id, time: formatDateTime(r.at, tz), who: userName(r.user_id) || r.user_email || (r.user_id ? String(r.user_id) : 'System'),
    action: r.action, verb, entity: entityLabel(r.entity), entityId: r.entity_id,
    title: title ? String(title) : '',
    summary: `${verb} ${entityLabel(r.entity).toLowerCase()}${title ? ` "${String(title).slice(0, 60)}"` : ''}`,
    changes, changeCount: changes.length,
  };
}

// ------------------------------------------------------------------------------------ CSV import
export const CSV_COLUMNS = ['User', 'Email', 'Client', 'Project', 'Task', 'Description', 'Billable', 'Start date', 'Start time',
  'End date', 'End time', 'Duration', 'Tags'];

export function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** Sample CSV with two rows dated relative to `today` ('YYYY-MM-DD'). */
export function csvTemplate(today = '2026-01-05', email = 'person@example.com', name = 'Person Name') {
  const d1 = addDays(today, -2), d2 = addDays(today, -1);
  const rows = [
    [name, email, 'Acme Apps', 'Website redesign', '', 'Homepage wireframes', 'Yes', d1, '09:00:00', d1, '11:30:00', '02:30:00', 'design, review'],
    [name, email, '', 'Internal', '', 'Team meeting', 'No', d2, '14:00:00', d2, '14:45:00', '00:45:00', 'meeting'],
  ];
  return [CSV_COLUMNS, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n') + '\n';
}
/** Parse one CSV line (quotes supported). */
export function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
/** Check the header row before sending. -> {ok, problems: [msg], columns} */
export function checkCsvHeader(text) {
  const clean = String(text || '').replace(/^﻿/, '');
  const first = clean.split(/\r?\n/).find((l) => l.trim() !== '');
  if (!first) return { ok: false, problems: ['The file is empty'], columns: [] };
  const columns = parseCsvLine(first).map((c) => c.trim());
  const has = (c) => columns.includes(c);
  const problems = [];
  for (const c of ['Start date', 'Start time']) if (!has(c)) problems.push(`Missing required column "${c}"`);
  if (!(has('End date') && has('End time')) && !has('Duration')) problems.push('Add either "End date" and "End time", or a "Duration" column');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2 && !problems.length) problems.push('The file has a header but no rows');
  return { ok: problems.length === 0, problems, columns, rows: Math.max(0, lines.length - 1) };
}
