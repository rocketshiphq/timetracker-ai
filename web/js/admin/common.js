// Shared DOM helpers for the admin sections.
import { h, openDialog, toastError, spinner, emptyState, icon, copyText } from '../ui.js';
import { state, loadMeta, loadMembers } from '../state.js';
import { get } from '../api.js';

export const base = () => `/api/v9/workspaces/${state.wid}`;
export const tt = () => `/tt/v1/workspaces/${state.wid}`;
export const currency = () => (state.wsInfo && state.wsInfo.default_currency) || 'USD';

/** Section header: title, optional description, and right-aligned actions. */
export function sectionHead(title, desc, ...actions) {
  return h('div.page-head.admin-head', h('div', h('h2', title), desc && h('p.muted.admin-desc', desc)), h('div.row', actions));
}

/** Labelled control. input may be any element; hint and error text optional. */
export function field(label, input, hint, id) {
  const lab = h('label.field', h('span.label', label), input);
  if (hint) lab.append(h('span.hint', hint));
  const err = h('span.err-text', { role: 'alert', hidden: true });
  lab.append(err);
  lab.setError = (msg) => { err.textContent = msg || ''; err.hidden = !msg; input.setAttribute?.('aria-invalid', msg ? 'true' : 'false'); };
  return lab;
}
export const textInput = (value = '', attrs = {}) => h('input.input', { type: 'text', value: value ?? '', ...attrs });
export const numInput = (value, attrs = {}) => h('input.input', { type: 'text', inputmode: 'decimal', value: value ?? '', ...attrs });
export function checkbox(label, checked, attrs = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, ...attrs });
  const el = h('label.check', input, h('span', label));
  el.input = input;
  return el;
}
export function select(options, value, attrs = {}) {
  const s = h('select.input', attrs, options.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value) }, l)));
  s.value = String(value ?? '');
  return s;
}

/** Apply {field: message} errors to a map of field wrappers. Returns true when none. */
export function showErrors(fields, errors) {
  for (const [k, f] of Object.entries(fields)) f.setError && f.setError(errors[k]);
  const first = Object.keys(errors).find((k) => fields[k]);
  if (first) fields[first].querySelector('input,select,textarea')?.focus();
  return Object.keys(errors).length === 0;
}

export class FormError extends Error {}

/**
 * Dialog with a form. onSubmit() may throw (FormError or ApiError); the message is shown inline and the
 * dialog stays open. Resolves with onSubmit's return value (or true) on success, undefined when dismissed.
 */
export function formDialog({ title, body, submitLabel = 'Save', wide = false, danger = false, onSubmit }) {
  const err = h('div.err-text.form-error', { role: 'alert', hidden: true });
  let closeFn = null, busy = false;
  const run = async () => {
    if (busy) return;
    busy = true; err.hidden = true;
    try {
      const r = await onSubmit();
      closeFn(r === undefined ? true : r);
    } catch (e) {
      if (!(e instanceof FormError)) console.warn(e);
      err.textContent = e && e.message ? e.message : String(e);
      err.hidden = false;
    } finally { busy = false; }
  };
  return openDialog({
    title, wide, body: h('div', body, err),
    actions: [{ label: 'Cancel', value: undefined }, { label: submitLabel, value: 'ok', primary: !danger, danger, validate: () => { run(); return false; } }],
    onOpen: (dlg, close) => {
      closeFn = close;
      dlg.addEventListener('keydown', (e) => {
        if (e.defaultPrevented || e.target.closest?.('.popover')) return;
        if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && !e.isComposing) { e.preventDefault(); run(); }
      });
    },
  });
}

export function tableWrap(table) { return h('div.table-wrap', table); }
export function table(headers, rows, { cls = '', caption } = {}) {
  return h('table.table', { class: cls }, caption && h('caption.sr-only', caption),
    h('thead', h('tr', headers.map((x) => (typeof x === 'string' ? h('th', { scope: 'col' }, x) : x)))),
    h('tbody', rows));
}
/** Sortable header cell. state: {key, dir}; onSort(key). */
export function sortTh(label, key, st, onSort, num = false) {
  const active = st.key === key;
  return h('th', { scope: 'col', class: num ? 'num' : '', 'aria-sort': active ? (st.dir === 'asc' ? 'ascending' : 'descending') : 'none' },
    h('button.th-sort', { type: 'button', onclick: () => onSort(key) }, label, h('span.sort-mark', { 'aria-hidden': 'true' }, active ? (st.dir === 'asc' ? ' ▲' : ' ▼') : '')));
}

