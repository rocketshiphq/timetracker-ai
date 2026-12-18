'use strict';
// Idle detection, reminders and Pomodoro, wired to the controller. Electron specifics are injected.
const { IdleDetector, planIdle } = require('../core/idle');
const { PomodoroMachine, Effect, Phase } = require('../core/pomodoro');
const { TrackReminderSchedule, nextLeaveReminder, notificationKey, leaveMessage } = require('../core/reminders');

class IdleService {
  constructor({ controller, powerMonitor, store, onPrompt, now = () => Date.now() }) {
    Object.assign(this, { controller, powerMonitor, store, onPrompt, now });
    this.detector = new IdleDetector();
    this.pending = null;
    this.timer = null;
  }

  configure() {
    const prefs = this.controller.state.prefs || {};
    this.detector.configure({
      enabled: prefs.idle_detection ?? true,
      thresholdMinutes: Number(prefs.idle_minutes) > 0 ? Number(prefs.idle_minutes) : 5,
      sleepBehavior: this.store.settings().sleepBehavior,
    });
  }

  _timerStart() { const c = this.controller.current; return c ? Date.parse(c.start) : null; }

  start() {
    const pm = this.powerMonitor;
    pm.on('suspend', () => this._handle(this.detector.willSleep(this.now(), !!this.controller.current)));
    pm.on('resume', () => this._handle(this.detector.didWake(this.now(), this._timerStart())));
    pm.on('lock-screen', () => this.detector.screenLocked(this.now()));
    pm.on('unlock-screen', () => this._handle(this.detector.screenUnlocked(this.now(), this._timerStart())));
    this.timer = setInterval(() => this.tick(), 5000);
  }
  stop() { clearInterval(this.timer); }

  tick() {
    this.configure();
    if (this.pending) return;
    this._handle(this.detector.tick(this.now(), this.powerMonitor.getSystemIdleTime(), this._timerStart()));
  }

  _handle(ev) {
    if (!ev || this.controller.running.length > 1) return;
    if (ev.type === 'stopTimer') { this.controller.stopTimer(ev.at); return; }
    if (ev.type === 'returned') {
      const cur = this.controller.current;
      if (!cur || this.pending) return;
      const notice = { period: ev.period, entry: { ...cur } };
      this.pending = { ...notice, api: this.controller.api, queue: this.controller.queue };
      this.onPrompt(notice);
    }
  }

  /** Apply the user's choice. Returns the planned operations (for tests/logging). */
  async resolve(action) {
    const p = this.pending;
    if (!p) return [];
    this.pending = null;
    if (p.api !== this.controller.api || p.queue !== this.controller.queue) return [];
    const id = p.queue.resolve(p.entry.id);
    const entry = this.controller.state.entries.find((e) => e.id === id && e.workspace_id === p.entry.workspace_id);
    if (!entry || (entry.stop && action !== 'keep')) return [];
    const ops = planIdle(action, entry, p.period, this.now());
    await this.controller.applyIdlePlan(ops);
    return ops;
  }
}

class ReminderService {
  constructor({ controller, store, notify, now = () => Date.now() }) {
    Object.assign(this, { controller, store, notify, now });
    this.lastTrackNotified = null;
    this.timers = [];
  }
  start() {
    this.timers.push(setInterval(() => this.checkTrack(), 30000));
    this.timers.push(setInterval(() => this.checkLeave(), 10 * 60000));
    setTimeout(() => this.checkLeave(), 5000);
  }
  stop() { this.timers.forEach(clearInterval); this.timers = []; }

  checkTrack() {
    const st = this.controller.state;
    if (!st.connected) return;
    const schedule = TrackReminderSchedule.fromPreferences(st.prefs || {});
    const now = this.now();
    if (schedule.shouldNotify(now, !!this.controller.current, this.lastTrackNotified)) {
      this.lastTrackNotified = now;
      this.notify('Not tracking time', 'No timer is running. Click to start one.', { action: 'show' });
    }
  }

