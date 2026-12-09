// Groups: CRUD with a multi-checkbox member picker.
import { h, toast, toastError, confirmDialog, icon } from '../ui.js';
import { get, post, put, del } from '../api.js';
import { sectionHead, field, textInput, formDialog, FormError, table, tableWrap, panel, base, showErrors, emptyState, badge } from './common.js';
import { groupBody } from './logic.js';

export async function mount(el) {
  const list = panel(() => Promise.all([get(`${base()}/groups`), get(`${base()}/workspace_users`)]),
    ([groups, users], reload) => render(groups, users, reload));
  el.append(sectionHead('Groups', 'Groups collect people so tracking alerts and reports can target a team.',
    h('button.btn.btn-primary', { type: 'button', onclick: async () => { const users = await get(`${base()}/workspace_users`).catch(() => []); groupDialog(null, users, () => list.reload(true)); } }, icon('plus', 14), 'New group')), list);
  return () => list.dispose();
}

function render(groups, users, reload) {
  if (!groups.length) return h('div.card', emptyState('No groups yet', 'Create a group, for example "Creative" or "India team".'));
  const byUid = new Map(users.map((u) => [u.uid, u]));
  const rows = [...groups].sort((a, b) => a.name.localeCompare(b.name)).map((g) => {
    const members = (g.users || []).map((u) => byUid.get(u.user_id)).filter(Boolean);
    return h('tr', h('td', h('strong', g.name)), h('td.num', String(members.length)),
      h('td', members.length ? members.map((m) => h('span.chip', m.name || m.email)) : h('span.muted', 'No members')),
      h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: () => groupDialog(g, users, reload) }, icon('edit', 14), 'Edit'),
        h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete group ${g.name}`, onclick: () => remove(g, reload) }, icon('trash', 14), 'Delete')));
  });
  return h('div.card.flush', tableWrap(table(['Group', 'People', 'Members', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Groups' })));
}

async function remove(g, reload) {
  if (!(await confirmDialog(`Delete the group "${g.name}"? People stay in the workspace, but alerts that target only this group will no longer apply to them.`,
    { title: 'Delete group', confirmLabel: 'Delete group', danger: true }))) return;
  try { await del(`${base()}/groups/${g.id}`); toast('Group deleted'); reload(true); } catch (e) { toastError(e); }
}

function groupDialog(g, users, reload) {
  const name = textInput(g ? g.name : '', { 'aria-label': 'Group name', maxlength: 100 });
  const fName = field('Group name', name);
  const chosen = new Set((g ? g.users : []).map((u) => u.user_id));
  const active = users.filter((u) => u.active !== false && !u.inactive || chosen.has(u.uid));
  const boxes = active.map((u) => {
    const input = h('input', { type: 'checkbox', checked: chosen.has(u.uid), value: String(u.uid), onchange: (e) => { e.target.checked ? chosen.add(u.uid) : chosen.delete(u.uid); count.textContent = `${chosen.size} selected`; } });
    return h('label.check.pick-row', input, h('span', u.name || u.email, u.active === false || u.inactive ? h('span.muted', ' (deactivated)') : ''), h('span.muted.small', u.email));
  });
  const count = h('span.hint', `${chosen.size} selected`);
  return formDialog({
    title: g ? 'Edit group' : 'New group', submitLabel: g ? 'Save group' : 'Create group',
    body: h('div.stack', fName, h('fieldset.pick-list', h('legend.label', 'Members'), ...boxes, !boxes.length && h('p.muted', 'No people in this workspace.')), count),
    onSubmit: async () => {
      const r = groupBody(name.value, [...chosen]);
      if (!showErrors({ name: fName }, r.errors)) throw new FormError('Please enter a group name.');
      if (g) await put(`${base()}/groups/${g.id}`, r.body); else await post(`${base()}/groups`, r.body);
      toast(g ? 'Group saved' : 'Group created');
      reload(true);
    },
  });
}
