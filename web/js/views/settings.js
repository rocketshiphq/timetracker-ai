import { appPath } from '../base.js';
import { leaveUrl, portalName } from '../organization.js';
// Profile and settings page.
import { h, toast, toastError, copyText, openDialog, icon } from '../ui.js';
import { DEFAULT_PREFS, TIMER_VIEWS, state, savePrefs, emit } from '../state.js';
import { api, get, post, put } from '../api.js';
import { setTheme } from '../app.js';
import { leaveDatesWith } from '../reminders.js';
import { todayKey, fmtDateKey } from '../fmt.js';
import { qrSvg } from '../qr.js';
import { loadGcal } from '../gcal.js';
import { put as putApi, del as delApi } from '../api.js';
import { confirmDialog } from '../ui.js';

const TIMEZONES = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['Europe/Madrid', 'Europe/London', 'Asia/Kolkata']; } })();
const WEEKDAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];

export async function mount(el, info) {
  const p = () => state.prefs;
  const save = async (changes, msg = 'Saved') => { try { await savePrefs(changes); toast(msg, { timeout: 1800 }); } catch (e) { toastError(e); } };

  const sel = (label, key, options, extra = {}) => h('label.field', h('span.label', label),
    h('select.input', { onchange: (e) => save({ [key]: extra.number ? Number(e.target.value) : e.target.value }) },
      options.map(([v, t]) => h('option', { value: v, selected: String(p()[key]) === String(v) }, t))));
  const check = (label, key, hint) => h('div.field', h('label.check', h('input', { type: 'checkbox', checked: !!p()[key], onchange: (e) => save({ [key]: e.target.checked }) }), label), hint && h('div.hint', hint));
  const num = (label, key, min = 1, max = 600) => h('label.field', h('span.label', label), h('input.input', { type: 'number', min, max, value: p()[key], onchange: (e) => { const v = Number(e.target.value); if (v >= min && v <= max) save({ [key]: v }); else toast(`Enter a number between ${min} and ${max}`, { kind: 'error' }); } }));
  const text = (label, key, type = 'text') => h('label.field', h('span.label', label), h('input.input', { type, value: p()[key] || '', onchange: (e) => save({ [key]: e.target.value }) }));

  // profile
  const name = h('input.input', { value: state.user.fullname || '', 'aria-label': 'Full name' });
  const profileZone = state.user.timezone || state.tz;
  // Intl's list may omit UTC and use a different spelling for a saved IANA zone.
  const timeZones = [...new Set([...TIMEZONES, 'UTC', profileZone])].sort();
  const tzSel = h('select.input', { 'aria-label': 'Time zone' },
    timeZones.map((z) => h('option', { value: z, selected: z === profileZone }, z)));
  const profile = h('section.card', h('h2', 'Profile'),
    h('div.form-grid', h('label.field', h('span.label', 'Name'), name), h('label.field', h('span.label', 'Email'), h('input.input', { value: state.user.email, disabled: true })),
      h('label.field', h('span.label', 'Time zone'), tzSel), sel('First day of week', 'first_day_of_week', [[1, 'Monday'], [0, 'Sunday'], [6, 'Saturday']], { number: true })),
    h('div.row', { style: { marginTop: '12px' } }, h('button.btn.btn-primary', { type: 'button', onclick: async () => {
      try {
        const me = await put('/api/v9/me', { fullname: name.value.trim(), timezone: tzSel.value, beginning_of_week: Number(p().first_day_of_week) });
        state.user = { ...state.user, ...me }; state.tz = me.timezone || state.tz;
        document.getElementById('user-btn').textContent = me.fullname || me.email;
        toast('Profile saved'); emit('entries');
      } catch (e) { toastError(e); }
    } }, 'Save profile')),
    h('p.hint', 'The time zone decides which day an entry belongs to in lists, calendar and reminders.'));

  const display = h('section.card', h('h2', 'Display'), h('div.form-grid',
    sel('Date format', 'date_format', [['DD/MM/YYYY', 'DD/MM/YYYY'], ['MM/DD/YYYY', 'MM/DD/YYYY'], ['YYYY-MM-DD', 'YYYY-MM-DD']]),
    sel('Time format', 'time_format', [['H:mm', '24 hour (14:30)'], ['h:mm A', '12 hour (2:30 PM)']]),
    sel('Duration format', 'duration_format', [['improved', 'h:mm:ss'], ['decimal', 'Decimal hours']]),
    sel('Default Timer view', 'default_timer_view', [[DEFAULT_PREFS.default_timer_view, 'Remember last view'], ...TIMER_VIEWS]),
    h('label.field', h('span.label', 'Theme'), h('select.input', { onchange: (e) => setTheme(e.target.value) },
      [['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']].map(([v, t]) => h('option', { value: v, selected: (localStorage.getItem('tt.theme') || 'auto') === v }, t))))));

  const behaviour = h('section.card', h('h2', 'Behaviour'),
    check('Keyboard shortcuts', 'keyboard_shortcuts', 'Single-key shortcuts such as n, s, c, m, v and 1-9. Press ? to see them all. Ctrl/Cmd + K always opens quick search.'),
    sel('Warn before starting a timer while another runs', 'running_entry_warning', [['never', 'Never'], ['all', 'Always'], ['pomodoro', 'Only with Pomodoro']]),
    check('Stop the timer at the end of the day', 'stop_at_day_end', 'Applied by the Mac app and Chrome extension.'), text('Day end time', 'day_end_time', 'time'));

  const idle = h('section.card', h('h2', 'Idle detection'),
    check('Detect when I am away while a timer runs', 'idle_detection', 'When you come back, you choose whether to keep, discard or split the idle time.'),
    num('Minutes before idle', 'idle_minutes', 1, 120),
    'IdleDetector' in window ? h('button.btn.btn-sm', { type: 'button', onclick: async () => {
      const { requestIdlePermission } = await import('../idle-ui.js');
      const r = await requestIdlePermission(); toast(r === 'granted' ? 'Screen idle detection allowed' : `Permission: ${r}`);
    } }, 'Allow system idle detection') : h('p.hint', 'This browser has no system idle API, so inactivity in this tab is used instead.'));

  const leaveList = h('div.row');
  const drawLeave = () => leaveList.replaceChildren(...(p().leave_dates || []).map((d) => h('span.chip', fmtDateKey(d), h('button.icon-btn', { type: 'button', 'aria-label': `Resume reminders for ${d}`, onclick: async () => { await save({ leave_dates: leaveDatesWith(p().leave_dates, d, false) }); drawLeave(); } }, icon('x', 12)))));
  const leaveDate = h('input.input', { type: 'date', value: todayKey(), 'aria-label': 'Date to skip' });
  const reminders = h('section.card', h('h2', 'Reminders'),
    check('Remind me to track time', 'reminder_enabled', 'Browser notifications while no timer is running, within your working hours.'),
    h('div.form-grid', num('Every (minutes)', 'reminder_interval_minutes', 5, 480), text('From', 'reminder_from', 'time'), text('To', 'reminder_to', 'time')),
    h('div.field', h('span.label', 'On these days'), h('div.row', WEEKDAYS.map(([n, t]) => h('label.check', h('input', { type: 'checkbox', checked: (p().reminder_weekdays || []).includes(n), onchange: (e) => {
      const s = new Set(p().reminder_weekdays || []); e.target.checked ? s.add(n) : s.delete(n); save({ reminder_weekdays: [...s].sort() });
    } }), t)))),
    h('div.row', { style: { marginTop: '8px' } }, h('button.btn.btn-sm', { type: 'button', onclick: async () => { const m = await import('../reminders-ui.js'); await m.enableNotifications(); } }, icon('bell', 14), 'Enable browser notifications'),
      'Notification' in window && h('span.muted.small', `Permission: ${Notification.permission}`)),
    h('h3', { style: { marginTop: '16px' } }, 'Dates to skip reminders'),
    h('p.hint', 'These dates only hide TimeTracker’s reminder. ', leaveUrl() && h('a', { href: leaveUrl(), target: '_blank', rel: 'noopener' }, portalName() ? `Request or review leave in ${portalName()}.` : 'Request or review leave.')),
    h('div.row', leaveDate, h('button.btn.btn-sm', { type: 'button', onclick: async () => { if (leaveDate.value) { await save({ leave_dates: leaveDatesWith(p().leave_dates, leaveDate.value, true) }, 'Reminder skipped for this date'); drawLeave(); } } }, 'Skip reminder')), leaveList);
  drawLeave();

  const pomodoro = h('section.card', h('h2', 'Pomodoro'),
    check('Show the Pomodoro timer', 'pomodoro_enabled', 'A focus session starts a time entry and you are notified when it ends.'),
    h('div.form-grid', num('Focus minutes', 'pomodoro_focus_minutes', 1, 180), num('Break minutes', 'pomodoro_break_minutes', 1, 60)),
    check('Track breaks as time entries', 'pomodoro_track_breaks'));

  const ics = h('textarea.input', { rows: 4, 'aria-label': 'Calendar feed URLs', placeholder: 'https://calendar.google.com/calendar/ical/.../basic.ics', value: (p().calendar_ics_urls || []).join('\n') });
  const calendar = h('section.card', h('h2', 'Calendar events'),
    h('p', 'Show your meetings as dashed blocks in the week and day views and copy them into time entries. Add your private iCal feed URLs, one per line (https only).'),
    h('ol.hint', h('li', 'Open Google Calendar on the web, then Settings.'), h('li', 'Choose your calendar, then Integrate calendar.'), h('li', 'Copy "Secret address in iCal format" and paste it here.')),
    ics, h('p.hint', 'Treat this URL like a password. It is stored only in your preferences and read by the server on your behalf.'),
    h('div.row', { style: { marginTop: '8px' } }, h('button.btn.btn-primary', { type: 'button', onclick: async () => {
      const urls = ics.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (urls.some((u) => !u.startsWith('https://'))) { toast('Calendar URLs must start with https://', { kind: 'error' }); return; }
      try { await savePrefs({ calendar_ics_urls: urls.slice(0, 5) }); } catch (e) { toastError(e); return; }
      if (!urls.length) { toast('Calendar feeds saved', { timeout: 1800 }); return; }
      // Read the feeds once now, so a wrong address is reported here instead of later in the week view.
      try {
        const from = new Date();
        await get('/tt/v1/calendar/events', { start: from.toISOString(), end: new Date(from.getTime() + 86400000).toISOString() });
        toast('Calendar feeds saved', { timeout: 1800 });
      } catch (e) {
        if (e.network) toast('Calendar feeds saved', { timeout: 1800 });
        else toast(`Saved, but the calendar could not be read: ${e.message}`, { kind: 'error' });
      }
    } }, 'Save feeds')));

  // Google Calendar (direct OAuth)
  const gBox = h('div', h('span.muted', 'Checking...'));
  const google = h('section.card', h('h2', 'Google Calendar'),
    h('p', 'Connect your Google account to show meetings in the week and day views and turn them into time entries. Only read access to events is requested.'), gBox);
  async function drawGoogle() {
    const g = await loadGcal(); emit('gcal');
    if (!g) { gBox.replaceChildren(h('p.muted', 'Google Calendar status is not available right now.')); return; }
    if (!g.configured) { gBox.replaceChildren(h('p.muted', 'Google Calendar is not set up on this server yet. You can still use a calendar feed URL below.')); return; }
    if (!g.connected) {
      gBox.replaceChildren(h('button.btn.btn-primary', { type: 'button', onclick: async () => {
        try { const r = await post('/tt/v1/calendar/google/connect', {}); window.location.href = r.auth_url; } catch (e) { toastError(e); }
      } }, 'Connect Google Calendar'));
      return;
    }
    const picks = h('div.check-list', (g.calendars || []).map((c) => h('label.check', h('input', { type: 'checkbox', value: c.id, checked: !!c.selected }),
      c.color && h('span.dot', { style: { background: c.color } }), c.summary || c.id)));
    gBox.replaceChildren(h('p', 'Connected as ', h('strong', g.email || 'your Google account'), '.'),
      h('div.field', h('span.label', 'Show events from'), picks),
      h('div.row', h('button.btn.btn-primary', { type: 'button', onclick: async () => {
        const ids = [...picks.querySelectorAll('input:checked')].map((i) => i.value);
        try { await putApi('/tt/v1/calendar/google/calendars', { selected_ids: ids }); toast('Calendars saved'); await drawGoogle(); } catch (e) { toastError(e); }
      } }, 'Save calendars'), h('button.btn.btn-danger', { type: 'button', onclick: async () => {
        if (!await confirmDialog('Disconnect Google Calendar? Meetings will no longer appear in your calendar views.', { confirmLabel: 'Disconnect', danger: true })) return;
        try { await delApi('/tt/v1/calendar/google'); toast('Google Calendar disconnected'); await drawGoogle(); } catch (e) { toastError(e); }
      } }, 'Disconnect')));
  }
  drawGoogle();
  if (info && info.query && info.query.get('calendar') === 'connected') { toast('Google Calendar connected'); history.replaceState({}, '', appPath('/app/settings')); }

  const deviceBox = h('div');
  const tokenBox = h('div');
  const tokens = h('div.hint');
  const loadTokens = async () => {
    try { const t = await get('/tt/v1/api_tokens'); tokens.textContent = t.length ? `Issued tokens: ${t.map((x) => `${x.label}${x.revoked ? ' (revoked)' : ''}`).join(', ')}` : 'No tokens issued yet.'; } catch { /* ignore */ }
  };
  const issue = async (label, after, revokeExisting = false) => {
    try {
      const r = await post('/tt/v1/api_token', { label, revoke_existing: revokeExisting });
      after(r); loadTokens();
    } catch (e) { toastError(e); }
  };
  const showToken = (box, title, token, note) => box.replaceChildren(h('div.card', { style: { background: 'var(--surface-2)' } }, h('strong', title),
    h('p.hint', note), h('div.row', h('code.mono.token', token), h('button.btn.btn-sm', { type: 'button', onclick: () => copyText(token) }, icon('copy', 14), 'Copy'))));
  const showDeviceLink = (name, link) => {
    let svg = '';
    try { svg = qrSvg(link, { scale: 5 }); } catch { /* The connection link still works. */ }
    const qr = h('div.qr');
    qr.innerHTML = svg;
    deviceBox.replaceChildren(h('div.card', { style: { background: 'var(--surface-2)' } }, h('strong', `Connect ${name}`),
      h('p.hint', svg
        ? 'Scan the code with the Time Tracker app or open the link on the device you want to connect. Keep the link private.'
        : 'Open the link on the device you want to connect. Keep the link private.'),
      svg && qr,
      h('div.row', h('a.btn.btn-sm', { href: link }, 'Open app'), h('button.btn.btn-sm', { type: 'button', onclick: () => copyText(link) }, icon('copy', 14), 'Copy link'))));
  };
  const devices = h('section.card', h('h2', 'Device setup'),
    h('p', 'On the web, sign in with your work account. Set up each installed app once, then your time syncs automatically across your devices.'),
    h('div.row',
      h('button.btn', { type: 'button', onclick: () => issue('mac', (r) => {
        showToken(deviceBox, 'Mac app token', r.api_token, 'If your browser cannot open the Mac app, copy this token into the app settings.');
        window.location.href = r.mac_connect_url;
      }) }, 'Connect Mac app'),
      [['windows', 'Windows'], ['iphone', 'iPhone'], ['android', 'Android']].map(([label, name]) =>
        h('button.btn', { type: 'button', onclick: () => issue(label, (r) => showDeviceLink(name, r.mac_connect_url)) }, `Connect ${name}`)),
      h('button.btn', { type: 'button', onclick: () => issue('extension', (r) =>
        showToken(deviceBox, 'Chrome extension token', r.api_token, 'Paste this token into the Chrome extension settings. Keep it private.')) }, 'Connect Chrome extension'),
      h('a.btn', { href: '/tt/v1/downloads/chrome-extension' }, 'Download Chrome extension')),
    deviceBox);
  const base = state.session.api_base_url?.replace(/\/+$/, '');
  const example = (title, command) => h('div', h('strong', title),
    h('pre.mono', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, command),
    h('button.btn.btn-sm', { type: 'button', onclick: () => copyText(command) }, icon('copy', 14), 'Copy command'));
  const curl = 'curl -fsS -u "$TIMETRACKER_API_TOKEN:api_token"';
  const day = todayKey();
  const scriptHelp = base ? [
    h('p', 'Send scripts directly to ', h('code.mono', { style: { overflowWrap: 'anywhere' } }, base),
      '. The dashboard URL requires a browser sign-in.'),
    h('p', 'Use HTTP Basic authentication with your token as the username and ', h('code', 'api_token'), ' as the password.'),
    h('details', h('summary', 'Show curl examples'),
      h('p', 'Store your token in the TIMETRACKER_API_TOKEN environment variable. Keep it out of URLs and shared logs.'),
      example('Check access (200 means success)', `${curl} -o /dev/null -w '%{http_code}' '${base}/api/v9/me'`),
      example('Read completed time entries', `${curl} -i -H 'Content-Type: application/json' -d '{"start_date":"${day}","end_date":"${day}"}' '${base}/reports/api/v3/workspace/${state.wid}/search/time_entries'`),
      h('p.hint', 'Both dates are inclusive. To filter, add "project_ids":[123] or "client_ids":[456] to the JSON using your own IDs.'),
      h('p.hint', 'For each next page, send the X-Next-Row-Number response header value as first_row_number. Stop when the header is absent.')),
  ] : h('p', 'Ask your administrator to configure the direct API URL before using a script.');
  const integrations = h('section.card', h('h2', 'API access'),
    h('p', 'Create a personal token for scripts. Copy it when it appears. Creating another script token revokes the previous one.'),
    h('button.btn', { type: 'button', onclick: () => issue('scripts', (r) =>
      showToken(tokenBox, 'API token', r.api_token, 'Keep this token private. You can only copy it now.'), true) }, 'Create API token'),
    tokenBox, tokens, scriptHelp);
  loadTokens();

  el.replaceChildren(h('div.page-head', h('h1', 'Settings')),
    h('div.settings-grid', profile, display, behaviour, idle, reminders, pomodoro, google, calendar, devices, integrations));
}
void api; void openDialog;