  async checkLeave() {
    if (!this.controller.state.connected) return;
    const status = await this.controller.reminderStatus();
    if (!status) return;
    const settings = this.store.settings();
    const seen = new Set(settings.notified || []);
    const kind = nextLeaveReminder(status, this.now(), seen);
    if (!kind) return;
    const m = leaveMessage(kind, status);
    seen.add(notificationKey(kind, status));
    this.store.saveSettings({ ...settings, notified: [...seen].slice(-50) });
    this.notify(m.title, m.body, { action: 'show' });
  }
}

class PomodoroService {
  constructor({ controller, store, notify, beep, onChange, now = () => Date.now() }) {
    Object.assign(this, { controller, store, notify, beep, onChange, now });
    this.machine = new PomodoroMachine();
    this.timer = null;
  }
  configure() {
    const p = this.controller.state.prefs || {};
    const s = this.store.settings();
    this.machine.configure({
      focusMinutes: Number(p.pomodoro_focus_minutes) || 25, breakMinutes: Number(p.pomodoro_break_minutes) || 5,
      trackBreaks: !!p.pomodoro_track_breaks, autoStartBreak: s.pomodoroAutoBreak, autoStartFocus: s.pomodoroAutoFocus,
    });
  }
  start() { this.timer = setInterval(() => this._tick(), 1000); }
  stopService() { clearInterval(this.timer); }

  snapshot() {
    const now = this.now();
    return { phase: this.machine.phase, remainingMs: this.machine.remaining(now), completed: this.machine.completedFocus, enabled: !!(this.controller.state.prefs || {}).pomodoro_enabled };
  }

  _tick() {
    if (this.machine.phase === Phase.IDLE) return;
    this._run(this.machine.tick(this.now()));
    this.onChange(this.snapshot());
  }

  begin(projectId) {
    this.configure();
    const running = this.controller.running;
    const active = running.length === 1 ? running[0] : null;
    this.projectId = active?.project_id || projectId || this.controller.state.entries.find((entry) => entry.stop)?.project_id;
    if (!active && !this.projectId) throw new Error('Not recorded. Choose a project and try again.');
    this.phaseTimer = Promise.resolve(running.length === 1 ? running[0].id : null);
    this._run(this.machine.start(this.now(), running.length === 1));
    this.onChange(this.snapshot());
  }
  end() { this._run(this.machine.stop()); this.onChange(this.snapshot()); }
  advance() { this.configure(); this._run(this.machine.advance(this.now())); this.onChange(this.snapshot()); }

  _run(effects) {
    for (const fx of effects) {
      switch (fx) {
        case Effect.PLAY_SOUND: this.beep(); break;
        case Effect.NOTIFY_FOCUS_COMPLETE: this.notify('Focus session complete', 'Time for a break.', { action: 'show' }); break;
        case Effect.NOTIFY_BREAK_COMPLETE: this.notify('Break is over', 'Ready for the next focus session?', { action: 'show' }); break;
        case Effect.STOP_ENTRY: {
          const phaseTimer = this.phaseTimer;
          this.phaseTimer = null;
          phaseTimer?.then((id) => id != null && this.controller.stopTimer(undefined, id)).catch(() => {});
          break;
        }
        case Effect.START_BREAK_ENTRY:
          if (this.projectId) this.phaseTimer = this.controller.startTimer({ description: 'Break', project_id: this.projectId, billable: false }).catch(() => null);
          break;
        case Effect.START_FOCUS_ENTRY: {
          const recent = this.controller.state.entries.find((entry) => entry.stop && entry.project_id === this.projectId);
          if (this.projectId) {
            this.phaseTimer = (recent ? this.controller.continueEntry(recent.id)
              : this.controller.startTimer({ description: 'Focus', project_id: this.projectId })).catch(() => null);
          }
          break;
        }
        default: break;
      }
    }
  }
}

module.exports = { IdleService, ReminderService, PomodoroService };
