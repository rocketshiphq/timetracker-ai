// Members: list, edit roles, deactivate, invite by email (no email is sent).
import { companyEmailPhrase, portalName } from '../organization.js';
import { h, toast, toastError, confirmDialog, icon, menu, iconButton } from '../ui.js';
import { state } from '../state.js';
import { get, put, post, del } from '../api.js';
import { sectionHead, field, checkbox, formDialog, table, tableWrap, badge, panel, base,
  refreshShared, copyButton, infoNote, emptyState } from './common.js';
import { buildMemberBody, parseEmails, buildInviteBody, appLink, groupsForUser } from './logic.js';


export async function mount(el) {
  const list = panel(
    () => Promise.all([get(`${base()}/workspace_users`), get(`${base()}/groups`)]),
    ([users, groups], reload) => renderList(users, groups, reload));
  el.append(
    sectionHead('Members', 'People in this workspace. Manage access, roles and group membership.'),
    inviteCard(() => list.reload(true)), list);
  return () => list.dispose();
}

function isInactive(u) {
  return u.account_active === false || u.active === false || Boolean(u.inactive);
}

function renderList(users, groups, reload) {
  if (!users.length) return emptyState('No members yet', 'Invite people with the form above.');
  const rows = [...users].sort((a, b) => Number(isInactive(a)) - Number(isInactive(b)) || String(a.name).localeCompare(String(b.name)))
    .map((u) => {
      const inactive = isInactive(u);
      const gs = groupsForUser(groups, u.uid);
      const me = u.uid === state.user.id;
      return h('tr', { class: inactive ? 'row-inactive' : '' },
        h('td', h('strong', u.name || '(no name)'), me && h('span.chip', 'you')),
        h('td.mono.small', u.email),
        h('td', u.admin ? badge('Admin', 'badge-accent') : badge('Member')),
        h('td', gs.length ? gs.map((g) => h('span.chip', g)) : h('span.muted', '-')),
        h('td', inactive ? badge('Deactivated', 'badge-warn') : badge('Active', 'badge-ok')),
        h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: () => editMember(u, reload) }, icon('edit', 14), 'Edit'),
          iconButton('more', `More actions for ${u.name || u.email}`, (e) => menu(e.currentTarget, [
            inactive ? { label: 'Reactivate', onclick: () => setActive(u, true, reload) } : { label: 'Deactivate', danger: true, onclick: () => setActive(u, false, reload) },
          ]))));
    });
  return h('div.card.flush', tableWrap(table(['Name', 'Email', 'Role', 'Groups', 'Status', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Workspace members' })),
    h('p.hint.pad', 'Group membership is edited on the Groups page.'));
}

async function setActive(u, active, reload) {
  if (!active) {
    if (u.uid === state.user.id) { toast('You cannot deactivate yourself.', { kind: 'error' }); return; }
    const ok = await confirmDialog(`${u.name || u.email} will be marked inactive in this workspace. Anyone with ${companyEmailPhrase()} can access the company workspace with a verified sign-in${portalName() ? `, including a current ${portalName()} session` : ''}. Their time entries are kept.`,
      { title: `Deactivate ${u.name || u.email}?`, confirmLabel: 'Deactivate', danger: true });
    if (!ok) return;
  }
  try {
    await put(`${base()}/workspace_users/${u.id}`, active ? { reactivate: true } : { inactive: true });
    toast(active ? 'Member reactivated' : 'Member deactivated');
    await refreshShared({ members: true });
    reload(true);
  } catch (e) { toastError(e); }
}

function editMember(u, reload) {
  const me = u.uid === state.user.id;
  const admin = checkbox('Workspace admin', u.admin, { disabled: me });
  const globallyDisabled = u.account_active === false;
  const active = checkbox('Active workspace membership', !isInactive(u), { disabled: me });
  return formDialog({
    title: `Edit ${u.name || u.email}`,
    body: [h('p.muted.small', u.email), h('div.stack', admin, me && h('p.hint', 'You cannot remove your own admin role or deactivate yourself.'),
      globallyDisabled ? h('p.hint', 'Use Reactivate in the member’s actions to restore sign-in.') : active)],
    onSubmit: async () => {
      const r = buildMemberBody({ admin: admin.input.checked, active: active.input.checked });
      await put(`${base()}/workspace_users/${u.id}`, globallyDisabled ? { role: r.body.role } : r.body);
      toast('Member saved');
      await refreshShared({ members: true });
      reload(true);
    },
  });
}

function invitationDraft(email, link) {
  if (typeof email !== 'string' || email.length > 254 || email.trim() !== email) return null;
  const [local, domain, extra] = email.split('@');
  // Exclude percent escapes and mailbox-list syntax from the draft recipient.
  const localAtom = /^[a-z0-9!#$&'*+\/=?^_`{|}~-]+$/i;
  const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (extra !== undefined || local.length > 64 || !domain?.includes('.')) return null;
  if (!local.split('.').every((atom) => localAtom.test(atom))
      || !domain.split('.').every((label) => domainLabel.test(label))) return null;

  const subject = 'Your TimeTracker invitation';
  const body = `Hi [First name],\r\n\r\nYou’re invited to TimeTracker. Open the link below and sign in with ${email}.\r\n\r\n${link}`;
  return `mailto:${encodeURIComponent(local)}@${domain}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function inviteCard(onDone) {
  const ta = h('textarea.input', { rows: 2, placeholder: 'name@company.com, other@company.com', 'aria-label': 'Email addresses to invite' });
  const err = h('div.err-text', { role: 'alert', hidden: true });
  const adminBox = checkbox('Invite as admin', false);
  const results = h('div.invite-results', { 'aria-live': 'polite' });
  const link = appLink(state.session, location.origin);
  const org = (state.session.workspaces.find((w) => w.id === state.wid) || {}).organization_id;
  const btn = h('button.btn.btn-primary', { type: 'button', onclick: recordInvitations }, icon('plus', 14), 'Record invitations');
  renderResults();
  async function recordInvitations() {
    err.hidden = true;
    const { valid, invalid } = parseEmails(ta.value);
    if (invalid.length) { err.textContent = `These do not look like email addresses: ${invalid.join(', ')}`; err.hidden = false; return; }
    if (!valid.length) { err.textContent = 'Enter at least one email address.'; err.hidden = false; return; }
    if (!org) { err.textContent = 'This workspace has no organization id, so invitations cannot be recorded.'; err.hidden = false; return; }
    btn.disabled = true;
    try {
      const res = await post(`/api/v9/organizations/${org}/invitations`, buildInviteBody(valid, state.wid, adminBox.input.checked));
      ta.value = '';
      toast(`${(res.data || []).length} invitation${(res.data || []).length === 1 ? '' : 's'} recorded`);
      renderResults();
      onDone();
    } catch (e) { err.textContent = e.message || String(e); err.hidden = false; } finally { btn.disabled = false; }
  }
  async function renderResults() {
    let list = [];
    try { list = await get(`/tt/v1/workspaces/${state.wid}/invitations`); } catch (e) { results.replaceChildren(h('p.err-text', e.message)); return; }
    results.replaceChildren(...(list.length ? [
      h('h3', 'Pending invitations'),
      tableWrap(table(['Email', 'Status', 'Recorded', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], list.map((i) => {
        const draft = invitationDraft(i.email, link);
        return h('tr', h('td.mono.small', i.email),
          h('td', badge('Pending: waiting for first sign-in', 'badge-warn')),
          h('td.small.muted', (i.at || '').slice(0, 10)),
          h('td.actions', draft && h('a.btn.btn-sm', { href: draft, 'aria-label': `Draft email for ${i.email}` }, 'Draft email'),
            h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Revoke invitation for ${i.email}`, onclick: async () => {
              if (!await confirmDialog(`Revoke the invitation for ${i.email}? Any access granted by this invitation will no longer be available.`, { confirmLabel: 'Revoke', danger: true })) return;
              try { await del(`/tt/v1/workspaces/${state.wid}/invitations/${i.id}`); toast('Invitation revoked'); renderResults(); } catch (e) { toastError(e); }
            } }, 'Revoke')));
      }))),
    ] : [h('p.muted.small', 'No pending invitations.')]));
  }
  return h('div.card', h('h3', 'Invite people'),
    infoNote(`People with ${companyEmailPhrase().replace('a verified ', 'a ')} can sign in directly. Recording an invitation does not send an email. Use Draft email or share the sign-in link with each external guest.`),
    h('div.stack',
      field('Email addresses', ta, 'Separate several addresses with commas, spaces or new lines.'), err, adminBox,
      h('div.row', btn, h('span.spacer'))),
    h('div.invite-link', h('span.label', 'Sign-in link to share'), h('div.row', h('code.mono.link-box', link), copyButton(link, 'Copy link'))),
    results);
}
