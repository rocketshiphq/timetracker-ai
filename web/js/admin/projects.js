// Projects: list, create/edit (incl. from template), archive/delete, and project detail
// (members, tasks, dashboard). Detail lives at /app/admin/projects/<id>.
import { h, toast, toastError, confirmDialog, icon, menu, dot, debounce, spinner } from '../ui.js';
import { state } from '../state.js';
import { get, post, put, del } from '../api.js';
import { fmtDur } from '../fmt.js';
import { sectionHead, field, textInput, numInput, checkbox, select, formDialog, FormError, table, tableWrap, badge, panel, base, tt,
  showErrors, refreshShared, emptyState, hbars, columnChart, loadWorkspaceInfo, loadWorkspaceUsers } from './common.js';
import { buildProjectBody, filterProjects, estimateProgress, PALETTE, normalizeHex, hoursToSeconds, secondsToHours, parseOptNumber } from './logic.js';

export async function mount(el, info) {
  let cur = 'USD';
  try { cur = (await loadWorkspaceInfo()).default_currency || 'USD'; } catch { /* ignore */ }
  const pid = Number(info.rest && info.rest[0]);
  if (pid) return mountDetail(el, pid, cur);
  return mountList(el, cur);
}

// ---------------------------------------------------------------------------------- list
function mountList(el, cur) {
  const ui = { q: '', status: 'active' };
  const path = `${base()}/projects`;
  const query = { active: 'both', per_page: 500 };
  let all = null, request = null, alive = true;
  const budgetCells = new Map();
  const status = h('div', { 'aria-live': 'polite' });
  const box = h('div.admin-panel', { 'aria-live': 'polite' });
  const search = h('input.input', { type: 'search', placeholder: 'Search projects', 'aria-label': 'Search projects', oninput: debounce((e) => { ui.q = e.target.value; draw(); }, 120) });
  const keys = ['active', 'archived', 'both'];
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Show' }, [['active', 'Active'], ['archived', 'Archived'], ['both', 'Both']].map(([k, l]) =>
    h('button', { type: 'button', 'aria-pressed': String(ui.status === k), onclick: () => { ui.status = k; seg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(keys[i] === k))); draw(); } }, l)));
  function draw() {
    budgetCells.clear();
    if (all) box.replaceChildren(renderTable(filterProjects(all, ui), reload, cur, all, budgetCells));
  }
  function retry(text, action) {
    return h('div.card.error-card', { role: 'alert' }, text, ' ', h('button.btn.btn-sm', { type: 'button', onclick: action }, 'Retry'));
  }
  async function loadActuals(controller = new AbortController()) {
    if (!alive || !all.length) return;
    request = controller;
    status.replaceChildren(h('p.muted', 'Loading tracked hours…'));
    const deadline = setTimeout(() => controller.abort(), 25000);
    try {
      const rows = await get(path, { ...query, with_actual: true }, { signal: controller.signal });
      if (request !== controller) return;
      controller.signal.throwIfAborted();
      const actuals = new Map(rows.map((p) => [p.id, p.actual_seconds]));
      for (const project of all) {
        project.actual_seconds = actuals.get(project.id);
        budgetCells.get(project.id)?.replaceChildren(renderBudget(project));
      }
      status.replaceChildren();
    } catch {
      if (request === controller) status.replaceChildren(retry('Tracked hours are unavailable.', () => loadActuals()));
    } finally {
      clearTimeout(deadline);
    }
  }
  async function reload() {
    if (!alive) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    status.replaceChildren();
    if (!all) box.replaceChildren(spinner());
    try {
      const rows = await get(path, query, { signal: controller.signal });
      if (request !== controller) return;
      all = rows;
      draw();
      loadActuals(controller);
    } catch (e) {
      if (request === controller) (all ? status : box).replaceChildren(retry(e.message, reload));
    }
  }
  reload();
  el.append(
    sectionHead('Projects', 'Create projects, set budgets, and manage who can track on them. Open a project to see members, tasks and its dashboard.',
      h('button.btn.btn-primary', { type: 'button', onclick: () => projectDialog(null, all || [], reload, cur) }, icon('plus', 14), 'New project')),
    h('div.card.toolbar', h('div.row', h('div.grow', search), seg)), status, box);
  return () => { alive = false; request?.abort(); request = null; };
}

