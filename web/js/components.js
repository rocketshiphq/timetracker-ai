// Shared interactive components: project picker, tag picker, time editor.
import { h, icon, openDialog, popover, dot, toastError, textDialog } from './ui.js';
import { state, projectById, clientById, emit, canCreateProjects, loadMeta } from './state.js';
import { get, post } from './api.js';
import { parseClock, tzParts, zonedToMs, parseDayKey, dayKey, formatClockHM } from './time.js';

/**
 * Searchable project (and task) picker. onPick({project_id, task_id}) ; returns popover handle.
 * opts: initialQuery, onClose, allowNone
 */
export function openProjectPicker(anchor, { selectedId = null, initialQuery = '', allowNone = true, onPick, onClose } = {}) {
  const search = h('input.input', { type: 'search', placeholder: 'Search projects', 'aria-label': 'Search projects', value: initialQuery });
  const list = h('div.picker-list', { role: 'listbox', 'aria-label': 'Projects' });
  const create = canCreateProjects() ? h('button.picker-create', { type: 'button', onclick: async () => {
    const wid = state.wid;
    const userId = state.user && state.user.id;
    const name = await textDialog('Create project', { label: 'Project name', placeholder: 'Project name', confirmLabel: 'Create project' });
    if (!name) return;
    if (state.wid !== wid || (state.user && state.user.id) !== userId || !canCreateProjects()) return;
    try {
      const project = await post(`/api/v9/workspaces/${wid}/projects`, { name });
      if (state.wid !== wid || (state.user && state.user.id) !== userId) return;
      state.projects = [...state.projects.filter((item) => item.id !== project.id), project];
      emit('meta');
      choose(project.id);
    } catch (error) { toastError(error); }
  } }, icon('plus', 14), 'Create project…') : null;
  let active = 0;
  let pop;
  const choose = (pid, tid = null) => {
    pop.close();
    onPick && onPick({ project_id: pid, task_id: tid });
  };
  const render = () => {
    list.replaceChildren();
    const rows = [];
    if (allowNone && !search.value.trim()) {
      const none = h('button.picker-row', { type: 'button', role: 'option', onclick: () => choose(null) }, dot(null), h('span.muted', 'No project'));
      rows.push(none); list.append(none);
    }
    const q = search.value.trim().toLowerCase();
    const projects = state.projects.filter((p) => p.active !== false && !p.template && (!q || p.name.toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const p of projects) {
      const r = h('button.picker-row', { type: 'button', role: 'option', 'aria-selected': p.id === selectedId ? 'true' : 'false', onclick: () => choose(p.id) },
        dot(p.color), h('span.grow', p.name), p.is_private && h('span.chip', 'private'));
      rows.push(r); list.append(r);
      const tasks = state.tasks.filter((t) => t.project_id === p.id && t.active !== false);
      for (const t of tasks) {
        const tr = h('button.picker-row.picker-task', { type: 'button', role: 'option', onclick: () => choose(p.id, t.id) }, h('span.muted', '↳'), t.name);
        rows.push(tr); list.append(tr);
      }
    }
    if (!rows.length) list.append(h('div.picker-empty.muted', 'No matching projects'));
    active = Math.min(active, rows.length - 1);
    rows.forEach((r, i) => r.classList.toggle('active', i === active));
    list._rows = rows;
  };
  search.addEventListener('input', () => { active = 0; render(); });
  search.addEventListener('keydown', (e) => {
    const rows = list._rows || [];
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, rows.length - 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); }
    else if (e.key === 'Enter') { e.preventDefault(); rows[active] && rows[active].click(); return; }
    else return;
    rows.forEach((r, i) => r.classList.toggle('active', i === active));
    rows[active] && rows[active].scrollIntoView({ block: 'nearest' });
  });
  pop = popover(anchor, h('div.picker', h('div.picker-search', search), list, create), { onClose, width: 260 });
  render(); pop.place();
  search.focus();
  return pop;
}

export async function chooseRecordingProject(action, entryWorkspace) {
  const wid = state.wid, userId = state.user?.id;
  const target = entryWorkspace ?? wid;
  let available = state.projects;
  if (target !== wid) {
    available = (await get('/api/v9/me/projects')).filter((p) => p.workspace_id === target);
    if (wid !== state.wid || userId !== state.user?.id) return null;
  }
  const projects = available.filter((project) => project.active !== false && !project.template)
    .sort((a, b) => a.name.localeCompare(b.name));
  const select = h('select.input', { 'aria-label': 'Project', required: true },
    h('option', { value: '' }, 'Choose a project'),
    projects.map((project) => h('option', { value: project.id }, project.name)));
  const error = h('p.err-text', { role: 'alert' });
  const confirmed = await openDialog({
    title: 'Choose a project',
    body: h('div', select, error),
    actions: [
      { label: 'Cancel' },
      { label: action, value: true, primary: true, validate: () => {
        if (select.value) return true;
        error.textContent = 'Not recorded. Choose a project and try again.';
        select.focus();
        return false;
      } },
    ],
  });
  return confirmed && state.wid === wid && state.user?.id === userId ? Number(select.value) : null;
}

