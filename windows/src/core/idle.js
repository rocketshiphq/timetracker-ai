'use strict';
// Idle / sleep / lock decisions (pure). Port of mac/Sources/TimeTrackerCore/Idle.swift.
// All times are epoch milliseconds.

const SleepBehavior = Object.freeze({ TREAT_AS_IDLE: 'treatAsIdle', IGNORE: 'ignore', STOP_AT_SLEEP: 'stopAtSleep' });
const IdleReason = Object.freeze({ INACTIVITY: 'inactivity', SLEEP: 'sleep', SCREEN_LOCK: 'screenLock' });
const IdleAction = Object.freeze({ KEEP: 'keep', DISCARD: 'discard', DISCARD_AND_CONTINUE: 'discardAndContinue', START_NEW_ENTRY: 'startNewEntry' });

function period(start, end, reason) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return { start, end, reason, seconds, minutes: Math.round(seconds / 60) };
}

class IdleDetector {
  constructor({ thresholdMinutes = 5, sleepBehavior = SleepBehavior.TREAT_AS_IDLE, enabled = true } = {}) {
    this.thresholdSeconds = Math.max(1, thresholdMinutes) * 60;
    this.sleepBehavior = sleepBehavior;
    this.enabled = enabled;
    this.candidate = null; // { start, reason }
    this.asleepSince = null;
    this.lockedSince = null;
  }

  configure({ thresholdMinutes, sleepBehavior, enabled }) {
    if (thresholdMinutes !== undefined) this.thresholdSeconds = Math.max(1, thresholdMinutes) * 60;
    if (sleepBehavior !== undefined) this.sleepBehavior = sleepBehavior;
    if (enabled !== undefined) this.enabled = enabled;
  }

  get isAway() { return !!(this.candidate || this.asleepSince !== null || this.lockedSince !== null); }

  _note(start, reason) {
    if (this.candidate && this.candidate.start <= start) return;
    this.candidate = { start, reason };
  }

  _resolve(start, end, reason, timerStart) {
    const s = Math.max(start, timerStart); // idle before the timer began doesn't count
    if ((end - s) / 1000 < this.thresholdSeconds) return null;
    return { type: 'returned', period: period(s, end, reason) };
  }

  /** Call every few seconds with the OS seconds-since-last-input. `timerStart` is null when nothing runs. */
  tick(now, systemIdleSeconds, timerStart) {
    if (!this.enabled) { this.candidate = null; return null; }
    if (timerStart == null) {
      if (this.asleepSince === null && this.lockedSince === null) this.candidate = null;
      return null;
    }
    if (this.asleepSince !== null || this.lockedSince !== null) return null; // wake/unlock resolves it
    if (systemIdleSeconds >= this.thresholdSeconds) {
      this._note(now - systemIdleSeconds * 1000, IdleReason.INACTIVITY);
      return null;
    }
    if (this.candidate) {
      const c = this.candidate;
      this.candidate = null;
      return this._resolve(c.start, now - systemIdleSeconds * 1000, c.reason, timerStart);
    }
    return null;
  }

  willSleep(now, timerRunning) {
    this.asleepSince = now;
    if (!this.enabled || !timerRunning) return null;
    if (this.sleepBehavior === SleepBehavior.STOP_AT_SLEEP) return { type: 'stopTimer', at: this.candidate ? this.candidate.start : now };
    return null;
  }

  didWake(now, timerStart) {
    const since = this.asleepSince;
    this.asleepSince = null;
    if (!this.enabled || this.sleepBehavior !== SleepBehavior.TREAT_AS_IDLE || since === null || timerStart == null) {
      if (since !== null && this.sleepBehavior !== SleepBehavior.TREAT_AS_IDLE) this.candidate = null;
      return null;
    }
    const start = Math.min(this.candidate ? this.candidate.start : since, since);
    this.candidate = null;
    if (this.lockedSince !== null) { this._note(start, IdleReason.SLEEP); return null; }
    return this._resolve(start, now, IdleReason.SLEEP, timerStart);
  }

  screenLocked(now) { this.lockedSince = now; }

  screenUnlocked(now, timerStart) {
    const since = this.lockedSince;
    this.lockedSince = null;
    if (!this.enabled || timerStart == null || since === null) return null;
    if (this.asleepSince !== null) return null;
    if (this.sleepBehavior === SleepBehavior.IGNORE) { this.candidate = null; return null; }
    const start = Math.min(this.candidate ? this.candidate.start : since, since);
    this.candidate = null;
    return this._resolve(start, now, IdleReason.SCREEN_LOCK, timerStart);
  }
}

const IDLE_SUFFIX = ' - Idle';
const idleDescription = (d) => (d ? d + IDLE_SUFFIX : 'Idle');

function copyAsNew(entry, start, stop) {
  return {
    workspace_id: entry.workspace_id ?? entry.workspaceId,
    description: entry.description || '',
    project_id: entry.project_id ?? entry.projectId ?? null,
    task_id: entry.task_id ?? entry.taskId ?? null,
    tag_ids: [...(entry.tag_ids ?? entry.tagIds ?? [])],
    billable: !!entry.billable,
    start,
    stop: stop ?? null,
  };
}

/**
 * Operations for the running `entry` after the user chose `action` for `p` (returned at `now`).
 * Result items: {op:'stop', id, at} | {op:'delete', id} | {op:'create', entry:{...,start,stop}}  (times in ms)
 */
function planIdle(action, entry, p, now) {
  const cutoff = p.start;
  const entryStart = Date.parse(entry.start);
  const stopOps = cutoff <= entryStart ? [{ op: 'delete', id: entry.id }] : [{ op: 'stop', id: entry.id, at: cutoff }];
  switch (action) {
    case IdleAction.KEEP: return [];
    case IdleAction.DISCARD: return stopOps;
    case IdleAction.DISCARD_AND_CONTINUE:
      return [...stopOps, { op: 'create', entry: copyAsNew(entry, now) }];
    case IdleAction.START_NEW_ENTRY: {
      const idle = copyAsNew(entry, cutoff, now);
      idle.description = idleDescription(entry.description || '');
      return [...stopOps, { op: 'create', entry: idle }, { op: 'create', entry: copyAsNew(entry, now) }];
    }
    default: return [];
  }
}

module.exports = { IdleDetector, SleepBehavior, IdleReason, IdleAction, planIdle, idleDescription, copyAsNew, IDLE_SUFFIX };
