import { appPath } from './base.js';
// Background services started after login: sync, title, shortcuts, reminders, idle, pomodoro.
import { state, on, emit } from './state.js';
import { initData, loadHistory, syncSince, replayQueue, queue, applyRemote, hasPendingStops, replayPendingStops } from './data.js';
import { get } from './api.js';
import { toast } from './ui.js';
import { startMs } from './entries.js';
import { formatDuration } from './duration.js';
import { keptNotice } from './entries.js';

const BASE_TITLE = 'Time Tracker';

function updateTitle() {
  const c = state.current;
  if (!c) { document.title = BASE_TITLE; return; }
  const secs = Math.max(0, Math.floor((Date.now() - startMs(c)) / 1000));
  document.title = `${formatDuration(secs)} ${c.description ? '- ' + c.description : ''} | ${BASE_TITLE}`;
}

export function startServices(opening = Promise.resolve()) {
  on('merge-kept', (fields) => { const m = keptNotice(fields); if (m) toast(m, { timeout: 9000 }); });
  on('toast-error', (m) => toast(m, { kind: 'error' }));
  initData().then(() => { emit('entries'); updateTitle(); }).catch(console.error);
  setInterval(updateTitle, 1000);

  // multi-device sync: live stream, with 15 s polling as the fallback whenever the stream is not open
  if (!state.session.guest) startStream();
  setInterval(() => { if (!document.hidden && state.online && !state.streamOpen) syncSince(); }, 15000);
  let recovering = false;
  async function recover(session) {
    if (recovering || !navigator.onLine) return;
    recovering = true;
    try {
      if (state.online && !hasPendingStops() && !(await queue.size())) return;
      const verified = session ?? await get('/tt/v1/session');
      if (!verified?.user?.id || verified.user.id !== state.user?.id) return;
      if (!session) document.dispatchEvent(new CustomEvent('tt-session-restored', { detail: verified }));
      state.online = true;
      emit('sync');
      await replayPendingStops(verified);
      await replayQueue();
    } catch (e) {
      if (e.network) { state.online = false; emit('sync'); }
    } finally { recovering = false; }
  }
  document.addEventListener('tt-session-restored', (e) => recover(e.detail));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { recover(); syncSince(); }
  });
  window.addEventListener('focus', () => recover());
  window.addEventListener('online', async () => { await recover(); await syncSince(); });
  window.addEventListener('offline', () => { state.online = false; emit('sync'); });
  setInterval(recover, 20000);

  if (!state.session.guest) {
    import('./invitations-ui.js').then((m) => m.start()).catch(console.error);
    import('./shortcuts-ui.js').then((m) => m.start()).catch(console.error);
  }
  import('./reminders-ui.js').then((m) => m.start()).catch(console.error);
  import('./idle-ui.js').then((m) => m.start()).catch(console.error);
  import('./pomodoro-ui.js').then((m) => m.start()).catch(console.error);
  opening.then(() => loadHistory()).catch(console.error);
}

// ---------------------------------------------------------------------------------- live stream
export function startStream() {
  if (typeof EventSource === 'undefined') return;
  // Keep the cursor even if a tab was hidden before receiving its first event.
  let since = Date.now() / 1000 - 10;
  let active = null, retry = null;
  function pause() {
    clearTimeout(retry);
    active?.close();
    active = null;
    state.streamOpen = false;
  }
  function connect() {
    clearTimeout(retry);
    if (active || document.hidden || navigator.onLine === false) return;
    if (!state.online) { retry = setTimeout(connect, 10000); return; }
    const source = new EventSource(appPath(`/tt/v1/stream?since=${encodeURIComponent(since)}`));
    active = source;
    source.addEventListener('open', () => {
      if (active === source) state.streamOpen = true;
    });
    source.addEventListener('time_entries', (ev) => {
      if (active !== source) return;
      try {
        applyRemote(JSON.parse(ev.data));
        if (ev.lastEventId) since = ev.lastEventId;
        emit('stream');
      } catch (e) { console.error(e); }
    });
    source.addEventListener('error', () => {
      // Late events from an old connection must never close a replacement.
      if (active !== source) return;
      pause();
      retry = setTimeout(connect, 5000);
    });
  }
  document.addEventListener('visibilitychange', () => document.hidden ? pause() : connect());
  window.addEventListener('pagehide', pause);
  window.addEventListener('pageshow', connect);
  window.addEventListener('offline', pause);
  window.addEventListener('online', connect);
  connect();
}
