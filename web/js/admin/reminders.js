// Team reminder overview: leave-policy logging status for everyone.
import { h } from '../ui.js';
import { state } from '../state.js';
import { get } from '../api.js';
import { sectionHead, table, tableWrap, badge, panel, tt, emptyState, infoNote } from './common.js';
import { reminderBadge, reminderCounts, formatDateTime, shortDay, sortRows } from './logic.js';

export async function mount(el) {
  const holder = panel(() => get(`${tt()}/reminders/team`), (rows) => render(rows.filter((row) => row.policy_applies !== false)));
  el.append(sectionHead('Reminders', 'Daily logging status for active full-time team members.',
    h('button.btn', { type: 'button', onclick: () => holder.reload(true) }, 'Refresh')),
  infoNote('Full-time team members can add missing time by noon CET or 2 PM IST on the next working day. If they worked less than 3.5 hours, they can log a half-day of leave. A whole day off is a full day of leave.'), holder);
  return () => holder.dispose();
}

function render(rows) {
  if (!rows.length) return h('div.card', emptyState('No members covered by the daily check'));
  const c = reminderCounts(rows);
  const order = { overdue: 0, due: 1, on_leave: 2, ok: 3 };
  const sorted = sortRows(rows, 'state', 'asc', (r) => order[r.state] ?? 9);
  const body = sorted.map((r) => {
    const b = reminderBadge(r.state);
    return h('tr', h('td', h('strong', r.name || String(r.user_id))), h('td', badge(b.label, b.cls)),
      h('td.num', `${r.hours} h`), h('td', shortDay(r.date)),
      h('td', r.state === 'ok' || r.state === 'on_leave' ? h('span.muted', '-') : [formatDateTime(r.deadline, state.tz), h('div.small.muted', r.deadline_label)]),
      h('td', r.consequence ? badge(r.consequence, r.state === 'overdue' ? 'badge-danger' : 'badge-warn') : h('span.muted', 'None')),
      h('td.num', `${r.today_hours} h`));
  });
  return h('div',
    h('div.stat-grid', stat(c.ok, 'OK'), stat(c.due, 'Due'), stat(c.overdue, 'Overdue', c.overdue > 0), stat(c.on_leave, 'On leave')),
    h('div.card.flush', tableWrap(table(['Person', 'Status', 'Hours logged', 'Day checked', 'Deadline', 'Consequence', 'Today so far'], body, { caption: 'Team reminders' }))));
}
function stat(v, l, bad) { return h('div.stat', h('div.v', { class: bad ? 'neg' : '' }, String(v)), h('div.l', l)); }
