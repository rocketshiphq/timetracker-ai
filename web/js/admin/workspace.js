// Workspace settings.
import { h, toast, toastError, icon } from '../ui.js';
import { state, localStorageGet } from '../state.js';
import { get, put } from '../api.js';
import { todayKey } from '../fmt.js';
import { sectionHead, field, textInput, checkbox, select, panel, base, showErrors, loadWorkspaceInfo, infoNote, refreshShared } from './common.js';
import { buildWorkspaceBody, CURRENCIES, ROUNDING_MINUTES, startOfMonthKey, shortDay } from './logic.js';

export async function mount(el) {
  // GET /workspaces/{id} does not return report_locked_at, but the session does.
  const load = async () => {
    const [ws, sess] = await Promise.all([loadWorkspaceInfo(true), get('/tt/v1/session').catch(() => null)]);
    const sw = sess && sess.workspaces.find((w) => w.id === state.wid);
    return { ...ws, report_locked_at: ws.report_locked_at !== undefined ? ws.report_locked_at : (sw ? sw.report_locked_at : null), required_fields: ws.required_fields || (sw ? sw.required_fields : []) || [] };
  };
  const holder = panel(load, (ws) => form(ws));
  el.append(sectionHead('Workspace settings', 'Defaults and rules that apply to everyone in this workspace.'), holder);
  return () => holder.dispose();
}

function form(ws) {
  const name = textInput(ws.name, { 'aria-label': 'Workspace name' });
  const curList = CURRENCIES.includes(ws.default_currency) ? CURRENCIES : [ws.default_currency, ...CURRENCIES];
  const cur = select(curList.map((c) => [c, c]), ws.default_currency || 'USD', { 'aria-label': 'Currency' });
  const lock = h('input.input', { type: 'date', value: (ws.report_locked_at || '').slice(0, 10), 'aria-label': 'Lock entries before' });
  const lockInfo = h('p.small');
  const updateLockInfo = () => {
    lockInfo.replaceChildren();
    if (lock.value) lockInfo.append(h('span.badge.badge-warn', `Locked: nothing starting before ${shortDay(lock.value)} can be added, edited or deleted`));
    else lockInfo.append(h('span.badge.badge-ok', 'Not locked'));
  };
  lock.addEventListener('input', updateLockInfo); updateLockInfo();
  const rounding = select([[1, 'Round up'], [-1, 'Round down'], [0, 'Round to nearest']], ws.rounding ?? 1, { 'aria-label': 'Rounding direction' });
  const rmin = select(ROUNDING_MINUTES.map((m) => [m, m === 0 ? 'Off (no rounding)' : `${m} minute${m === 1 ? '' : 's'}`]), ws.rounding_minutes || 0, { 'aria-label': 'Rounding step' });
  const boxes = {
    only_admins_see_team_dashboard: checkbox('Only admins can see the team dashboard and everyone\'s reports', ws.only_admins_see_team_dashboard),
    projects_private_by_default: checkbox('New projects are private by default', ws.projects_private_by_default),
    only_admins_may_create_projects: checkbox('Only admins can create projects', ws.only_admins_may_create_projects),
    only_admins_may_create_tags: checkbox('Only admins can create tags', ws.only_admins_may_create_tags),
    disable_approvals: checkbox('Turn off weekly approvals', ws.disable_approvals),
  };
  const REQ = [['project', 'Project'], ['description', 'Description'], ['tags', 'Tags'], ['task', 'Task']];
  const reqBoxes = Object.fromEntries(REQ.map(([k, l]) => [k, checkbox(l, (ws.required_fields || []).includes(k))]));
  const f = {
    name: field('Workspace name', name),
    default_currency: field('Currency', cur), report_locked_at: field('Lock time entries before', lock, null),
    rounding: field('Rounding direction', rounding), rounding_minutes: field('Round to the nearest', rmin),
  };
  const save = h('button.btn.btn-primary', { type: 'button', onclick: submit }, icon('check', 14), 'Save settings');
  const status = h('span.muted.small', { role: 'status' });
  async function submit() {
    const values = { name: name.value, default_currency: cur.value, report_locked_at: lock.value, rounding: rounding.value, rounding_minutes: rmin.value };
    for (const [k, b] of Object.entries(boxes)) values[k] = b.input.checked;
    const r = buildWorkspaceBody({ ...values, projects_billable_by_default: ws.projects_billable_by_default,
      projects_enforce_billable: ws.projects_enforce_billable });
    r.body.required_fields = REQ.map(([k]) => k).filter((k) => reqBoxes[k].input.checked);
    if (!showErrors(f, r.errors)) return;
    save.disabled = true; status.textContent = 'Saving...';
    try {
      const w = await put(base(), r.body);
      state.wsInfo = w;
      const sw = state.session.workspaces.find((x) => x.id === state.wid);
      if (sw) { sw.name = w.name; sw.required_fields = r.body.required_fields; sw.report_locked_at = r.body.report_locked_at; sw.only_admins_see_team_dashboard = w.only_admins_see_team_dashboard; }
      await refreshShared();
      toast('Workspace settings saved'); status.textContent = 'Saved';
    } catch (e) { toastError(e); status.textContent = ''; } finally { save.disabled = false; }
  }
  return h('div.stack',
    h('div.card', h('h3', 'General'), h('div.form-grid', f.name, f.default_currency)),
    h('div.card', h('h3', 'Lock time entries'),
      infoNote('Locking freezes the past. Once a lock date is set, ', h('strong', 'nobody, including admins'), ' can create, edit or delete a time entry that starts before that date. Use it after you have invoiced or closed a period. Clear the date to unlock.'),
      h('div.form-grid', f.report_locked_at), lockInfo,
      h('div.row',
        h('button.btn.btn-sm', { type: 'button', onclick: () => { lock.value = startOfMonthKey(todayKey()); updateLockInfo(); } }, 'Lock everything before this month'),
        h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { lock.value = ''; updateLockInfo(); } }, 'Clear lock'))),
    h('div.card', h('h3', 'Team visibility and permissions'), h('div.stack-sm', Object.values(boxes).map((b) => b))),
    h('div.card', h('h3', 'Required fields'),
      infoNote('A time entry cannot be stopped or saved as finished until these fields are filled. Running timers can still be started without them.'),
      h('div.stack-sm', REQ.map(([k]) => reqBoxes[k]))),
    h('div.card', h('h3', 'Rounding'),
      infoNote('The workspace default for rounding report totals. Entries themselves are never changed. For example "Round up" with 15 minutes turns a 1h 07m entry into 1h 15m in totals. Choose "Off" for exact times.'),
      h('div.form-grid', f.rounding, f.rounding_minutes)),
    h('div.row.sticky-save', save, status));
}
