// Goals panel: progress bars from /tt/v1/me/goals plus create/delete.
import { h, icon, iconButton, openDialog, toast, toastError, confirmDialog, debounce } from './ui.js';
import { state, on } from './state.js';
import { get, post, del } from './api.js';
import { fmtDur } from './fmt.js';
import { parseDuration } from './duration.js';

export function createGoalsPanel(container) {
  const root = h('div.goals', { 'aria-label': 'Goals' });
  container.append(root);
  let goals = [];
  async function load() {
    try { goals = await get('/tt/v1/me/goals'); } catch (e) { if (!e.network) console.warn(e); }
    render();
  }
  function render() {
    root.replaceChildren(...goals.map((g) => {
      const pct = Math.min(100, g.progress_pct || 0);
      const less = g.comparison === 'less_than';
      return h('div.goal', { class: `${g.met && !less ? 'met' : ''} ${less && !g.met ? 'over' : ''}` },
        h('div.goal-head', h('strong.grow', g.name), h('span.chip', g.recurrence === 'weekly' ? 'Weekly' : 'Daily'), iconButton('trash', `Delete goal ${g.name}`, () => remove(g))),
        h('div.goal-bar', { role: 'progressbar', 'aria-valuenow': String(Math.round(pct)), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': g.name }, h('span', { style: { width: `${pct}%` } })),
        h('div.small.muted', `${fmtDur(g.tracked_seconds)} of ${less ? 'at most ' : ''}${fmtDur(g.target_seconds)}${g.met ? (less ? ' - within limit' : ' - reached') : less ? ' - over limit' : ''}`));
    }), h('button.btn.btn-sm.btn-ghost', { type: 'button', style: { alignSelf: 'center' }, onclick: add }, icon('plus', 14), goals.length ? 'Add goal' : 'Set a goal'));
  }
  async function remove(g) {
    if (!await confirmDialog(`Delete the goal "${g.name}"?`, { confirmLabel: 'Delete', danger: true })) return;
    try { await del(`/tt/v1/me/goals/${g.id}`); await load(); } catch (e) { toastError(e); }
  }
  async function add() {
    const name = h('input.input', { type: 'text', placeholder: 'e.g. Focus time', 'aria-label': 'Goal name' });
    const target = h('input.input', { type: 'text', value: '6h', 'aria-label': 'Target duration' });
    const sel = (opts, aria) => h('select.input', { 'aria-label': aria }, opts.map(([v, t]) => h('option', { value: v }, t)));
    const rec = sel([['daily', 'Per day'], ['weekly', 'Per week']], 'Recurrence');
    const cmp = sel([['more_than', 'At least'], ['less_than', 'At most']], 'Comparison');
    const checks = (items, label) => h('div.field', h('span.label', label), h('div.check-list', items.length ? items.map((i) => h('label.check', h('input', { type: 'checkbox', value: i.id }), i.name)) : h('span.muted.small', 'None available')));
    const projBox = checks(state.projects.filter((p) => p.active !== false), 'Only these projects (none = all)');
    const tagBox = checks(state.tags, 'Only these tags (none = all)');
    const err = h('div.err-text', { role: 'alert' });
    const v = await openDialog({
      title: 'New goal',
      body: h('div', h('label.field', h('span.label', 'Name'), name), h('div.form-grid', h('label.field', h('span.label', 'Target'), target), h('label.field', h('span.label', 'Comparison'), cmp), h('label.field', h('span.label', 'Period'), rec)),
        projBox, tagBox, err),
      actions: [{ label: 'Cancel', value: false }, { label: 'Create goal', value: true, primary: true, validate: () => {
        if (!name.value.trim()) { err.textContent = 'Give the goal a name'; return false; }
        const t = parseDuration(target.value);
        if (!t || t <= 0) { err.textContent = 'Enter a target such as 6h, 1:30 or 7.5'; return false; }
        return true;
      } }],
    });
    if (!v) return;
    const ids = (box) => [...box.querySelectorAll('input:checked')].map((i) => Number(i.value));
    try {
      await post('/tt/v1/me/goals', { workspace_id: state.wid, name: name.value.trim(), target_seconds: parseDuration(target.value), recurrence: rec.value, comparison: cmp.value,
        project_ids: ids(projBox), tag_ids: ids(tagBox) });
      toast('Goal created'); await load();
    } catch (e) { toastError(e); }
  }
  const soon = debounce(load, 5000);
  const off = on('entries', soon);
  load();
  return { destroy() { off(); root.remove(); } };
}
