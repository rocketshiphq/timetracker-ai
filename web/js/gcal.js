// Google Calendar connection state (GET /tt/v1/calendar/google/status).
import { get } from './api.js';
import { emit, state } from './state.js';

export async function loadGcal() {
  try { state.gcal = await get('/tt/v1/calendar/google/status'); } catch (e) { if (!state.gcal) state.gcal = null; }
  emit('gcal');
  return state.gcal;
}
/** Events can be shown when an ICS feed is configured or Google Calendar is connected. */
export function calendarAvailable() {
  return (state.prefs.calendar_ics_urls || []).length > 0 || !!(state.gcal && state.gcal.connected);
}
