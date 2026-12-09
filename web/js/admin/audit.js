// Audit log viewer.
import { h, icon } from '../ui.js';
import { state } from '../state.js';
import { get } from '../api.js';
import { sectionHead, field, select, table, tableWrap, badge, panel, tt, emptyState, loadWorkspaceUsers, nameOfUser, infoNote } from './common.js';
import { AUDIT_ENTITIES, entityLabel, formatAudit } from './logic.js';

export async function mount(el) {
  let users = [];
  try { users = await loadWorkspaceUsers(); } catch { /* ignore */ }
  const ui = { entity: '', user: '', limit: '200', entity_id: '' };
  const holder = panel(() => get(`${tt()}/audit_log`, { entity: ui.entity, user_id: ui.user, limit: ui.limit, entity_id: ui.entity_id }), (rows) => render(rows, users));
  const reload = () => holder.reload();
  const ent = select([['', 'All entities'], ...AUDIT_ENTITIES.map((e) => [e, entityLabel(e)])], '', { 'aria-label': 'Entity', onchange: (e) => { ui.entity = e.target.value; reload(); } });
  const usr = select([['', 'Everyone'], ...users.map((u) => [u.uid, u.name || u.email])], '', { 'aria-label': 'User', onchange: (e) => { ui.user = e.target.value; reload(); } });
  const lim = select([['50', '50'], ['200', '200'], ['500', '500'], ['1000', '1000']], '200', { 'aria-label': 'Rows', onchange: (e) => { ui.limit = e.target.value; reload(); } });
  const eid = h('input.input', { type: 'text', inputmode: 'numeric', placeholder: 'Any id', 'aria-label': 'Entity id', onchange: (e) => { ui.entity_id = e.target.value.replace(/\D/g, ''); reload(); } });
  el.append(sectionHead('Audit log', 'Every change made in the workspace, newest first. Records are kept for one year.'),
    h('div.card.toolbar', h('div.form-grid.compact', field('Entity', ent), field('Changed by', usr), field('Entity id', eid), field('Show', lim))), holder);
  return () => holder.dispose();
}

function render(rows, users) {
  if (!rows.length) return h('div.card', emptyState('No matching records', 'Nothing was changed with these filters in the last year.'));
  const name = (uid) => (uid ? nameOfUser(users, uid) : null);
  const body = [];
  for (const r of rows) {
    const f = formatAudit(r, state.tz, (u) => { const n = name(u); return n === String(u) ? null : n; });
    const detail = h('tr.audit-detail', { hidden: true }, h('td', { colspan: 6 }, diffTable(f)));
    const btn = h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-expanded': 'false', 'aria-label': `Show changes for ${f.summary}`, onclick: () => {
      const open = detail.hidden; detail.hidden = !open; btn.setAttribute('aria-expanded', String(open)); btn.firstChild.style.transform = open ? 'rotate(180deg)' : '';
    } }, icon('chevD', 14), `${f.changeCount}`);
    body.push(h('tr', h('td.small.nowrap', f.time), h('td', f.who),
      h('td', badge(f.verb, f.action === 'deleted' ? 'badge-danger' : f.action === 'created' ? 'badge-ok' : 'badge-accent')),
      h('td', f.entity, f.title && h('div.small.muted.trunc', f.title)), h('td.mono.small', f.entityId == null ? '-' : String(f.entityId)), h('td.actions', btn)), detail);
  }
  return h('div', h('div.card.flush', tableWrap(table(['Time', 'Who', 'Action', 'Entity', 'Id', h('th', { scope: 'col' }, 'Changes')], body, { caption: 'Audit log' }))),
    h('p.hint', `${rows.length} record${rows.length === 1 ? '' : 's'} shown. Times are in ${state.tz}.`));
}

function diffTable(f) {
  if (!f.changes.length) return h('p.muted.pad', 'No field changes recorded.');
  const created = f.action === 'created', deleted = f.action === 'deleted';
  return tableWrap(h('table.table.diff', h('thead', h('tr', h('th', 'Field'), !created && h('th', 'Before'), !deleted && h('th', 'After'))),
    h('tbody', f.changes.map((c) => h('tr', h('td.mono.small', c.field), !created && h('td.diff-before.small', c.before), !deleted && h('td.diff-after.small', c.after))))));
}
