// Searchable, keyboard-usable multi-select dropdown built on ui.popover.
import { h, icon, popover } from '../ui.js';

let uid = 0;

/**
 * multiSelect({label, options: [{value, label, sub?, color?}], selected: [], onChange(values), noun})
 * -> {el, setOptions(opts), setSelected(values), getSelected()}
 * Button shows "<label>" when nothing is selected (meaning "all"), the single name, or "<label> (n)".
 */
export function multiSelect({ label, options = [], selected = [], onChange = () => {}, noun = label.toLowerCase(), applyOnChange = true }) {
  let opts = options;
  let sel = new Set(selected);
  let pop = null;
  const id = `ms-${++uid}`;
  const text = h('span.ms-text');
  const btn = h('button.btn.ms-btn', {
    type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    onclick: () => (pop ? pop.close() : open()),
    onkeydown: (e) => { if (e.key === 'ArrowDown' && !pop) { e.preventDefault(); open(); } },
  }, text, icon('chevD', 14));
  const root = h('div.ms', btn);

  function summary() {
    if (!sel.size) return [h('span.ms-label', label), h('span.ms-value', 'All')];
    const names = opts.filter((o) => sel.has(o.value)).map((o) => o.label);
    return [h('span.ms-label', label), h('span.ms-value.on', names.length === 1 ? names[0] : `${sel.size} selected`)];
  }
  function refreshBtn() {
    text.replaceChildren(...summary());
    btn.classList.toggle('active', sel.size > 0);
    btn.setAttribute('aria-label', `${label}: ${sel.size ? `${sel.size} selected` : 'all'}`);
  }

  function open() {
    const search = h('input.input.input-sm', { type: 'search', placeholder: `Search ${noun}`, 'aria-label': `Search ${noun}`, 'aria-controls': `${id}-list`, autocomplete: 'off' });
    const list = h('div.ms-list', { id: `${id}-list`, role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': label });
    const count = h('span.muted.small', { role: 'status' });
    let active = -1;
    let draft = new Set(sel);
    const apply = () => { sel = new Set(draft); refreshBtn(); onChange([...sel]); };
    const rows = () => [...list.querySelectorAll('.ms-opt')];
    const setActive = (i) => {
      const r = rows();
      if (!r.length) { active = -1; return; }
      active = (i + r.length) % r.length;
      r.forEach((x, k) => x.classList.toggle('active', k === active));
      r[active].scrollIntoView({ block: 'nearest' });
      search.setAttribute('aria-activedescendant', r[active].id);
    };
    const toggle = (value) => {
      if (draft.has(value)) draft.delete(value); else draft.add(value);
      if (applyOnChange) apply();
      paint();
    };
    function paint() {
      const q = search.value.trim().toLowerCase();
      const shown = opts.filter((o) => !q || o.label.toLowerCase().includes(q) || (o.sub || '').toLowerCase().includes(q));
      list.replaceChildren(...shown.map((o, i) => h('div.ms-opt', {
        id: `${id}-o${i}`, role: 'option', 'aria-selected': String(draft.has(o.value)), class: draft.has(o.value) ? 'sel' : '',
        onmousedown: (e) => e.preventDefault(), onclick: () => { toggle(o.value); search.focus(); },
      }, h('span.ms-box', draft.has(o.value) && icon('check', 12)),
      o.color && h('span.dot', { style: { background: o.color } }),
      h('span.ms-name', o.label), o.sub && h('span.muted.small', o.sub))));
      if (!shown.length) list.append(h('div.muted.small.ms-none', `No ${noun} match`));
      count.textContent = draft.size ? `${draft.size} selected` : `All ${noun}`;
      clear.disabled = !draft.size;
      active = -1; search.removeAttribute('aria-activedescendant');
    }
    search.addEventListener('input', () => { paint(); setActive(0); });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active < 0 ? -1 : active - 1); }
      else if (e.key === 'Enter' || (e.key === ' ' && active >= 0 && !search.value)) {
        e.preventDefault();
        const r = rows();
        if (active >= 0 && r[active]) r[active].click();
      } else if (e.key === 'Home' && active >= 0) { e.preventDefault(); setActive(0); }
      else if (e.key === 'End' && active >= 0) { e.preventDefault(); setActive(rows().length - 1); }
    });
    const clear = h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => {
      draft = new Set();
      if (applyOnChange) apply();
      paint();
      search.focus();
    } }, 'Clear');
    const done = !applyOnChange && h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => {
      apply();
      pop.close();
      btn.focus();
    } }, 'Apply');
    const content = h('div.ms-pop', h('div.ms-head', search), list, h('div.ms-foot', count, h('div.row', clear, done)));
    pop = popover(btn, content, { width: Math.max(290, btn.offsetWidth), onClose: () => { pop = null; btn.setAttribute('aria-expanded', 'false'); } });
    btn.setAttribute('aria-expanded', 'true');
    paint();
    search.focus();
  }

  refreshBtn();
  return {
    el: root,
    setOptions(o) { opts = o; refreshBtn(); },
    setSelected(v) { sel = new Set(v); refreshBtn(); },
    getSelected: () => [...sel],
  };
}