export function badge(text, cls = '') { return h('span.badge', { class: cls }, text); }

/** A box that renders loading / error / content and supports reload. */
export function panel(load, render, { empty } = {}) {
  const el = h('div.admin-panel', { 'aria-live': 'polite' });
  let alive = true;
  const reload = async (quiet = false) => {
    if (!quiet) el.replaceChildren(spinner());
    try {
      const data = await load();
      if (!alive) return;
      el.replaceChildren(render(data, reload));
    } catch (e) {
      if (!alive) return;
      el.replaceChildren(h('div.card.error-card', { role: 'alert' }, e.message || String(e), ' ',
        h('button.btn.btn-sm', { type: 'button', onclick: () => reload() }, 'Retry')));
    }
  };
  el.reload = reload;
  el.dispose = () => { alive = false; };
  reload();
  return el;
}

/** Refresh the shared caches used by the timer pickers etc. */
export async function refreshShared({ members = false } = {}) {
  try { await loadMeta(); if (members) await loadMembers(); } catch (e) { toastError(e); }
}

let wsPromise = null;
/** Current workspace settings (cached per mount via reload). */
export async function loadWorkspaceInfo(force = false) {
  if (!wsPromise || force) wsPromise = get(base()).then((w) => { state.wsInfo = w; return w; }).catch((e) => { wsPromise = null; throw e; });
  return wsPromise;
}

/** Workspace users with names: [{uid, id (membership id), name, email, admin, active, ...}] */
export const loadWorkspaceUsers = () => get(`${base()}/workspace_users`);

export const nameOfUser = (users, uid) => { const u = (users || []).find((x) => x.uid === uid || x.id === uid); return u ? (u.name || u.fullname || u.email) : String(uid); };

export function copyButton(text, label = 'Copy') {
  return h('button.btn.btn-sm', { type: 'button', onclick: () => copyText(text) }, icon('copy', 14), label);
}

export function infoNote(...children) { return h('div.admin-note', { role: 'note' }, ...children); }
export { emptyState };

/** Horizontal bar list (CSS based). items: [{label, value, text, marker?}] */
export function hbars(items, { max, color = 'var(--chart-1)' } = {}) {
  const m = max || Math.max(0.0001, ...items.map((i) => i.value));
  return h('ul.hbars', items.map((i) => h('li',
    h('span.hb-label', { title: i.label }, i.label),
    h('span.hb-track', h('span.hb-fill', { style: { width: `${Math.min(100, (i.value / m) * 100)}%`, background: i.color || color } }),
      i.marker != null && h('span.hb-marker', { style: { left: `${Math.min(100, (i.marker / m) * 100)}%` }, title: `Estimate ${i.marker} h` })),
    h('span.hb-val.num', i.text))));
}

/** Column chart in SVG. items: [{label, value}] */
export function columnChart(items, { height = 140, color = 'var(--chart-1)', fmt = (v) => String(v) } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const w = Math.max(items.length * 44, 240), padB = 28, padT = 16;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${height}`);
  svg.setAttribute('class', 'colchart');
  svg.style.width = `${w}px`;
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Hours per week: ' + items.map((i) => `${i.label} ${fmt(i.value)}`).join(', '));
  const max = Math.max(0.0001, ...items.map((i) => i.value));
  const bw = 26, step = w / items.length;
  items.forEach((it, i) => {
    const bh = ((height - padB - padT) * it.value) / max;
    const x = i * step + (step - bw) / 2, y = height - padB - bh;
    const r = document.createElementNS(ns, 'rect');
    for (const [k, v] of Object.entries({ x, y, width: bw, height: Math.max(bh, it.value ? 1 : 0), rx: 3, fill: color })) r.setAttribute(k, v);
    const t = document.createElementNS(ns, 'title'); t.textContent = `${it.label}: ${fmt(it.value)}`; r.append(t);
    const v = document.createElementNS(ns, 'text');
    for (const [k, val] of Object.entries({ x: x + bw / 2, y: y - 4, 'text-anchor': 'middle', class: 'cc-val' })) v.setAttribute(k, val);
    v.textContent = fmt(it.value);
    const l = document.createElementNS(ns, 'text');
    for (const [k, val] of Object.entries({ x: x + bw / 2, y: height - 10, 'text-anchor': 'middle', class: 'cc-lab' })) l.setAttribute(k, val);
    l.textContent = it.label;
    svg.append(r, v, l);
  });
  return h('div.colchart-wrap', svg);
}