/** Multi-select tag picker. Tags are available to members on their own entries. */
export function openTagPicker(anchor, { selected = [], onChange, onClose } = {}) {
  const sel = new Set(selected);
  const wid = state.wid;
  const search = h('input.input', { type: 'search', placeholder: 'Search tags', 'aria-label': 'Search tags' });
  const list = h('div.picker-list');
  const name = h('input.input.input-sm', { type: 'text', placeholder: 'Tag name', 'aria-label': 'New tag name', maxlength: 100, required: true });
  const save = h('button.btn.btn-sm.btn-primary', { type: 'submit' }, 'Create');
  const newTag = h('button.btn.btn-sm', { type: 'button', onclick: () => {
    newTag.hidden = true;
    createForm.hidden = false;
    name.focus();
    pop.place();
  } }, icon('plus', 14), 'New tag');
  const createForm = h('form.row', { hidden: true, onsubmit: async (event) => {
    event.preventDefault();
    const value = name.value.trim();
    if (!value || save.disabled || state.wid !== wid) return;
    save.disabled = true;
    try {
      const tag = await post(`/api/v9/workspaces/${wid}/tags`, { name: value });
      await loadMeta();
      if (state.wid !== wid) return;
      sel.add(tag.id);
      name.value = ''; search.value = '';
      createForm.hidden = true; newTag.hidden = false;
      render();
      onChange?.([...sel]);
      if (search.isConnected) search.focus();
    } catch (error) { toastError(error); }
    finally { save.disabled = false; }
  } }, h('div.grow', name), save);

  function render() {
    const query = search.value.trim().toLowerCase();
    const tags = state.tags.filter((tag) => (tag.source !== 'toggl-import' || sel.has(tag.id))
      && (!query || tag.name.toLowerCase().includes(query)));
    list.replaceChildren(...tags.map((tag) => h('label.picker-row', h('input', {
      type: 'checkbox', checked: sel.has(tag.id),
      onchange: (event) => {
        if (event.target.checked) sel.add(tag.id);
        else sel.delete(tag.id);
        onChange?.([...sel]);
      },
    }), h('span', tag.name))));
    if (!tags.length) list.append(h('div.picker-empty.muted', query ? 'No matching tags' : 'No tags yet'));
    pop.place();
  }
  const pop = popover(anchor, h('div.picker', h('div.picker-search', search), list,
    h('div.picker-search', newTag, createForm)), { onClose, width: 260 });
  search.addEventListener('input', render);
  render(); search.focus();
  return pop;
}

export function projectChip(entry, { clickable = false, onclick } = {}) {
  const p = entry.project_id ? projectById(entry.project_id) : null;
  const name = p ? p.name : entry.project_name;
  if (!entry.project_id) return h(clickable ? 'button.proj-chip.none' : 'span.proj-chip.none', { type: clickable ? 'button' : null, onclick }, clickable ? [icon('folder', 14), ' Project'] : 'No project');
  const color = p ? p.color : entry.project_color;
  const client = p ? (clientById(p.client_id) || {}).name : entry.client_name;
  return h(clickable ? 'button.proj-chip' : 'span.proj-chip', { type: clickable ? 'button' : null, style: { color: color || 'inherit' }, onclick, title: client ? `${name} (${client})` : name },
    dot(color), h('span.proj-name', name || 'Project'), client && h('span.proj-client', client));
}

export function clockInput(spec, attrs) {
  return h(spec, { type: 'text', ...attrs, onblur: (e) => {
    const field = e.currentTarget;
    if (state.prefs.time_format !== 'H:mm' || !/^\d{1,2}$/.test(field.value.trim())) return;
    const clock = parseClock(field.value);
    if (clock) field.value = formatClockHM(clock.h, clock.mi, state.prefs.time_format);
  } });
}

/** Parse "09:30"-style input in the user's format for a given day. Returns ms or null. */
export function clockToMs(dayKeyStr, text) {
  const c = parseClock(text);
  if (!c) return null;
  const { y, m, d } = parseDayKey(dayKeyStr);
  return zonedToMs(y, m, d, c.h, c.mi, 0, state.tz);
}
export const msToClockText = (ms) => { const p = tzParts(ms, state.tz); return formatClockHM(p.h, p.mi, state.prefs.time_format); };
export const msToDay = (ms) => dayKey(ms, state.tz);
