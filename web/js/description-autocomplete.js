import { entriesList } from './data.js';
import { suggestDescriptions } from './entries.js';
import { state } from './state.js';
import { h } from './ui.js';

let nextListId = 0;

/** Complete an existing entry's description without changing its project or tags. */
export function descriptionAutocomplete(input, { entry, onInput, onPick = onInput }) {
  const id = `entry-descriptions-${++nextListId}`;
  const list = h('div.tb-suggest', { id, role: 'listbox', hidden: true });
  const wrap = h('div.entry-description-field', input, list);
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', id);
  let values = [], selected = -1;

  function hide() {
    list.hidden = true;
    list.replaceChildren();
    selected = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function pick(value) {
    input.value = value;
    hide();
    onPick?.();
  }
  input.setAttribute('aria-expanded', 'false');
  input.addEventListener('input', (event) => {
    hide();
    onInput?.();
    const query = input.value.trim().toLowerCase();
    if (!query || event?.isComposing) return;
    const target = entry();
    const history = entriesList().filter((item) => item.id !== target.id &&
      item.workspace_id === (target.workspace_id ?? state.wid) &&
      item.user_id === state.user?.id && item.description?.trim().toLowerCase() !== query);
    const unique = new Map();
    for (const match of suggestDescriptions(history, query)) {
      const description = match.description.trim();
      if (!unique.has(description.toLowerCase())) unique.set(description.toLowerCase(), description);
    }
    values = [...unique.values()];
    if (!values.length) return;
    list.replaceChildren(...values.map((value, index) => h('button.tb-sug', {
      id: `${id}-${index}`, type: 'button', role: 'option', tabindex: '-1', 'aria-selected': 'false',
      onmousedown: (event) => event.preventDefault(), onclick: () => pick(value),
    }, value)));
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  });
  input.addEventListener('blur', hide);
  input.addEventListener('keydown', (event) => {
    if (list.hidden || event.isComposing) return;
    if (event.key === 'Escape' || (event.key === 'Enter' && selected >= 0)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') hide();
      else pick(values[selected]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      selected = event.key === 'ArrowDown' ? (selected + 1) % values.length
        : (selected <= 0 ? values.length - 1 : selected - 1);
      [...list.children].forEach((option, index) => {
        option.classList.toggle('active', index === selected);
        option.setAttribute('aria-selected', String(index === selected));
      });
      input.setAttribute('aria-activedescendant', `${id}-${selected}`);
      list.children[selected].scrollIntoView({ block: 'nearest' });
    }
  });
  return wrap;
}
