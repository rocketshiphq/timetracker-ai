// Clients: list, create/rename, archive/unarchive, delete.
import { h, toast, toastError, confirmDialog, textDialog, icon, menu, iconButton } from '../ui.js';
import { get, post, put, del } from '../api.js';
import { sectionHead, table, tableWrap, badge, panel, base, refreshShared, emptyState } from './common.js';

export async function mount(el) {
  let status = 'both';
  const holder = panel(() => Promise.all([get(`${base()}/clients`, { status: 'both' }), get(`${base()}/projects`, { active: 'both', per_page: 500 })]),
    ([clients, projects], reload) => render(clients, projects, status, reload));
  const keys = ['active', 'archived', 'both'];
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Show' }, [['active', 'Active'], ['archived', 'Archived'], ['both', 'Both']].map(([k, l]) =>
    h('button', { type: 'button', 'aria-pressed': String(status === k), onclick: () => { status = k; seg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(keys[i] === k))); holder.reload(true); } }, l)));
  el.append(sectionHead('Clients', 'Clients group projects for reports and invoicing.',
    h('button.btn.btn-primary', { type: 'button', onclick: async () => {
      const name = await textDialog('New client', { label: 'Client name', confirmLabel: 'Create client' });
      if (!name) return;
      try { await post(`${base()}/clients`, { name }); toast('Client created'); await refreshShared(); holder.reload(true); } catch (e) { toastError(e); }
    } }, icon('plus', 14), 'New client')), h('div.card.toolbar', seg), holder);
  return () => holder.dispose();
}

function render(clients, projects, status, reload) {
  const rows = clients.filter((c) => status === 'both' || (status === 'archived') === !!c.archived);
  if (!rows.length) return h('div.card', emptyState('No clients', status === 'active' ? 'Create a client to group projects.' : 'Nothing to show for this filter.'));
  const after = async () => { await refreshShared(); reload(true); };
  const body = rows.sort((a, b) => a.name.localeCompare(b.name)).map((c) => {
    const ps = projects.filter((p) => p.client_id === c.id && !p.server_deleted_at);
    return h('tr', { class: c.archived ? 'row-inactive' : '' },
      h('td', h('strong', c.name)),
      h('td.num', `${ps.length}`), h('td', c.archived ? badge('Archived', 'badge-warn') : badge('Active', 'badge-ok')),
      h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: async () => {
        const name = await textDialog('Rename client', { label: 'Client name', value: c.name });
        if (!name || name === c.name) return;
        try { await put(`${base()}/clients/${c.id}`, { name }); toast('Client renamed'); await after(); } catch (e) { toastError(e); }
      } }, icon('edit', 14), 'Rename'),
      iconButton('more', `Actions for ${c.name}`, (e) => menu(e.currentTarget, [
        c.archived ? { label: 'Unarchive', onclick: async () => { try { await put(`${base()}/clients/${c.id}`, { archived: false }); toast('Client unarchived. Its projects stay archived until restored.'); await after(); } catch (er) { toastError(er); } } }
          : { label: 'Archive', onclick: async () => {
            if (!(await confirmDialog(`Archive "${c.name}"? All ${ps.filter((p) => p.active !== false).length} active project(s) of this client are archived too.`, { title: 'Archive client', confirmLabel: 'Archive client' }))) return;
            try { await post(`${base()}/clients/${c.id}/archive`); toast('Client and its projects archived'); await after(); } catch (er) { toastError(er); }
          } },
        { separator: true },
        { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
          if (!(await confirmDialog(`Delete the client "${c.name}"? Its ${ps.length} project(s) keep existing but lose the client.`, { title: 'Delete client', confirmLabel: 'Delete client', danger: true }))) return;
          try { await del(`${base()}/clients/${c.id}`); toast('Client deleted'); await after(); } catch (er) { toastError(er); }
        } },
      ]))));
  });
  return h('div.card.flush', tableWrap(table(['Client', 'Projects', 'Status', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], body, { caption: 'Clients' })));
}
