// Shared report filter bar, with compatibility for older saved filters.
import { h, icon, iconButton, debounce, menu } from '../ui.js';
import { state } from '../state.js';
import { PERIODS, resolvePeriod, detectPeriod, shiftRange, validRange, weekWindow } from './ranges.js';
import { multiSelect } from './multiselect.js';
import { projectColor } from './lookup.js';
import { MAX_ADVANCED_RULES } from './model.js';
import { todayKey } from '../fmt.js';

/**
 * filterBar({f, weekly, groups, onChange}) -> {el, sync()}
 * f is mutated in place and onChange() is called after every edit.
 */
export function filterBar({ f, weekly = false, groups = [], onChange }) {
  const fdow = () => state.prefs.first_day_of_week ?? 1;
  const periods = weekly ? PERIODS.filter((p) => ['this_week', 'last_week', 'custom'].includes(p.id)) : PERIODS;

  const periodText = h('span');
  let periodMenu;
  const periodButton = h('button.btn.ms-btn.rp-period-button', {
    type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    onclick: () => periodMenu ? periodMenu.close() : openPeriods(),
    onkeydown: (event) => {
      if (event.key === 'ArrowDown' && !periodMenu) { event.preventDefault(); openPeriods(); }
    },
  }, periodText, icon('chevD', 14));
  function openPeriods() {
    periodMenu = menu(periodButton, periods.map(({ id, label }) => ({
      label, checked: f.period === id,
      onclick: () => {
        f.period = id;
        if (id !== 'custom') Object.assign(f, resolvePeriod(id, todayKey(), fdow()));
        changed();
        periodButton.focus();
      },
    })), {
      align: 'left',
      onClose: () => { periodMenu = null; periodButton.setAttribute('aria-expanded', 'false'); },
    });
    periodButton.setAttribute('aria-expanded', 'true');
  }
  const fromIn = h('input.input.input-sm', { type: 'date', 'aria-label': 'From date', onchange: () => dateEdit() });
  const toIn = h('input.input.input-sm', { type: 'date', 'aria-label': 'To date', onchange: () => dateEdit() });
  function dateEdit() {
    if (!validRange(fromIn.value, toIn.value)) {
      if (fromIn.value && toIn.value && fromIn.value > toIn.value) { toIn.value = fromIn.value; } else { sync(); return; }
    }
    f.from = fromIn.value; f.to = toIn.value; f.period = 'custom';
    changed();
  }
  const shift = (dir) => {
    const r = weekly ? shiftRange(f.from, weekWindow(f.from, fdow()).to, dir) : shiftRange(f.from, f.to, dir);
    f.from = r.from; f.to = r.to; f.period = 'custom';
    changed();
  };
  const prev = iconButton('chevL', weekly ? 'Previous week' : 'Previous period', () => shift(-1));
  const next = iconButton('chevR', weekly ? 'Next week' : 'Next period', () => shift(1));

  const mk = (label, key, options, noun) => multiSelect({
    label, options, selected: f[key], noun, applyOnChange: false,
    onChange: (v) => { f[key] = v.map(Number); changed(); },
  });
  const sorted = (opts) => opts.sort((a, b) => a.label.localeCompare(b.label));
  const projectOpts = sorted(state.projects.map((p) => ({
    value: p.id, label: p.name, sub: p.active === false ? 'Archived' : '', color: projectColor(p.id),
  })));
  const memberOpts = sorted(state.members.map((m) => ({
    value: m.id, label: m.fullname || m.email || String(m.id),
    sub: m.inactive || m.is_active === false || m.active === false ? 'Inactive' : '',
  })));
  const activeOrSelected = (opts, selected) => opts.filter((option) => !option.sub || selected.includes(option.value));
  const options = {
    projects: [{ value: 0, label: 'Without project' }, ...activeOrSelected(projectOpts, f.projects)],
    tasks: [{ value: 0, label: 'Without task' }, ...sorted(state.tasks.filter((t) => t.active !== false).map((t) => ({ value: t.id, label: t.name })))],
    users: activeOrSelected(memberOpts, f.users),
  };
  const msProjects = mk('Projects', 'projects', options.projects, 'projects');
  const msTasks = mk('Tasks', 'tasks', options.tasks, 'tasks');
  const msUsers = state.admin ? mk('Members', 'users', options.users, 'members') : null;
  const msGroups = state.admin && groups.length ? mk('Teams', 'groups', groups.map((g) => ({ value: g.id, label: g.name })), 'teams') : null;

  const q = h('input.input.input-sm', { type: 'search', placeholder: 'Description contains', 'aria-label': 'Description contains', oninput: debounce(() => { f.q = q.value; changed(); }, 400) });

  const reset = h('button.btn.btn-link', { type: 'button', onclick: () => {
    Object.assign(f, { users: [], groups: [], projects: [], clients: [], tasks: [], tags: [], billable: 'all', q: '', advanced: null });
    advanced.reset(); changed();
  } }, 'Clear filters');

  const advanced = advancedFilters(f, options, changed);

  const legacyFields = ['billable', 'clients', 'tags'];
  const legacy = h('div.rp-row', h('span.muted.small', 'This report uses older filters.'),
    h('button.btn.btn-link', { type: 'button', onclick: () => {
      Object.assign(f, { billable: 'all', clients: [], tags: [] });
      if (f.advanced) {
        const rules = f.advanced.rules.filter((rule) => !legacyFields.includes(rule.field));
        f.advanced = rules.length ? { ...f.advanced, rules } : null;
      }
      advanced.reset(); changed();
    } }, 'Remove legacy filters'));

  function changed() { sync(); onChange(); }
  function sync() {
    if (weekly && f.period === 'custom') { const w = weekWindow(f.from, fdow()); f.from = w.from; f.to = w.to; f.period = detectPeriod(f.from, f.to, todayKey(), fdow()); }
    if (weekly && !['this_week', 'last_week', 'custom'].includes(f.period)) { const w = weekWindow(f.from, fdow()); f.from = w.from; f.to = w.to; f.period = detectPeriod(f.from, f.to, todayKey(), fdow()); }
    periodText.textContent = periods.find((period) => period.id === f.period)?.label || 'Custom';
    periodButton.setAttribute('aria-label', `Period: ${periodText.textContent}`);
    fromIn.value = f.from; toIn.value = f.to;
    toIn.disabled = weekly;
    toIn.hidden = weekly;
    fromIn.setAttribute('aria-label', weekly ? 'Week containing' : 'From date');
    msProjects.setSelected(f.projects); msTasks.setSelected(f.tasks);
    msUsers && msUsers.setSelected(f.users); msGroups && msGroups.setSelected(f.groups);
    if (document.activeElement !== q) q.value = f.q;
    reset.hidden = !(f.users.length || f.groups.length || f.projects.length || f.clients.length || f.tasks.length || f.tags.length || f.billable !== 'all' || f.q || f.advanced);
    legacy.hidden = f.billable === 'all' && !f.clients.length && !f.tags.length && !f.advanced?.rules.some((rule) => legacyFields.includes(rule.field));
    advanced.sync();
  }
  sync();

  const el = h('div.card.rp-filters', { role: 'group', 'aria-label': 'Report filters' },
    h('div.rp-row',
      h('div.rp-period', prev, periodButton, next, fromIn, !weekly && h('span.muted', { 'aria-hidden': 'true' }, 'to'), toIn)),
    h('div.rp-row.rp-multis', msGroups && msGroups.el, msUsers && msUsers.el, msProjects.el, msTasks.el, h('div.rp-q', icon('search', 14), q), reset), legacy, advanced.el);
  return { el, sync };
}


