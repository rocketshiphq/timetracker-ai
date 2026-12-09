// Global keyboard shortcuts, help dialog and quick search (Cmd/Ctrl+K).
import { h, openDialog, isDialogOpen, toastError } from './ui.js';
import { state } from './state.js';
import { mapShortcut, SHORTCUT_HELP } from './shortcuts.js';
import { navigate, pathInfo } from './router.js';
import { bus } from './bus.js';
import { continueLatest, stopRunning, startFavoriteAt, continueEntry, startWith } from './commands.js';
import { entriesList } from './data.js';
import { quickSearch } from './entries.js';
import { projectChip } from './components.js';

function dispatch(cmd) {
  if (['new', 'manual', 'cycleView', 'prev', 'next', 'today', 'goto'].includes(cmd.action)) {
    if (pathInfo().section !== 'track') {
      navigate('track');
      setTimeout(() => bus.emit(cmd), 400);
      return;
    }
    bus.emit(cmd);
    return;
  }
  switch (cmd.action) {
    case 'stop': stopRunning(); break;
    case 'continue': continueLatest(); break;
    case 'favorite': startFavoriteAt(cmd.index); break;
    case 'help': showHelp(); break;
    case 'quicksearch': quickSearchDialog(); break;
    default: break;
  }
}
export { dispatch };

export function showHelp() {
  openDialog({
    title: 'Keyboard shortcuts',
    body: h('div', h('table.table', h('tbody', SHORTCUT_HELP.map(([k, d]) => h('tr', h('td', h('span.kbd', k)), h('td', d))))),
      !state.prefs.keyboard_shortcuts && h('p.muted', 'Single-key shortcuts are turned off. Enable them in Settings. Ctrl/Cmd + K always works.')),
  });
}

export function quickSearchDialog() {
  if (document.querySelector('dialog.qs')) return;
  const input = h('input.input', { type: 'search', placeholder: 'Search entries, projects and actions', 'aria-label': 'Quick search', role: 'combobox', 'aria-expanded': 'true' });
  const list = h('div.qs-list', { role: 'listbox' });
  let results = [], idx = 0, closeFn = null;
  const actions = [
    { label: 'Start a new entry', run: () => dispatch({ action: 'new' }) },
    { label: 'Stop the running timer', run: () => stopRunning() },
    { label: 'Continue the latest entry', run: () => continueLatest() },
    { label: 'Toggle manual mode', run: () => dispatch({ action: 'manual' }) },
    { label: 'Go to Timer', run: () => navigate('track') }, { label: 'Go to Reports', run: () => navigate('reports/summary') },
    { label: 'Go to Dashboard', run: () => navigate('dashboard') }, { label: 'Go to Settings', run: () => navigate('settings') },
    { label: 'Show keyboard shortcuts', run: () => showHelp() },
    state.admin && { label: 'Go to Admin', run: () => navigate('admin/members') },
  ].filter(Boolean);
  const draw = () => {
    results = quickSearch(input.value, { entries: entriesList(), projects: state.projects, actions });
    idx = Math.min(idx, Math.max(results.length - 1, 0));
    list.replaceChildren(...results.map((r, i) => h('button.qs-item', { type: 'button', role: 'option', class: i === idx ? 'active' : '', onclick: () => choose(r) },
      h('span.chip', r.type), h('span.grow', r.type === 'entry' ? `Continue: ${r.label}` : r.type === 'project' ? `Start on project: ${r.label}` : r.label),
      r.type === 'entry' && r.entry.project_id ? projectChip(r.entry) : null)));
    if (!results.length) list.append(h('div.picker-empty.muted', 'No results'));
  };
  const choose = (r) => {
    closeFn && closeFn();
    if (r.type === 'action') r.run();
    else if (r.type === 'entry') continueEntry(r.entry);
    else if (r.type === 'project') startWith({ project_id: r.project.id });
  };
  input.addEventListener('input', () => { idx = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(idx + 1, results.length - 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(idx - 1, 0); draw(); }
    else if (e.key === 'Enter' && results[idx]) { e.preventDefault(); choose(results[idx]); }
  });
  draw();
  openDialog({ title: 'Quick search', body: h('div', input, list), actions: [{ label: 'Close', value: true }],
    onOpen: (dlg, close) => { dlg.classList.add('qs'); closeFn = () => close(true); input.focus(); } }).catch(toastError);
}

export function start() {
  document.addEventListener('keydown', (e) => {
    const cmd = mapShortcut(e, { enabled: state.prefs.keyboard_shortcuts !== false, dialogOpen: isDialogOpen() });
    if (!cmd) return;
    if (cmd.action === 'quicksearch' && isDialogOpen() && document.querySelector('dialog.qs')) { e.preventDefault(); return; }
    e.preventDefault();
    dispatch(cmd);
  });
}
