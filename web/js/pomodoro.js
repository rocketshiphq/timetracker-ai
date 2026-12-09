// Pomodoro state machine (pure).

export function newPomodoro(prefs, nowMs) {
  return { phase: 'focus', startedAt: nowMs, focusMs: (prefs.pomodoro_focus_minutes || 25) * 60000, breakMs: (prefs.pomodoro_break_minutes || 5) * 60000, cycles: 0 };
}
export function phaseLength(p) { return p.phase === 'focus' ? p.focusMs : p.breakMs; }
export function remainingMs(p, nowMs) { return Math.max(0, p.startedAt + phaseLength(p) - nowMs); }
export function isPhaseOver(p, nowMs) { return remainingMs(p, nowMs) === 0; }
export function nextPhase(p, nowMs) {
  return { ...p, phase: p.phase === 'focus' ? 'break' : 'focus', startedAt: nowMs, cycles: p.phase === 'focus' ? p.cycles + 1 : p.cycles };
}
export function formatRemaining(ms) {
  const s = Math.ceil(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
export function phaseMessage(p) {
  return p.phase === 'focus' ? 'Break is over. Time to focus.' : `Focus session done. Take a ${Math.round(p.breakMs / 60000)} minute break.`;
}
