// Keyboard shortcut mapping (pure). Returns an action descriptor or null.

const TYPING = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function isTypingTarget(target) {
  if (!target) return false;
  return TYPING.has(target.tagName) || !!target.isContentEditable;
}

/** ev: {key, ctrlKey, metaKey, altKey, shiftKey, target}. enabled: keyboard_shortcuts preference. */
export function mapShortcut(ev, { enabled = true, dialogOpen = false } = {}) {
  const key = ev.key;
  if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && key && key.toLowerCase() === 'k') return { action: 'quicksearch' };
  if (!enabled || dialogOpen) return null;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return null;
  if (isTypingTarget(ev.target)) return null;
  switch (key) {
    case 'n': return { action: 'new' };
    case 's': return { action: 'stop' };
    case 'c': return { action: 'continue' };
    case 'm': return { action: 'manual' };
    case 'v': return { action: 'cycleView' };
    case '?': return { action: 'help' };
    case 'ArrowLeft': return { action: 'prev' };
    case 'ArrowRight': return { action: 'next' };
    case 't': return { action: 'today' };
    default:
      if (/^[1-9]$/.test(key)) return { action: 'favorite', index: Number(key) - 1 };
      return null;
  }
}

export const SHORTCUT_HELP = [
  ['n', 'New entry (focus description)'], ['s', 'Stop when only one timer is running'], ['c', 'Continue the latest entry'],
  ['m', 'Toggle manual mode'], ['v', 'Cycle list, week and day views'], ['1-9', 'Start favourite 1 to 9'],
  ['t', 'Go to today'], ['Left / Right', 'Previous / next period'], ['Ctrl/Cmd + K', 'Quick search'], ['?', 'Show this help'],
];

const VIEWS = ['list', 'week', 'day'];
export function nextView(v) { return VIEWS[(VIEWS.indexOf(v) + 1) % VIEWS.length]; }