function renderBudget(project) {
  const est = project.estimated_hours;
  const actual = project.actual_seconds != null ? project.actual_seconds / 3600 : null;
  if (!est || actual == null) return h('span.muted', est ? `${est} h estimated` : actual ? `${actual.toFixed(1)} h tracked` : 'No estimate');
  const prog = estimateProgress(actual, est);
  return h('div', h('div.small.num', `${actual.toFixed(1)} / ${est} h`, prog.over && h('span.over-text', ' over')), progressBar(prog, 'sm'));
}

function renderTable(rows, reload, cur, all, budgetCells) {
  if (!rows.length) return h('div.card', emptyState('No projects match', 'Change the filter or create a new project.'));
  const body = rows.map((p) => {
    const archived = p.active === false;
    const budget = h('td.est', renderBudget(p));
    budgetCells.set(p.id, budget);
    return h('tr', { class: archived ? 'row-inactive' : '' },
      h('td', h('a.proj-link', { href: `/app/admin/projects/${p.id}` }, dot(p.color), ' ', h('strong', p.name)), p.template && h('span.chip', 'template')),
      h('td', p.is_private ? badge('Private', 'badge-warn') : h('span.muted', 'Public')),
      budget,
      h('td', archived ? badge('Archived', 'badge-warn') : badge('Active', 'badge-ok')),
      h('td.actions.project-actions', h('a.btn.btn-sm', { href: `/app/admin/projects/${p.id}` }, 'Open'),
        h('button.btn.btn-sm', {
          type: 'button', 'aria-label': `Actions for ${p.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
          onclick: (e) => {
            const button = e.currentTarget;
            menu(button, [
              { label: 'Edit', icon: 'edit', onclick: () => projectDialog(p, all, reload, cur) },
              { label: 'Create new project from this', icon: 'copy', onclick: () => projectDialog(null, all, reload, cur, p.id) },
              archived ? { label: 'Restore', onclick: () => setActive(p, true, reload) } : { label: 'Archive', onclick: () => setActive(p, false, reload) },
              { separator: true },
              { label: 'Delete', icon: 'trash', danger: true, onclick: () => removeProject(p, reload) },
            ], { onClose: () => button.setAttribute('aria-expanded', 'false') });
            button.setAttribute('aria-expanded', 'true');
          },
        }, 'Actions', icon('chevD', 14))));
  });
  return h('div.card.flush', tableWrap(table(['Project', 'Visibility', 'Estimate vs actual', 'Status', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], body, { caption: 'Projects' })));
}

export function progressBar(prog, size = '') {
  return h('div.progress', { class: `${size} ${prog.over ? 'over' : ''}`, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100,
    'aria-valuenow': Math.round(prog.barPct), 'aria-label': prog.pct == null ? 'No estimate' : `${prog.pct}% of estimate used` },
  h('span.progress-fill', { style: { width: `${prog.barPct}%` } }));
}

async function setActive(p, active, reload) {
  try {
    await put(`${base()}/projects/${p.id}`, { active });
    toast(active ? 'Project restored' : 'Project archived. Existing entries are kept.');
    await refreshShared(); reload();
  } catch (e) { toastError(e); }
}
async function removeProject(p, reload) {
  const ok = await confirmDialog(`Delete "${p.name}"? It disappears from pickers and reports. Existing time entries stay but lose their project display. Archive it instead if you may need it again.`,
    { title: 'Delete project', confirmLabel: 'Delete project', danger: true });
  if (!ok) return;
  try { await del(`${base()}/projects/${p.id}`); toast('Project deleted'); await refreshShared(); reload(); } catch (e) { toastError(e); }
}

// ---------------------------------------------------------------------------------- create / edit dialog
export function projectDialog(p, allProjects, onDone, cur = 'USD', templateId = null) {
  const editing = !!p;
  const name = textInput(p ? p.name : '', { 'aria-label': 'Project name', maxlength: 255 });
  const ws = state.wsInfo || {};
  let color = (p && p.color) || PALETTE[Math.floor(Math.random() * PALETTE.length)];
  const hex = textInput(color, { 'aria-label': 'Colour hex value', maxlength: 7, class: 'hex-input' });
  const swatches = h('div.swatches', { role: 'radiogroup', 'aria-label': 'Colour' }, PALETTE.map((c) => h('button.swatch', {
    type: 'button', role: 'radio', 'aria-checked': String(c === color), 'aria-label': c, style: { background: c }, onclick: () => setColor(c) })));
  const preview = dot(color);
  function setColor(c) {
    color = c; hex.value = c; preview.style.background = c;
    swatches.querySelectorAll('.swatch').forEach((b) => b.setAttribute('aria-checked', String(b.getAttribute('aria-label') === c)));
  }
  hex.addEventListener('input', () => { const n = normalizeHex(hex.value); if (n) { color = n; preview.style.background = n; swatches.querySelectorAll('.swatch').forEach((b) => b.setAttribute('aria-checked', String(b.getAttribute('aria-label') === n))); } });
  const priv = checkbox('Private (only members and admins can see it)', p ? p.is_private : ws.projects_private_by_default);
  const tmpl = checkbox('Use as a template for new projects', p ? p.template : false);
  const est = numInput(p && p.estimated_hours, { 'aria-label': 'Estimated hours' });
  const fee = numInput(p && p.fixed_fee, { 'aria-label': 'Fixed fee' });
  const templates = (allProjects || []).filter((x) => x.active !== false && x.id !== (p && p.id));
  const tSel = select([['', 'Start from scratch'],
    ...templates.filter((x) => x.template).map((x) => [x.id, `Template: ${x.name}`]),
    ...templates.filter((x) => !x.template).map((x) => [x.id, x.name])], templateId || '', { 'aria-label': 'Copy from' });
  const fName = field('Project name', name);
  const fEst = field('Estimated hours', est, 'Budget used for the progress bar. Leave empty for none.');
  const fFee = field(`Fixed fee (${cur})`, fee, 'If set, this amount is used as project revenue.');
  const fColor = field('Colour', h('div.stack-sm', swatches, h('div.row', preview, hex)));
  const fields = { name: fName, estimated_hours: fEst, fixed_fee: fFee, color: fColor };
  return formDialog({
    title: editing ? 'Edit project' : 'New project', submitLabel: editing ? 'Save project' : 'Create project', wide: true,
    body: h('div.form-grid',
      fName,
      fColor,
      !editing && field('Create from template', tSel, 'Copies members and tasks from the chosen project.'),
      fEst, fFee,
      h('div.stack', priv, tmpl)),
    onSubmit: async () => {
      const r = buildProjectBody({ name: name.value, client_id: p && p.client_id, color: hex.value, is_private: priv.input.checked, billable: editing ? p.billable : true,
        estimated_hours: est.value, fixed_fee: fee.value, template: tmpl.input.checked, template_id: editing ? null : tSel.value },
      { mode: editing ? 'edit' : 'create', editId: p && p.id, projects: allProjects });
      if (!showErrors(fields, r.errors)) throw new FormError('Please fix the highlighted fields.');
      if (editing) await put(`${base()}/projects/${p.id}`, r.body); else await post(`${base()}/projects`, r.body);
      toast(editing ? 'Project saved' : 'Project created');
      await refreshShared();
      onDone && onDone();
    },
  });
}

// ---------------------------------------------------------------------------------- detail
function mountDetail(el, pid, cur) {
  const head = h('div');
  const dash = h('div'), membersBox = h('div'), tasksBox = h('div');
  el.append(h('p.small', h('a', { href: '/app/admin/projects' }, '← All projects')), head, dash, membersBox, tasksBox);
  let alive = true;
  async function loadHead() {
    try {
      const [p, allRows] = await Promise.all([get(`${base()}/projects/${pid}`), get(`${base()}/projects`, { active: 'both', per_page: 500 })]);
      if (!alive) return;
      head.replaceChildren(h('div.page-head.admin-head', h('div', h('h2', dot(p.color), ' ', p.name, p.active === false && badge('Archived', 'badge-warn')),
        h('p.muted.admin-desc', p.is_private ? 'Private' : 'Public')),
      h('button.btn', { type: 'button', onclick: () => projectDialog(p, allRows, () => { loadHead(); d.reload(true); }, cur) }, icon('edit', 14), 'Edit project')));
    } catch (e) { head.replaceChildren(h('div.card.error-card', e.message)); }
  }
  loadHead();
  const d = dashboardPanel(pid);
  dash.append(d); membersBox.append(membersCard(pid, cur)); tasksBox.append(tasksCard(pid, () => d.reload(true)));
  return () => { alive = false; d.dispose(); };
}

function dashboardPanel(pid) {
  return panel(() => get(`${tt()}/projects/${pid}/dashboard`), (d) => {
    const prog = estimateProgress(d.tracked_hours, d.estimated_hours);
    return h('div.card', h('h3', 'Dashboard'),
      h('div.stat-grid',
        stat(`${d.tracked_hours} h`, 'Tracked'),
        stat(prog.hasEstimate ? `${d.estimated_hours} h` : 'None', 'Estimate'),
        stat(prog.hasEstimate ? `${prog.pct}%` : '-', 'Of estimate used', prog.over),
        stat(prog.hasEstimate ? `${Math.abs(prog.remaining)} h` : '-', prog.over ? 'Over the estimate' : 'Remaining', prog.over)),
      prog.hasEstimate ? h('div.est-block', progressBar(prog), h('p.small', prog.over ? h('strong.over-text', `Over budget by ${Math.abs(prog.remaining)} h`) : `${prog.remaining} h left of the estimate`)) : h('p.muted', 'No estimate set. Edit the project to add estimated hours and see progress.'),
      h('div.dash-cols',
        h('div', h('h3', 'By person'), d.by_user.length ? hbars(d.by_user.map((u) => ({ label: u.name || String(u.user_id), value: u.hours, text: `${u.hours} h` }))) : h('p.muted', 'No time tracked yet.')),
        h('div', h('h3', 'By task'), d.by_task.length ? hbars(d.by_task.map((t) => ({ label: t.name, value: t.hours, text: `${t.hours}${t.estimated_hours ? ` / ${t.estimated_hours}` : ''} h`, marker: t.estimated_hours || null, color: t.estimated_hours && t.hours > t.estimated_hours ? 'var(--danger)' : undefined }))) : h('p.muted', 'No tasks tracked yet.'))),
      h('h3', 'By week (weeks start Monday)'), d.by_week.length ? columnChart(d.by_week.map((w) => ({ label: w.week.slice(5), value: w.hours })), { fmt: (v) => `${v}` }) : h('p.muted', 'No weekly data yet.'));
  });
}
function stat(v, l, bad) { return h('div.stat', h('div.v', { class: bad ? 'over-text' : '' }, v), h('div.l', l)); }

// ---- members
function membersCard(pid, cur) {
  const holder = panel(() => Promise.all([get(`${base()}/project_users`, { project_ids: pid }), loadWorkspaceUsers()]),
    ([pus, users], reload) => {
      const byUid = new Map(users.map((u) => [u.uid, u]));
      const rows = pus.map((pu) => {
        const u = byUid.get(pu.user_id) || {};
        return h('tr', h('td', h('strong', u.name || String(pu.user_id)), h('div.small.muted', u.email || '')),
          h('td', pu.manager ? badge('Manager', 'badge-accent') : badge('Member')),
          h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: () => memberDialog(pid, pu, users, pus, cur, reload) }, 'Edit'),
            h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Remove ${u.name || pu.user_id} from project`, onclick: async () => {
              if (!(await confirmDialog(`Remove ${u.name || 'this person'} from the project? Their entries stay.`, { title: 'Remove member', confirmLabel: 'Remove', danger: true }))) return;
              try { await del(`${base()}/project_users/${pu.id}`); toast('Member removed'); reload(true); } catch (e) { toastError(e); }
            } }, icon('trash', 14))));
      });
      return h('div',
        pus.length ? tableWrap(table(['Person', 'Role', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Project members' })) : emptyState('No explicit members', 'Public projects can be used by everyone. Add members to give them a manager role.'),
        h('div.pad', h('button.btn.btn-sm', { type: 'button', onclick: () => memberDialog(pid, null, users, pus, cur, reload) }, icon('plus', 14), 'Add member')));
    });
  return h('div.card.flush', h('h3.pad', 'Project members'), holder);
}
function memberDialog(pid, pu, users, existing, cur, reload) {
  const taken = new Set(existing.map((x) => x.user_id));
  const cands = users.filter((u) => (u.active !== false && !u.inactive) && !taken.has(u.uid));
  const sel = pu ? null : select(cands.map((u) => [u.uid, u.name || u.email]), cands[0] && cands[0].uid, { 'aria-label': 'Person' });
  const mgr = checkbox('Project manager (can edit this project)', pu && pu.manager);
  if (!pu && !cands.length) return formDialog({ title: 'Add member', body: h('p', 'Everyone in the workspace is already a member of this project.'), submitLabel: 'Close', onSubmit: () => true });
  return formDialog({
    title: pu ? 'Edit project member' : 'Add project member',
    body: h('div.stack', !pu && field('Person', sel), mgr),
    onSubmit: async () => {
      const body = { manager: mgr.input.checked };
      if (pu) await put(`${base()}/project_users/${pu.id}`, body);
      else await post(`${base()}/project_users`, { ...body, project_id: pid, user_id: Number(sel.value) });
      toast('Saved'); reload(true);
    },
  });
}

// ---- tasks
function tasksCard(pid, onChange) {
  const holder = panel(() => get(`${base()}/projects/${pid}/tasks`), (tasks, reload) => {
    const done = () => { reload(true); onChange(); refreshShared(); };
    const rows = tasks.map((t) => h('tr', { class: t.active === false ? 'row-inactive' : '' },
      h('td', h('strong', t.name)),
      h('td.num', t.estimated_seconds ? `${secondsToHours(t.estimated_seconds)} h` : h('span.muted', '-')),
      h('td.num', t.tracked_seconds ? fmtDur(t.tracked_seconds) : h('span.muted', '-')),
      h('td', t.active === false ? badge('Done', 'badge-warn') : badge('Open', 'badge-ok')),
      h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: () => taskDialog(pid, t, done) }, 'Edit'),
        h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: async () => { try { await put(`${base()}/projects/${pid}/tasks/${t.id}`, { active: t.active === false }); done(); } catch (e) { toastError(e); } } }, t.active === false ? 'Reopen' : 'Mark done'),
        h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete task ${t.name}`, onclick: async () => {
          if (!(await confirmDialog(`Delete the task "${t.name}"?`, { title: 'Delete task', confirmLabel: 'Delete', danger: true }))) return;
          try { await del(`${base()}/projects/${pid}/tasks/${t.id}`); toast('Task deleted'); done(); } catch (e) { toastError(e); }
        } }, icon('trash', 14)))));
    return h('div',
      tasks.length ? tableWrap(table(['Task', 'Estimate', 'Tracked', 'Status', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Project tasks' })) : emptyState('No tasks', 'Tasks split a project into smaller pieces with their own estimate.'),
      h('div.pad', h('button.btn.btn-sm', { type: 'button', onclick: () => taskDialog(pid, null, done) }, icon('plus', 14), 'Add task')));
  });
  return h('div.card.flush', h('h3.pad', 'Tasks'), holder);
}
function taskDialog(pid, t, done) {
  const name = textInput(t ? t.name : '', { 'aria-label': 'Task name' });
  const hrs = numInput(t && secondsToHours(t.estimated_seconds), { 'aria-label': 'Estimated hours' });
  const fName = field('Task name', name), fHrs = field('Estimated hours', hrs, 'Optional. Shown against tracked hours in the project dashboard.');
  return formDialog({
    title: t ? 'Edit task' : 'New task',
    body: h('div.stack', fName, fHrs),
    onSubmit: async () => {
      const errors = {};
      if (!name.value.trim()) errors.name = 'Task name must not be empty';
      const e = parseOptNumber(hrs.value, { label: 'Estimated hours', max: 100000 });
      if (e.error) errors.hrs = e.error;
      const f = { name: fName, hrs: fHrs };
      if (!showErrors(f, errors)) throw new FormError('Please fix the highlighted fields.');
      const body = { name: name.value.trim(), estimated_seconds: hoursToSeconds(e.value) };
      if (t) await put(`${base()}/projects/${pid}/tasks/${t.id}`, body); else await post(`${base()}/projects/${pid}/tasks`, body);
      toast('Task saved'); done();
    },
  });
}
