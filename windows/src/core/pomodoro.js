'use strict';
// Focus/break interval state machine (pure). Port of Pomodoro.swift. Times are epoch ms.

const Phase = Object.freeze({ IDLE: 'idle', FOCUS: 'focus', AWAITING_BREAK: 'awaitingBreak', ON_BREAK: 'onBreak', AWAITING_FOCUS: 'awaitingFocus' });
const Effect = Object.freeze({
  NOTIFY_FOCUS_COMPLETE: 'notifyFocusComplete', NOTIFY_BREAK_COMPLETE: 'notifyBreakComplete',
  START_FOCUS_ENTRY: 'startFocusEntry', STOP_ENTRY: 'stopEntry', START_BREAK_ENTRY: 'startBreakEntry', PLAY_SOUND: 'playSound',
});

class PomodoroMachine {
  constructor({ focusMinutes = 25, breakMinutes = 5, autoStartBreak = true, autoStartFocus = false, trackBreaks = false } = {}) {
    this.phase = Phase.IDLE;
    this.phaseStart = null;
    this.completedFocus = 0;
    this.configure({ focusMinutes, breakMinutes, autoStartBreak, autoStartFocus, trackBreaks });
  }
  configure(c) {
    this.config = {
      focusMinutes: Math.max(1, c.focusMinutes), breakMinutes: Math.max(1, c.breakMinutes),
      autoStartBreak: !!c.autoStartBreak, autoStartFocus: !!c.autoStartFocus, trackBreaks: !!c.trackBreaks,
    };
  }
  get phaseDuration() {
    if (this.phase === Phase.FOCUS) return this.config.focusMinutes * 60000;
    if (this.phase === Phase.ON_BREAK) return this.config.breakMinutes * 60000;
    return null;
  }
  remaining(now) {
    const d = this.phaseDuration;
    return d === null || this.phaseStart === null ? null : Math.max(0, d - (now - this.phaseStart));
  }
  start(now, entryAlreadyRunning = false) {
    this.phase = Phase.FOCUS; this.phaseStart = now;
    return entryAlreadyRunning ? [] : [Effect.START_FOCUS_ENTRY];
  }
  stop() {
    const wasActive = this.phase === Phase.FOCUS || (this.phase === Phase.ON_BREAK && this.config.trackBreaks);
    this.phase = Phase.IDLE; this.phaseStart = null;
    return wasActive ? [Effect.STOP_ENTRY] : [];
  }
  tick(now) {
    const d = this.phaseDuration;
    if (d === null || this.phaseStart === null || now - this.phaseStart < d) return [];
    const s = this.phaseStart;
    if (this.phase === Phase.FOCUS) {
      this.completedFocus += 1;
      const fx = [Effect.PLAY_SOUND, Effect.NOTIFY_FOCUS_COMPLETE, Effect.STOP_ENTRY];
      if (this.config.autoStartBreak) {
        this.phase = Phase.ON_BREAK; this.phaseStart = s + d;
        if (this.config.trackBreaks) fx.push(Effect.START_BREAK_ENTRY);
      } else { this.phase = Phase.AWAITING_BREAK; this.phaseStart = null; }
      return fx;
    }
    // on break
    const fx = [Effect.PLAY_SOUND, Effect.NOTIFY_BREAK_COMPLETE];
    if (this.config.trackBreaks) fx.push(Effect.STOP_ENTRY);
    if (this.config.autoStartFocus) {
      this.phase = Phase.FOCUS; this.phaseStart = s + d; fx.push(Effect.START_FOCUS_ENTRY);
    } else { this.phase = Phase.AWAITING_FOCUS; this.phaseStart = null; }
    return fx;
  }
  /** User action: jump to the next phase now. */
  advance(now) {
    switch (this.phase) {
      case Phase.IDLE: return this.start(now);
      case Phase.FOCUS: {
        const fx = [Effect.STOP_ENTRY];
        this.phase = Phase.ON_BREAK; this.phaseStart = now;
        if (this.config.trackBreaks) fx.push(Effect.START_BREAK_ENTRY);
        return fx;
      }
      case Phase.AWAITING_BREAK:
        this.phase = Phase.ON_BREAK; this.phaseStart = now;
        return this.config.trackBreaks ? [Effect.START_BREAK_ENTRY] : [];
      case Phase.ON_BREAK:
        this.phase = Phase.FOCUS; this.phaseStart = now;
        return [...(this.config.trackBreaks ? [Effect.STOP_ENTRY] : []), Effect.START_FOCUS_ENTRY];
      case Phase.AWAITING_FOCUS:
        this.phase = Phase.FOCUS; this.phaseStart = now;
        return [Effect.START_FOCUS_ENTRY];
      default: return [];
    }
  }
}

module.exports = { PomodoroMachine, Phase, Effect };
