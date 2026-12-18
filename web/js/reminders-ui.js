import { appPath } from './base.js';
import { leaveUrl, portalName } from './organization.js';
// Leave-policy reminder banner and optional browser notifications.
import { h, toast } from './ui.js';
import { state, on } from './state.js';
import { get } from './api.js';
import { reminderBanner, shouldNotify } from './reminders.js';
import { navigate } from './router.js';
import { debounce } from './ui.js';
import { fmtClockMs } from './fmt.js';
import { host as bannerHost } from './invitations-ui.js';
import { startWith } from './commands.js';

let status = null;
let dismissed = null;
let lastNotified = 0;

export async function refresh() {
  try { status = await get('/tt/v1/reminders/status'); } catch (e) { if (!e.network) console.warn(e); return; }
  render();
}

let dismissedEvent = null;
function render() {
  const host = bannerHost('bn-reminder');
  host.replaceChildren();
  const ev = status && status.current_event;
  if (ev && !state.current && dismissedEvent !== ev.id) {
    host.append(h('div.banner.banner-info', { role: 'status' },
      h('div.grow', h('strong', `You're in "${ev.title}"`), h('span', `${fmtClockMs(Date.parse(ev.start))} - ${fmtClockMs(Date.parse(ev.end))}. Start tracking it?`)),
      h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: async () => { if (await startWith({ description: ev.title })) dismissedEvent = ev.id; render(); } }, 'Start tracking'),
      h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { dismissedEvent = ev.id; render(); } }, 'Dismiss')));
  }
  const b = reminderBanner(status);
  if (!b || dismissed === `${status.date}|${status.state}`) return;
  host.append(h('div.banner', { class: b.level === 'danger' ? 'banner-danger' : 'banner-warn', role: 'status' },
    h('div.grow', h('strong', b.title), h('div', b.text), h('div', b.leave)),
    h('a.btn.btn-sm', { href: `/app/track?view=day&date=${status.date}&entry=manual` }, 'Add time'),
    leaveUrl() && h('a.btn.btn-sm', { href: leaveUrl(), target: '_blank', rel: 'noopener' }, portalName() ? `Open leave in ${portalName()}` : 'Open leave requests'),
    h('button.btn.btn-sm.btn-ghost', { type: 'button', 'aria-label': 'Dismiss', onclick: () => { dismissed = `${status.date}|${status.state}`; render(); } }, 'Dismiss')));
}

async function maybeNotify() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!shouldNotify({ prefs: state.prefs, nowMs: Date.now(), tz: state.tz, running: !!state.current, lastNotifiedMs: lastNotified })) return;
  lastNotified = Date.now();
  try { localStorage.setItem('tt.lastNotified', String(lastNotified)); } catch { /* ignore */ }
  const opts = { body: 'No timer is running. What are you working on?', tag: 'tt-reminder', icon: appPath('/static/icons/icon-192.png') };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) reg.showNotification('Time Tracker', opts);
    else { const n = new Notification('Time Tracker', opts); n.onclick = () => { window.focus(); navigate('track'); }; }
  } catch { /* ignore */ }
}

export async function enableNotifications() {
  if (!('Notification' in window)) { toast('This browser does not support notifications', { kind: 'error' }); return false; }
  const p = await Notification.requestPermission();
  if (p !== 'granted') { toast('Notifications were not allowed in the browser', { kind: 'error' }); return false; }
  toast('Notifications enabled'); return true;
}

export function start() {
  try { lastNotified = Number(localStorage.getItem('tt.lastNotified')) || 0; } catch { /* ignore */ }
  refresh();
  setInterval(() => { if (!document.hidden && (state.prefs.calendar_ics_urls || []).length) refresh(); }, 60 * 1000);
  setInterval(refresh, 10 * 60 * 1000);
  setInterval(maybeNotify, 60 * 1000);
  const soon = debounce(refresh, 4000);
  on('entries', soon);
  on('prefs', soon);
}
