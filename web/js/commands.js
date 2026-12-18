// App-level commands shared by the UI, shortcuts and quick search.
import { state } from './state.js';
import { startTimer, stopTimer, entriesList, entryFields } from './data.js';
import { confirmDialog, toastError, toast } from './ui.js';
import { isRunning, startMs } from './entries.js';
import { chooseRecordingProject } from './components.js';

/** Start a timer with the given fields, honouring the running_entry_warning preference. */
export async function startWith(fields) {
  try {
    if (state.current && state.prefs.running_entry_warning === 'all') {
      const ok = await confirmDialog('A timer is already running. Start another timer?', { confirmLabel: 'Start timer' });
      if (!ok) return null;
    }
    const project_id = fields.project_id || await chooseRecordingProject('Start timer');
    return project_id ? await startTimer({ ...fields, project_id }) : null;
  } catch (e) { toastError(e); return null; }
}
export const continueEntry = (e) => startWith(entryFields(e));

export function latestEntry() {
  return entriesList().filter((e) => !isRunning(e)).sort((a, b) => startMs(b) - startMs(a))[0] || null;
}
export async function continueLatest() {
  const e = latestEntry();
  if (!e) { toast('No previous entry to continue'); return null; }
  return continueEntry(e);
}
export async function stopRunning() {
  if (state.running.length > 1) { toast('Choose which timer to stop on the Timer page.'); return null; }
  if (!state.current) { toast('No timer is running'); return null; }
  try { return await stopTimer(); } catch (e) { toastError(e); return null; }
}
export function startFavoriteAt(index) {
  const f = [...state.favorites].sort((a, b) => (a.rank || 0) - (b.rank || 0))[index];
  if (!f) { toast(`No favourite in slot ${index + 1}`); return null; }
  return startWith(entryFields(f));
}