function advancedFilters(f, options, onChange) {
  const fields = { description: 'Description', projects: 'Project', tasks: 'Task' };
  if (state.admin || f.advanced?.rules?.some?.((rule) => rule?.field === 'users')) fields.users = 'Member';
  const summary = h('summary');
  const mode = h('select.input.input-sm', { 'aria-label': 'Match advanced rules' },
    h('option', { value: 'all' }, 'Match all rules (AND)'), h('option', { value: 'any' }, 'Match any rule (OR)'));
  const rows = h('div.rp-rule-list');
  const defaultRow = () => ({ field: 'description', op: 'contains', value: '' });
  const legacyRules = () => f.advanced?.rules?.filter((rule) => ['billable', 'clients', 'tags'].includes(rule.field)) || [];
  let draft = [];
  const add = h('button.btn.btn-sm', { type: 'button', onclick: () => {
    draft.push(defaultRow());
    render();
    rows.lastElementChild.querySelector('select').focus();
  } }, 'Add rule');
  const form = h('form.rp-rule-form', { onsubmit: (event) => {
    event.preventDefault();
    const rules = [...legacyRules(), ...draft].map((rule) => ({ ...rule }));
    if (!rules.length) return;
    f.advanced = { match: mode.value, rules };
    onChange();
  } }, h('div.rp-row', mode), rows,
  h('div.rp-row', add, h('button.btn.btn-sm.btn-primary', { type: 'submit' }, 'Apply rules'),
    h('button.btn.btn-link', { type: 'button', onclick: () => {
      f.advanced = null;
      reset();
      onChange();
    } }, 'Clear rules')));
  const el = h('details.rp-advanced', { open: !!f.advanced }, summary,
    h('p.hint', 'Entries must also match the filters above.'), form);

  function render() {
    rows.replaceChildren(...draft.map((rule, index) => {
      const field = h('select.input.input-sm', { 'aria-label': `Rule ${index + 1} field`, onchange: () => {
        Object.assign(rule, {
          field: field.value,
          op: field.value === 'description' ? 'contains' : 'is',
          value: '',
        });
        render();
        rows.children[index].querySelector('select').focus();
      } }, Object.entries(fields).map(([value, label]) => h('option', { value, selected: value === rule.field }, label)));
      const ops = rule.field === 'description' ? [['contains', 'contains'], ['not_contains', 'does not contain']] : [['is', 'is'], ['is_not', 'is not']];
      const op = h('select.input.input-sm', { 'aria-label': `Rule ${index + 1} operator`, onchange: () => { rule.op = op.value; } },
        ops.map(([value, label]) => h('option', { value, selected: value === rule.op }, label)));
      const valueLabel = `Rule ${index + 1} value`;
      let value;
      if (rule.field === 'description') {
        value = h('input.input.input-sm', { type: 'text', required: true, maxlength: 200, 'aria-label': valueLabel, value: rule.value, oninput: () => {
          rule.value = value.value.trim();
          value.setCustomValidity(rule.value ? '' : 'Enter a description.');
        } });
      } else {
        const choices = [...options[rule.field]];
        if (rule.value !== '' && !choices.some((choice) => choice.value === rule.value)) {
          choices.push({ value: rule.value, label: `${fields[rule.field]} ${rule.value}` });
        }
        value = h('select.input.input-sm', { required: true, 'aria-label': valueLabel, onchange: () => {
          rule.value = choices.find((choice) => String(choice.value) === value.value)?.value ?? '';
        } }, h('option', { value: '', selected: rule.value === '' }, 'Choose a value'),
        choices.map((choice) => h('option', { value: String(choice.value), selected: choice.value === rule.value }, choice.sub ? `${choice.label} · ${choice.sub}` : choice.label)));
      }
      return h('div.rp-row.rp-rule', field, op, value, h('button.btn.btn-link', {
        type: 'button', 'aria-label': `Remove rule ${index + 1}`, onclick: () => {
          draft.splice(index, 1);
          if (!draft.length && !legacyRules().length) draft.push(defaultRow());
          render();
          const row = rows.children[index] || rows.lastElementChild;
          if (row) row.querySelector('select').focus();
          else add.focus();
        },
      }, 'Remove'));
    }));
    add.disabled = draft.length + legacyRules().length >= MAX_ADVANCED_RULES;
  }
  function sync() {
    const count = f.advanced?.rules?.length;
    summary.textContent = count ? `Advanced filters (${count})` : 'Advanced filters';
  }
  function reset() {
    const saved = Array.isArray(f.advanced?.rules) ? f.advanced.rules : [];
    draft = saved.filter((rule) => rule && Object.hasOwn(fields, rule.field)).slice(0, MAX_ADVANCED_RULES).map((rule) => ({ ...rule }));
    if (!draft.length && !legacyRules().length) draft.push(defaultRow());
    mode.value = f.advanced?.match === 'any' ? 'any' : 'all';
    render();
    sync();
  }
  reset();
  return { el, reset, sync };
}
