// Admin area: sub-navigation + lazily loaded sections (js/admin/<section>.js).
import { h } from '../ui.js';
import { state } from '../state.js';

export const SECTIONS = [
  ['members', 'Members', 'Who can use the workspace, roles and rates'],
  ['groups', 'Groups', 'Teams for alerts and reports'],
  ['projects', 'Projects', 'Projects, members, tasks and budgets'],
  ['clients', 'Clients', 'Clients that projects belong to'],
  ['tags', 'Tags', 'Labels for time entries'],
  ['workspace', 'Workspace', 'Rates, currency, locking and defaults'],
  ['approvals', 'Approvals', 'Review submitted weeks'],
  ['alerts', 'Tracking alerts', 'Notify people who track too little'],
  ['profitability', 'Profitability', 'Revenue, cost and margin'],
  ['reminders', 'Reminders', 'Daily logging status of the team'],
  ['webhooks', 'Webhooks', 'Send events to other systems'],
  ['audit', 'Audit log', 'Who changed what'],
  ['import', 'CSV import', 'Bring in existing time entries'],
];
const loaders = {
  members: () => import('../admin/members.js'), groups: () => import('../admin/groups.js'),
  projects: () => import('../admin/projects.js'), clients: () => import('../admin/clients.js'),
  tags: () => import('../admin/tags.js'), workspace: () => import('../admin/workspace.js'),
  approvals: () => import('../admin/approvals.js'), alerts: () => import('../admin/alerts.js'),
  profitability: () => import('../admin/profitability.js'), reminders: () => import('../admin/reminders.js'),
  webhooks: () => import('../admin/webhooks.js'), audit: () => import('../admin/audit.js'), import: () => import('../admin/import.js'),
};

export async function mount(el, info) {
  if (!state.admin) {
    el.replaceChildren(h('div.card.admin-denied', { role: 'alert' },
      h('h1', 'Admins only'),
      h('p', 'This area is for workspace admins. You can still track time, view your own reports and change your own settings.'),
      h('p.muted', 'If you need access, ask an admin to make you an admin under Admin > Members.'),
      h('a.btn', { href: '/app/track' }, 'Back to the timer')));
    return;
  }
  const sub = loaders[info.sub] ? info.sub : 'members';
  const nav = h('nav.admin-nav', { 'aria-label': 'Admin sections' },
    SECTIONS.map(([k, label]) => h('a', { href: `/app/admin/${k}`, 'aria-current': k === sub ? 'page' : null }, label)));
  const content = h('section.admin-content', { 'aria-live': 'polite', 'aria-label': 'Admin content' });
  el.replaceChildren(h('div.admin-layout', nav, content));
  nav.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  content.replaceChildren(h('div.loading', 'Loading...'));
  const mod = await loaders[sub]();
  content.replaceChildren();
  const cleanup = await mod.mount(content, { ...info, sub });
  return typeof cleanup === 'function' ? cleanup : undefined;
}
