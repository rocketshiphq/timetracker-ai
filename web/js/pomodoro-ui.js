// Pomodoro widget in the top bar. Focus sessions run a time entry; breaks may be tracked too.
import { h, toast, toastError } from './ui.js';
import { state, on, localStorageGet, localStorageSet } from './state.js';
import { startTimer, stopTimer } from './data.js';
import { newPomodoro, remainingMs, isPhaseOver, formatRemaining, phaseMessage } from './pomodoro.js';
import { chooseRecordingProject } from './components.js';

let pomo = null; // {phase, startedAt, focusMs, breakMs, cycles, entryId?}
let el = null, label = null, btn = null, skip = null;
let changingPhase = false;

function load() { try { pomo = JSON.parse(localStorageGet('tt.pomo') || 'null'); } catch { pomo = null; } }
function save() { localStorageSet('tt.pomo', JSON.stringify(pomo)); }

function notify(msg) {
  toast(msg, { timeout: 10000 });
  if ('Notification' in window && Notification.permission === 'granted') {
    try { navigator.serviceWorker?.getRegistration().then((r) => (r ? r.showNotification('Pomodoro', { body: msg, tag: 'tt-pomodoro' }) : new Notification('Pomodoro', { body: msg }))); } catch { /* ignore */ }
  }
}

async function startFocus() {
  if (changingPhase) return;
  changingPhase = true;
  try {
    const project_id = await chooseRecordingProject('Start focus');
    if (!project_id) return;
    const entry = await startTimer({ description: 'Focus', project_id });
    pomo = { ...newPomodoro(state.prefs, Date.parse(entry.start)), entryId: entry.id, project_id };
  }
  catch (e) { toastError(e); pomo = null; }
  finally { changingPhase = false; }
  save();
  draw();
}
async function endPhase(auto = true) {
  if (!pomo || changingPhase) return;
  changingPhase = true;
  const endAt = pomo.startedAt + (pomo.phase === 'focus' ? pomo.focusMs : pomo.breakMs);
  const was = pomo.phase;
  try {
    if (pomo.entryId != null) await stopTimer(auto ? Math.min(endAt, Date.now()) : Date.now(), pomo.entryId);
    const next = { ...pomo, phase: was === 'focus' ? 'break' : 'focus', startedAt: Date.now(), cycles: was === 'focus' ? pomo.cycles + 1 : pomo.cycles, entryId: null };
    notify(phaseMessage(next));
    pomo = was === 'focus' ? next : null;
    if (pomo?.project_id && state.prefs.pomodoro_track_breaks) {
      pomo.entryId = (await startTimer({ description: 'Break', project_id: pomo.project_id, billable: false })).id;
    }
  } catch (e) {
    toastError(e);
    pomo = null;
  } finally {
    changingPhase = false;
    save();
    draw();
  }
}
async function stopFocus() {
  if (changingPhase) return;
  changingPhase = true;
  try {
    if (pomo?.entryId != null) await stopTimer(Date.now(), pomo.entryId);
    pomo = null;
    save();
    draw();
  } catch (e) { toastError(e); }
  finally { changingPhase = false; }
}

function draw() {
  if (!el) return;
  el.hidden = !state.prefs.pomodoro_enabled;
  if (el.hidden) return;
  if (!pomo) { label.textContent = 'Focus'; btn.textContent = 'Start focus'; skip.hidden = true; el.dataset.phase = ''; return; }
  label.textContent = `${pomo.phase === 'focus' ? 'Focus' : 'Break'} ${formatRemaining(remainingMs(pomo, Date.now()))}`;
  btn.textContent = 'Stop';
  skip.hidden = false; skip.textContent = pomo.phase === 'focus' ? 'Skip to break' : 'Skip break';
  el.dataset.phase = pomo.phase;
}

export function start() {
  load();
  label = h('span.pomo-time.mono', 'Focus');
  btn = h('button.btn.btn-sm', { type: 'button', onclick: () => (pomo ? stopFocus() : startFocus()) }, 'Start focus');
  skip = h('button.btn.btn-sm.btn-ghost', { type: 'button', hidden: true, onclick: () => endPhase(false) }, 'Skip');
  el = h('div.pomo', { 'aria-label': 'Pomodoro timer', hidden: true }, label, btn, skip);
  document.querySelector('.topbar-right').prepend(el);
  on('prefs', draw);
  on('entry-id', ({ previous, id }) => {
    if (pomo?.entryId === previous) { pomo.entryId = id; save(); }
  });
  setInterval(() => { if (pomo && isPhaseOver(pomo, Date.now())) endPhase(true); else draw(); }, 1000);
  draw();
}
