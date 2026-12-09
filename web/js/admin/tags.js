// Tags: list, create, rename, delete.
import { h, toast, toastError, confirmDialog, textDialog, icon } from '../ui.js';
import { get, post, put, del } from '../api.js';
import { sectionHead, table, tableWrap, panel, base, refreshShared, emptyState } from './common.js';

export async function mount(el) {
  const holder = panel(() => get(`${base()}/tags`), (tags, reload) => render(tags.filter((tag) => tag.source !== 'toggl-import'), reload));
  const input = h('input.input', { type: 'text', placeholder: 'New tag name', 'aria-label': 'New tag name', maxlength: 100 });
  const err = h('div.err-text', { role: 'alert', hidden: true });
  async function add() {
    err.hidden = true;
    const name = input.value.trim();
    if (!name) { err.textContent = 'Tag name must not be empty'; err.hidden = false; input.focus(); return; }
    try {
      const existing = await get(`${base()}/tags`);
      if (existing.some((t) => t.name.toLowerCase() === name.toLowerCase())) { err.textContent = `A tag named "${name}" already exists`; err.hidden = false; return; }
      await post(`${base()}/tags`, { name });
      input.value = ''; toast('Tag created'); await refreshShared(); holder.reload(true); input.focus();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  el.append(sectionHead('Tags', 'Tags label time entries, for example "meeting" or "review". Tag names are case-insensitive and unique.'),
    h('div.card', h('div.row', h('div.grow', input), h('button.btn.btn-primary', { type: 'button', onclick: add }, icon('plus', 14), 'Add tag')), err), holder);
  return () => holder.dispose();
}

function render(tags, reload) {
  if (!tags.length) return h('div.card', emptyState('No tags yet', 'Add your first tag above.'));
  const after = async () => { await refreshShared(); reload(true); };
  const rows = tags.map((t) => h('tr', h('td', h('span.chip.chip-lg', icon('tag', 12), t.name)),
    h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: async () => {
      const name = await textDialog('Rename tag', { label: 'Tag name', value: t.name });
      if (!name || name === t.name) return;
      if (tags.some((x) => x.id !== t.id && x.name.toLowerCase() === name.toLowerCase())) { toast(`A tag named "${name}" already exists`, { kind: 'error' }); return; }
      try { await put(`${base()}/tags/${t.id}`, { name }); toast('Tag renamed'); await after(); } catch (e) { toastError(e); }
    } }, icon('edit', 14), 'Rename'),
    h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete tag ${t.name}`, onclick: async () => {
      if (!(await confirmDialog(`Delete the tag "${t.name}"? It is removed from every time entry that uses it.`, { title: 'Delete tag', confirmLabel: 'Delete tag', danger: true }))) return;
      try { await del(`${base()}/tags/${t.id}`); toast('Tag deleted'); await after(); } catch (e) { toastError(e); }
    } }, icon('trash', 14), 'Delete'))));
  return h('div.card.flush', tableWrap(table(['Tag', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Tags' })), h('p.hint.pad', `${tags.length} tag${tags.length === 1 ? '' : 's'}`));
}
