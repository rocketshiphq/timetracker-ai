// Idle detection: Idle Detection API when permitted, otherwise input/visibility heuristics.
import { h, openDialog, toast, toastError } from './ui.js';
import { state, on } from './state.js';
import { cache, updateEntry, stopTimer, startTimer, splitEntry, entryFields } from './data.js';
import { idleStart, planIdleChoice } from './idle.js';
import { isRunning, startMs } from './entries.js';
import { fmtClockMs } from './fmt.js';
import { formatDuration } from './duration.js';
import { chooseRecordingProject } from './components.js';

let lastInput = Date.now();
let idleSince = null;      // ms when the idle period started
let dialogOpen = false;
let detector = null;

export async function requestIdlePermission() {
  if (!('IdleDetector' in window)) return 'unsupported';
  try { return await window.IdleDetector.requestPermission(); } catch { return 'denied'; }
}

function enabled() { return !!state.prefs.idle_detection && !!state.current; }

async function startDetector() {
  if (detector || !('IdleDetector' in window)) return;
  try {
    const perm = await navigator.permissions.query({ name: 'idle-detection' });
    if (perm.state !== 'granted') return;
    const d = new window.IdleDetector();
    d.addEventListener('change', () => {
      if (!enabled()) return;
      if (d.userState === 'idle' && !idleSince) idleSince = Date.now() - Math.max(60, state.prefs.idle_minutes * 60) * 1000;
      else if (d.userState === 'active' && idleSince) askUser();
    });
    await d.start({ threshold: Math.max(60000, state.prefs.idle_minutes * 60000) });
    detector = d;
  } catch { detector = null; }
}

function onInput() {
  const now = Date.now();
  if (!idleSince && enabled()) {
    const s = idleStart({ lastInputMs: lastInput, nowMs: now, idleMinutes: state.prefs.idle_minutes || 5 });
    if (s !== null && !detector) idleSince = s;
  }
  lastInput = now;
  if (idleSince && enabled() && !dialogOpen) askUser();
}

async function askUser() {
  const since = idleSince; idleSince = null;
  const cur = state.current;
  if (!since || !cur || dialogOpen) return;
  if (since <= startMs(cur)) return;
  dialogOpen = true;
  const now = Date.now();
  const choice = await openDialog({
    title: `You've been idle since ${fmtClockMs(since)}`,
    body: h('div', h('p', `You were away for ${formatDuration((now - since) / 1000, 'short')} while "${cur.description || 'your timer'}" kept running. What should happen to that time?`)),
    actions: [
      { label: 'Keep idle time', value: 'keep', primary: true },
      { label: 'Discard idle time', value: 'discard' },
      { label: 'Discard and continue', value: 'discard_continue' },
      { label: 'Add idle time as a new entry', value: 'add_entry' },
    ],
  });
  dialogOpen = false;
  lastInput = Date.now();
  await apply(choice || 'keep', since, now, cur);
}

async function apply(choice, since, now, cur) {
  if (!cache.has(cur.id) || !isRunning(cache.get(cur.id))) return;
  const steps = planIdleChoice(choice, { idleStartMs: since, nowMs: now, needsProject: !cur.project_id });
  let second;
  try {
    let project_id = cur.project_id;
    if (!project_id && steps.some((s) => s.op === 'start_copy' || s.op === 'split')) {
      project_id = await chooseRecordingProject('Continue timer', cur.workspace_id);
      const current = cache.get(cur.id);
      if (!project_id || !current || !isRunning(current) || current.project_id) return;
    }
    for (const s of steps) {
      if (s.op === 'assign_project') {
        // Required fields are checked when stopping the original timer.
        const updated = await updateEntry(cur.id, { project_id });
        if (!updated || !isRunning(updated)) return;
      } else if (s.op === 'stop' && s.target === 'second') {
        if (second) await stopTimer(s.at, second.id);
      } else if (s.op === 'stop') await stopTimer(s.at, cur.id);
      else if (s.op === 'start_copy') await startTimer({ ...entryFields(cur), project_id, billable: cur.billable }, s.at, cur.workspace_id);
      else if (s.op === 'split') [, second] = await splitEntry(cur.id, s.at, project_id);
    }
    if (choice === 'discard') toast('Idle time discarded. The timer was stopped at the start of the idle period.');
    if (choice === 'discard_continue') toast('Idle time discarded. The timer continues.');
    if (choice === 'add_entry') toast('Idle time saved as a separate entry.');
  } catch (e) { toastError(e); }
}

export function start() {
  for (const ev of ['mousemove', 'keydown', 'pointerdown', 'touchstart', 'wheel']) window.addEventListener(ev, throttled(onInput), { passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) onInput(); });
  setInterval(() => {
    if (!enabled() || idleSince || detector) return;
    const s = idleStart({ lastInputMs: lastInput, nowMs: Date.now(), idleMinutes: state.prefs.idle_minutes || 5 });
    if (s !== null) idleSince = s;
  }, 15000);
  on('prefs', () => { if (state.prefs.idle_detection) startDetector(); });
  startDetector();
}

function throttled(fn) {
  let t = 0;
  return (e) => {
    const now = Date.now();
    if (idleSince || now - t > 1000) { t = now; fn(e); }
  };
}
// exposed for tests / debugging
export const _internals = { get idleSince() { return idleSince; }, set idleSince(v) { idleSince = v; }, askUser };
