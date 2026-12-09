// Tracking alerts: notify people who track less than a threshold.
import { h, toast, toastError, confirmDialog, icon } from '../ui.js';
import { get, post, del } from '../api.js';
import { memberName } from '../state.js';
import { sectionHead, field, numInput, select, table, tableWrap, panel, base, tt, showErrors, infoNote, emptyState, loadWorkspaceUsers, nameOfUser } from './common.js';
import { validateAlert, describeAlert } from './logic.js';

export async function mount(el) {
  let users = [], groups = [];
  try { [users, groups] = await Promise.all([loadWorkspaceUsers(), get(`${base()}/groups`)]); } catch { /* ignore, list shows errors */ }
  const holder = panel(() => get(`${tt()}/alerts`), (alerts, reload) => render(alerts, users, groups, reload));
  el.append(sectionHead('Tracking alerts', 'Flag people who track less than a minimum number of hours in a day or week.'),
    infoNote('Alerts appear inside the app for the people they apply to (in the reminder banner) and in the Reminders overview. ', h('strong', 'No email or chat message is sent.'), ' Leave both people and groups empty to apply an alert to everyone.'),
    createForm(users, groups, () => holder.reload(true)), holder);
  return () => holder.dispose();
}

function createForm(users, groups, onDone) {
  const hours = numInput('', { 'aria-label': 'Threshold hours', placeholder: 'e.g. 7.5' });
  const freq = select([['1', 'per day'], ['7', 'per week']], '1', { 'aria-label': 'Frequency' });
  const uSel = new Set(), gSel = new Set();
  const fHours = field('Alert when tracked time is under (hours)', hours), fFreq = field('Measured', freq);
  const hint = h('p.hint');
  const sync = () => { hint.textContent = freq.value === '1' ? 'Daily threshold: up to 24 hours.' : 'Weekly threshold: up to 168 hours (Monday to Sunday).'; };
  freq.addEventListener('change', sync); sync();
  const picker = (label, items, sel) => h('fieldset.pick-list.compact', h('legend.label', label), ...(items.length ? items.map(([id, text]) =>
    h('label.check.pick-row', h('input', { type: 'checkbox', onchange: (e) => (e.target.checked ? sel.add(id) : sel.delete(id)) }), h('span', text))) : [h('p.muted.small', 'None available')]));
  const err = h('div.err-text', { role: 'alert', hidden: true });
  const btn = h('button.btn.btn-primary', { type: 'button', onclick: submit }, icon('plus', 14), 'Create alert');
  async function submit() {
    err.hidden = true;
    const r = validateAlert({ threshold_hours: hours.value, frequency: freq.value, user_ids: [...uSel], group_ids: [...gSel] });
    if (!showErrors({ threshold_hours: fHours, frequency: fFreq }, r.errors)) return;
    btn.disabled = true;
    try { await post(`${tt()}/alerts`, r.body); toast('Alert created'); hours.value = ''; onDone(); } catch (e) { err.textContent = e.message; err.hidden = false; } finally { btn.disabled = false; }
  }
  return h('div.card', h('h3', 'New alert'),
    h('div.form-grid', fHours, fFreq), hint,
    h('div.form-grid', picker('People', users.filter((u) => u.active !== false && !u.inactive).map((u) => [u.uid, u.name || u.email]), uSel), picker('Groups', groups.map((g) => [g.id, g.name]), gSel)),
    err, h('div.row', btn));
}

function render(alerts, users, groups, reload) {
  if (!alerts.length) return h('div.card', emptyState('No alerts', 'Create one above, for example "under 7.5 hours per day".'));
  const gname = (id) => (groups.find((g) => g.id === id) || {}).name || String(id);
  const rows = alerts.map((a) => {
    const d = describeAlert(a, (u) => nameOfUser(users, u), gname);
    return h('tr', h('td', h('strong', d.rule)), h('td', d.who.map((w) => h('span.chip', w))),
      h('td.actions', h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': `Delete alert ${d.rule}`, onclick: async () => {
        if (!(await confirmDialog(`Delete the alert "${d.rule}"?`, { title: 'Delete alert', confirmLabel: 'Delete alert', danger: true }))) return;
        try { await del(`${tt()}/alerts/${a.id}`); toast('Alert deleted'); reload(true); } catch (e) { toastError(e); }
      } }, icon('trash', 14), 'Delete')));
  });
  return h('div.card.flush', tableWrap(table(['Rule', 'Applies to', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Tracking alerts' })));
}
