// Idle detection decision logic (pure) and idle-dialog resolution.

/**
 * Given the last user input time, decide whether the user has been idle long enough.
 * Returns idle-start ms (the time of the last input) or null.
 */
export function idleStart({ lastInputMs, nowMs, idleMinutes }) {
  if (nowMs - lastInputMs >= idleMinutes * 60000) return lastInputMs;
  return null;
}

/**
 * Plan the API operations for an idle-dialog choice.
 * entry: running entry (start ms), idleStartMs, nowMs. Returns an array of steps interpreted by the app:
 *   {op:'stop', at}, {op:'start_copy', at}, {op:'create_entry', start, stop}, {op:'split', at}
 */
export function planIdleChoice(choice, { idleStartMs, nowMs, needsProject = false }) {
  switch (choice) {
    case 'keep': return [];
    case 'discard': return [{ op: 'stop', at: idleStartMs }];
    case 'discard_continue': return [
      ...(needsProject ? [{ op: 'assign_project' }] : []),
      { op: 'stop', at: idleStartMs },
      { op: 'start_copy', at: nowMs },
    ];
    case 'add_entry': return [{ op: 'split', at: idleStartMs }, { op: 'stop', at: nowMs, target: 'second' }];
    default: return [];
  }
}
