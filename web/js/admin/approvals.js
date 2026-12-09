// Approvals: weekly timesheets submitted by members.
import { h, toast, toastError } from '../ui.js';
import { state } from '../state.js';
import { get, post } from '../api.js';
import { fmtDur } from '../fmt.js';
import { sectionHead, field, select, formDialog, FormError, table, tableWrap, badge, panel, base, tt, showErrors, infoNote, emptyState, loadWorkspaceUsers, loadWorkspaceInfo, nameOfUser } from './common.js';
import { weekLabel, timesheetStatus, validateReview, formatDateTime } from './logic.js';

export async function mount(el) {
  const ui = { status: 'submitted', user: '' };
  let users = [];
  let disabled = false;
  try { [users, disabled] = await Promise.all([loadWorkspaceUsers(), loadWorkspaceInfo().then((w) => !!w.disable_approvals)]); } catch { /* shown by list */ }
  const holder = panel(() => get(`${tt()}/timesheets`, { status: ui.status || undefined, user_id: ui.user || undefined }), (rows, reload) => render(rows, users, reload));
  const statusSel = select([['submitted', 'Waiting for approval'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['', 'All']], ui.status, { 'aria-label': 'Status', onchange: (e) => { ui.status = e.target.value; holder.reload(); } });
  const userSel = select([['', 'Everyone'], ...users.map((u) => [u.uid, u.name || u.email])], '', { 'aria-label': 'Person', onchange: (e) => { ui.user = e.target.value; holder.reload(); } });
  el.append(sectionHead('Approvals', 'Members submit their week from the list view. Review it here.'),
    infoNote(h('strong', 'Approved weeks are locked. '), 'Once you approve a week, that person can no longer add, edit or delete entries in it. Reject it (with a comment) to reopen the week so they can fix it and submit again.'),
    disabled && h('div.banner.banner-warn', h('div.grow', h('strong', 'Approvals are turned off'), 'Members cannot submit weeks while "Turn off weekly approvals" is on in Workspace settings.')),
    h('div.card.toolbar', h('div.row', field('Status', statusSel), field('Person', userSel))), holder);
  return () => holder.dispose();
}

function render(rows, users, reload) {
  if (!rows.length) return h('div.card', emptyState('Nothing here', 'No weeks match this filter.'));
  const body = rows.map((r) => {
    const st = timesheetStatus(r.status);
    const comments = [r.comment && h('div.small', h('span.muted', 'Member: '), r.comment), r.review_comment && h('div.small', h('span.muted', 'Reviewer: '), r.review_comment)];
    return h('tr', h('td', h('strong', weekLabel(r.start_date, r.end_date)), r.submitted_at && h('div.small.muted', `Submitted ${formatDateTime(r.submitted_at, state.tz)}`)),
      h('td', nameOfUser(users, r.user_id)), h('td.num', fmtDur(r.tracked_seconds || 0)), h('td', badge(st.label, st.cls)),
      h('td', comments.some(Boolean) ? comments : h('span.muted', '-')),
      h('td.actions',
        r.status !== 'approved' && h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => review(r, 'approve', users, reload) }, 'Approve'),
        r.status !== 'rejected' && h('button.btn.btn-sm', { type: 'button', onclick: () => review(r, 'reject', users, reload) }, r.status === 'approved' ? 'Reopen' : 'Reject')));
  });
  return h('div.card.flush', tableWrap(table(['Week', 'Person', 'Tracked', 'Status', 'Comments', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], body, { caption: 'Weekly timesheets' })));
}

function review(r, action, users, reload) {
  const who = nameOfUser(users, r.user_id);
  const ta = h('textarea.input', { rows: 3, 'aria-label': 'Comment', placeholder: action === 'reject' ? 'What should be changed?' : 'Optional note' });
  const f = field(action === 'reject' ? 'Comment (required)' : 'Comment (optional)', ta);
  return formDialog({
    title: `${action === 'approve' ? 'Approve' : r.status === 'approved' ? 'Reopen' : 'Reject'} ${who}'s week`,
    submitLabel: action === 'approve' ? 'Approve week' : r.status === 'approved' ? 'Reopen week' : 'Reject week', danger: action === 'reject',
    body: h('div.stack', h('p', `${weekLabel(r.start_date, r.end_date)} · ${fmtDur(r.tracked_seconds || 0)} tracked`),
      action === 'approve' ? h('p.hint', 'After approval this week is locked for editing.') : h('p.hint', 'The week is unlocked so the person can correct it.'), f),
    onSubmit: async () => {
      const v = validateReview(action, ta.value);
      if (!showErrors({ c: f }, v.ok ? {} : { c: v.error })) throw new FormError(v.error);
      await post(`${tt()}/timesheets/${r.id}/${action}`, { comment: v.comment });
      toast(action === 'approve' ? 'Week approved and locked' : 'Week rejected'); reload(true);
    },
  });
}
