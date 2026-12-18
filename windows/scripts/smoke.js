'use strict';
// End-to-end smoke test: launches the Electron app (any OS) against a Time Tracker API, drives the real UI over the
// Chrome DevTools protocol, and verifies the result through the API.
//
//   node scripts/smoke.js --api http://127.0.0.1:8811 --token <api token> [--shots ../docs/screenshots] [--plaintext]
//
// Uses demo data only. Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i === -1 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const API = arg('api', 'http://127.0.0.1:8811');
const TOKEN = arg('token', 'demo-member-token-000000000000000');
const SHOTS = path.resolve(arg('shots', path.join(__dirname, '..', '..', 'docs', 'screenshots')));
const PROXY_PORT = 18000 + Math.floor(Math.random() * 1000);
const PORT = 9333 + Math.floor(Math.random() * 500);
const AUTH = 'Basic ' + Buffer.from(`${TOKEN}:api_token`).toString('base64');
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

function makeProxy(port, target) {
  let server; const sockets = new Set(); const t = new URL(target);
  const start = () => new Promise((res) => {
    server = http.createServer((req, out) => {
      const up = http.request({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: req.headers }, (r) => { out.writeHead(r.statusCode, r.headers); r.pipe(out); });
      up.on('error', () => { out.statusCode = 502; out.end(); });
      out.on('close', () => up.destroy());
      req.pipe(up);
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.listen(port, '127.0.0.1', res);
  });
  const stop = () => new Promise((res) => { for (const s of sockets) s.destroy(); server.close(() => res()); });
  return { start, stop };
}

async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function waitFor(fn, ms = 10000, step = 150) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

async function main() {
  const installed = arg('installed', null);
  if (installed !== null && (process.platform !== 'win32' || typeof installed !== 'string' ||
      !path.isAbsolute(installed) || !/\.exe$/i.test(installed) || !fs.statSync(installed).isFile())) {
    throw new Error('--installed requires an absolute path to the installed Windows executable on Windows');
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-smoke-'));
  const electron = installed || require('electron');
  const launchArgs = installed ? [] : [path.join(__dirname, '..')];
  const env = { ...process.env, TT_USER_DATA: userData, TT_TEST_AUTOCONFIRM: '1' };
  if (arg('plaintext', false)) env.TT_DEV_PLAINTEXT_TOKEN = '1';
  const proxy = makeProxy(PROXY_PORT, API);
  await proxy.start();
  const APP_API = `http://127.0.0.1:${PROXY_PORT}`;
  const child = spawn(electron, [...launchArgs, `--remote-debugging-port=${PORT}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const cleanup = () => { try { child.kill(); } catch { /* gone */ } };
  process.on('exit', cleanup);

  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    return list.find((t) => t.type === 'page' && t.url.includes('index.html'));
  }, 20000);
  if (!target) throw new Error('Electron window did not start:\n' + log);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; };
  const shot = async (name) => {
    const r = await cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64'));
    console.log('      screenshot', name);
  };
  const type = async (selector, text) => {
    await ev(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select && e.select(); })()`);
    await cdp('Input.insertText', { text });
  };
  const entryBtn = (entryText, label) => ev(`Array.from(Array.from(document.querySelectorAll('.entry')).find(e => e.textContent.includes(${JSON.stringify(entryText)})).querySelectorAll('button')).find(b => b.textContent === ${JSON.stringify(label)}).click()`);
  const click = (selector) => ev(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const activeTimer = (id) => `#activeTimers [data-run-dur="${id}"]`;
  const stopTimer = (id) => click(`${activeTimer(id)} + button`);
  const runningTimers = () => api('GET', '/api/v9/me/time_entries/running');

  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setLocaleOverride', { locale: 'en-US' });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 720, deviceScaleFactor: 2, mobile: false });
  await ev('document.documentElement.setAttribute("data-theme","light")');

  if (installed) {
    const build = await ev('window.tt.state().then(({packaged, platform, version}) => ({packaged, platform, version}))');
    if (!build.packaged || build.platform !== 'win32' || build.version !== require('../package.json').version) {
      throw new Error('Unexpected installed app: ' + JSON.stringify(build));
    }
    console.log('Testing installed Windows app', installed, build.version);
  }

  // --- demo data for today (API) so the list is not empty
  const me = await api('GET', '/tt/v1/session');
  const wid = me.workspaces[0].id;
  const projects = await api('GET', '/api/v9/me/projects');
  const base = new Date(); base.setHours(0, 0, 0, 0);
  const at = (h, m) => { const d = new Date(base); d.setHours(h, m); return d; };
  const mk2 = (a, b, description, pid, billable) => api('POST', `/api/v9/workspaces/${wid}/time_entries`, { workspace_id: wid, description, project_id: pid, billable, start: a.toISOString(), stop: b.toISOString(), duration: Math.round((b - a) / 1000), created_with: 'smoke' });
  const nowD = new Date();
  if (nowD.getHours() >= 3) {
    await mk2(at(0, 5), at(0, 50), 'Creative brief review', projects[0] && projects[0].id, true);
    await mk2(at(1, 0), at(1, 40), 'Team standup', projects[1] && projects[1].id, false);
    await mk2(at(1, 45), at(2, 40), 'Landing page copy', projects[0] && projects[0].id, true);
  }

  // --- 1. login screen + connect through the UI
  await waitFor(() => ev('!document.getElementById("viewLogin").hidden'));
  check('shows the Connect screen when no token is stored', await ev('!document.getElementById("viewLogin").hidden && document.getElementById("viewMain").hidden'));
  await shot('windows-connect.png');
  await ev(`document.getElementById('loginBase').value = ${JSON.stringify(APP_API)}`);
  await ev('document.getElementById("loginToken").value = ""');
  await type('#loginToken', 'wrong-token');
  await click('#loginBtn');
  check('rejects a wrong token with an error message', !!(await waitFor(() => ev('!document.getElementById("loginError").hidden && document.getElementById("loginError").textContent.length > 0'), 8000)));
  await type('#loginToken', TOKEN);
  await click('#loginBtn');
  check('connects with the demo token', !!(await waitFor(() => ev('!document.getElementById("viewMain").hidden'), 15000)));
  await sleep(1200);
  const name = await ev('window.tt.state().then(s => s.user && s.user.fullname)');
  check('shows the signed-in user', !!name, name);
  check('Timer shows as the current workspace page', await ev('document.querySelector("#navTimer").getAttribute("aria-current") === "page"'));
  check('compact workspace fits horizontally', await ev('document.documentElement.scrollWidth === innerWidth'));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 880, height: 680, deviceScaleFactor: 1, mobile: false });
  await shot('windows-main.png');

  // --- 2. start a timer from the UI
  const marker = `Smoke test ${Date.now()}`;
  await type('#desc', marker);
  await sleep(200);
  await ev(`(() => { const s = document.getElementById('proj'); if (s.options.length > 1) { s.value = s.options[1].value; s.dispatchEvent(new Event('change')); } })()`);
  await click('#startStop');
  const running = await waitFor(async () => (await runningTimers()).find((entry) => entry.description === marker));
  check('start: running entry exists on the server', !!running, running ? `id ${running.id}` : '');
  check('start: description and project saved', !!running && running.description === marker && (running.project_id != null));
  check('new timer defaults to billable', running?.billable === true);
  await sleep(2500);
  const clockTxt = await ev(`document.querySelector(${JSON.stringify(activeTimer(running.id))}).textContent`);
  check('running clock is ticking', /^0:00:(?:0[1-9]|[1-5]\d)$/.test(clockTxt), clockTxt);
  check('new timer composer is hidden while tracking', await ev('document.querySelector("#composer").hidden'));
  const activeRow = `#activeTimers [data-id="${running.id}"]`;
  await type(activeRow + ' input', marker + ' renamed');
  await ev(`document.querySelector(${JSON.stringify(activeRow)}).requestSubmit()`);
  check('renaming a running timer preserves its ID and keeps one timer', !!await waitFor(async () => {
    const entries = await runningTimers();
    return entries.length === 1 && entries[0].id === running.id && entries[0].description === marker + ' renamed';
  }));
  const secondMarker = `${marker} in parallel`;
  await click('#parallel');
  await type('#desc', secondMarker);
  await click('#startStop');
  const second = await waitFor(async () => (await runningTimers()).find((entry) => entry.description === secondMarker));
  check('both timers run on the server', !!second && (await runningTimers()).some((entry) => entry.id === running.id));
  const bothStopControls = [running.id, second.id].map((id) => `${activeTimer(id)} + button`);
  check('both timers have their own Stop controls', !!(await waitFor(() => ev(`${JSON.stringify(bothStopControls)}.every(s => document.querySelector(s)?.textContent === 'Stop')`))));
  await shot('windows-running.png');

  // --- 3. stop the older timer and verify the newer one keeps running
  await stopTimer(running.id);
  const stopped = await waitFor(async () => {
    const list = await api('GET', `/api/v9/me/time_entries?start_date=${encodeURIComponent(new Date(Date.now() - 864e5).toISOString())}&end_date=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`);
    return list.find((e) => e.id === running.id && e.stop);
  }, 10000);
  check('stop: entry is stopped on the server', !!stopped, stopped ? `duration ${stopped.duration}s` : '');
  check('stopping the older timer leaves the newer one running', (await runningTimers()).some((entry) => entry.id === second.id));
  await stopTimer(second.id);
  check('no running entries after stopping both', !!(await waitFor(async () => (await runningTimers()).length === 0)));

  // --- 4. manual entry through the form
  await click('#btnManual');
  await sleep(300);
  await ev(`(() => { const f = document.getElementById('formWrap'); f.querySelector('input[type=text]').focus(); })()`);
  await cdp('Input.insertText', { text: 'Manual back-dated entry' });
  check('24-hour mode shows text fields for manual start and end', await ev(`
    [...document.querySelectorAll('#formWrap .entry-time')].map(input => input.type).join(',') === 'text,text'`));
  const setTime = (index, value) => ev(`(() => {
    const field = document.querySelectorAll('#formWrap .entry-time')[${index}];
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change'));
  })()`);
  const addManual = () => ev(`[...document.querySelectorAll('#formWrap button')].find(b => b.textContent === 'Add entry').click()`);
  const chooseProject = () => ev(`(() => {
    const select = document.querySelector('#formWrap select');
    select.value = select.querySelector('option:not(:disabled)').value;
    select.dispatchEvent(new Event('change'));
  })()`);
  await chooseProject();
  await setTime(0, '24:10');
  await addManual();
  check('manual entry rejects an out-of-range hour', await ev(`
    document.querySelector('#formWrap [role=alert]').textContent.includes('HH:mm')`));
  await type('#formWrap .entry-time', '16');
  await type('#formWrap label:nth-of-type(2) .entry-time', '16:30');
  check('24-hour mode expands an hour-only start on blur', await ev(
    `document.querySelector('#formWrap .entry-time').value === '16:00'`));
  await shot('windows-manual-entry.png');
  await addManual();
  const manual = await waitFor(async () => {
    const list = await api('GET', `/api/v9/me/time_entries?start_date=${encodeURIComponent(new Date(Date.now() - 2 * 864e5).toISOString())}&end_date=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`);
    return list.find((e) => e.description === 'Manual back-dated entry');
  }, 10000);
  check('manual entry created on the server (30 min)', !!manual && manual.duration === 1800, manual ? `duration ${manual.duration}s` : '');
  check('hour-only start saves as 16:00 in the account time zone', !!manual
    && await ev(`localParts(Date.parse(${JSON.stringify(manual.start)})).time === '16:00'`));
  check('manual entry defaults to billable', manual?.billable === true);

  // --- 5. edit and delete via UI
  await sleep(600);
  await entryBtn('Manual back-dated entry', 'Edit');
  await sleep(300);
  await ev(`(() => { const i = document.getElementById('formWrap').querySelector('input[type=text]'); i.focus(); i.select(); })()`);
  await cdp('Input.insertText', { text: 'Manual entry (edited)' });
  await setTime(1, '16:35');
  await ev(`[...document.querySelectorAll('#formWrap button')].find(b => b.textContent === 'Save').click()`);
  const edited = await waitFor(async () => {
    const entry = await api('GET', `/api/v9/workspaces/${wid}/time_entries/${manual.id}`);
    return entry.description === 'Manual entry (edited)' && entry.duration === 2100;
  }, 8000);
  check('edit: new description and 24-hour end time saved via PUT', !!edited);
  await ev('window.confirm = () => true');
  await sleep(500);
  await entryBtn('Manual entry (edited)', 'Delete');
  const deleted = await waitFor(async () => { try { const r = await api('GET', `/api/v9/workspaces/${wid}/time_entries/${manual.id}`); return !r || typeof r === 'string' || r.server_deleted_at; } catch { return true; } }, 8000);
  check('delete: entry removed on the server', !!deleted);

  // --- 6. live update: change on the server shows up in the UI (SSE)
  const liveMarker = `Created elsewhere ${Date.now()}`;
  // Start five minutes ago so the first live event already has a whole-minute split point.
  const liveEntry = await api('POST', `/api/v9/workspaces/${wid}/time_entries`, { workspace_id: wid, description: liveMarker, project_id: projects[0].id, start: new Date(Date.now() - 5 * 60000).toISOString(), duration: -1, created_with: 'smoke-other-client' });
  const seen = await waitFor(() => ev(`document.getElementById('list').textContent.includes(${JSON.stringify(liveMarker)})`), 12000);
  check('live update: entry started elsewhere appears without refresh', !!seen);
  const live = await ev('window.tt.state().then(s => s.live)');
  check('live channel is SSE', live === 'sse', live);
  await shot('windows-live-update.png');
  // Give the timeline room below the running timer and calendar toolbar.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 1100, deviceScaleFactor: 2, mobile: false });
  await click('#calendarToggle');
  // Drive a real pointer drag across an empty stretch, then save the prefilled entry.
  const drag = await ev(`(() => {
    const timeline = document.querySelector('#timeline'), scroll = document.querySelector('#calendarScroll');
    const [start, end] = C.dayRange(Date.now(), S.zone), hour = hourSizes[zoomIndex];
    const occupied = C.calendarBlocks(S.entries, start, end, Date.now());
    for (let at = start; at < end - 1200000; at += 600000) {
      if (occupied.some(b => b.end > at && b.start < at + 1200000)) continue;
      const y = (at - start) / 3600000 * hour;
      scroll.scrollIntoView({block: 'center'}); scroll.scrollTop = Math.max(0, y - 10);
      const rect = timeline.getBoundingClientRect();
      const point = {x: rect.left + rect.width / 2, y: rect.top + y + 0.5, dy: hour / 3};
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit && timeline.contains(hit) && !hit.closest('button')) return point;
    }
  })()`);
  if (!drag) throw new Error('No visible empty calendar slot for pointer drag');
  // Let Chromium commit the new scroll position before native hit testing.
  await ev('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag.x, y: drag.y });
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: drag.x, y: drag.y, button: 'left', buttons: 1, clickCount: 1 });
  if (!await ev('!!document.querySelector(".calendar-selection")')) throw new Error('Calendar pointer press missed the timeline');
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag.x, y: drag.y + drag.dy, buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag.x, y: drag.y + drag.dy, button: 'left', clickCount: 1 });
  await type('#formWrap input[type=text]', 'Calendar drag 20m');
  await chooseProject();
  await ev(`[...document.querySelectorAll('#formWrap button')].find(b => b.textContent === 'Add entry').click()`);
  check('drawing a 20-minute entry saves its exact duration', !!await waitFor(async () => {
    const list = await api('GET', '/api/v9/me/time_entries');
    return list.some(e => e.description === 'Calendar drag 20m' && e.duration === 1200);
  }));
  const block = `.cal-block[data-id="${liveEntry.id}"]`;
  const height = await ev(`document.querySelector(${JSON.stringify(block)}).getBoundingClientRect().height`);
  await click('#zoomIn');
  const zoomed = await ev(`document.querySelector(${JSON.stringify(block)}).getBoundingClientRect().height`);
  check('zoom doubles the height of a five-minute entry', height > 0 && Math.abs(zoomed - height * 2) < 1);
  await click('#splitTool');
  await ev(`(() => { const b = document.querySelector(${JSON.stringify(block)}), r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('click', { detail: 1, clientY: r.top + r.height / 2 })); })()`);
  const time = await ev('document.querySelector("#formWrap .entry-time[type=text]").value');
  await click('#formWrap button[type=submit]');
  const continuation = await waitFor(async () => (await runningTimers()).find((entry) => entry.description === liveMarker && entry.id !== liveEntry.id));
  const original = await api('GET', `/api/v9/workspaces/${wid}/time_entries/${liveEntry.id}`);
  check('calendar split stops the original at the selected minute and leaves the continuation running',
    !!continuation && continuation.start === original.stop && new Date(original.stop).getUTCSeconds() === 0
    && time === await ev(`localParts(Date.parse(${JSON.stringify(original.stop)})).time`));
  if (continuation) await api('PATCH', `/api/v9/workspaces/${wid}/time_entries/${continuation.id}/stop`);
  await click('#calendarToggle');


  // --- 7. offline queue + replay + per-field _base merge (the app talks to the API through a switchable proxy)
  const stateOf = () => ev('window.tt.state().then(s => ({ online: s.online, queued: s.queueCount, syncError: s.syncError }))');
  const range = `start_date=${encodeURIComponent(new Date(Date.now() - 864e5).toISOString())}&end_date=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`;
  const findEntry = async (d) => (await api('GET', `/api/v9/me/time_entries?${range}`)).find((e) => e.description === d);
  const sharedStart = new Date(Date.now() - 20 * 60000);
  const shared = await api('POST', `/api/v9/workspaces/${wid}/time_entries`, { workspace_id: wid, description: 'Shared entry', project_id: projects[0].id, billable: false, start: sharedStart.toISOString(), stop: new Date(sharedStart.getTime() + 600000).toISOString(), duration: 600, created_with: 'smoke' });
  await waitFor(() => ev(`document.getElementById('list').textContent.includes('Shared entry')`), 10000);
  await proxy.stop();                     // network goes away
  await sleep(300);
  await ev('document.getElementById("desc").value = ""');
  await type('#desc', 'Offline task');
  await click('#startStop');
  await sleep(800);
  const offState = await waitFor(async () => { const st = await stateOf(); return st.queued > 0 && st.online === false ? st : null; }, 30000);
  check('offline: timer starts locally and the change is queued', !!offState, JSON.stringify(offState));
  check('offline: UI shows the running timer and a queued marker', await ev(`document.getElementById('list').textContent.includes('Offline task') && document.getElementById('list').textContent.includes('queued')`));
  await shot('windows-offline.png');
  // edit an existing entry while offline (description) ...
  await ev(`window.tt.state().then(s => { const e = s.entries.find(x => x.description === 'Shared entry'); return window.tt.updateEntry(s.accountGeneration, e.id, { description: 'Shared entry (edited offline)' }); })`);
  // ... while someone else changes its project on the server
  await api('PUT', `/api/v9/workspaces/${wid}/time_entries/${shared.id}`, { workspace_id: wid, project_id: projects[1].id });
  const offlineId = await ev('window.tt.state().then(s => s.entries.find(e => e.description === "Offline task" && !e.stop).id)');
  await stopTimer(offlineId);
  await sleep(500);
  const queuedBefore = (await stateOf()).queued;
  check('offline: stop and edit are queued too (create+stop coalesce)', queuedBefore >= 2, `queued=${queuedBefore}`);
  check('offline: nothing reached the server yet', !(await findEntry('Offline task')));
  const account = require('node:crypto').createHash('sha256').update(JSON.stringify([APP_API, me.user.id])).digest('hex');
  const qfile = path.join(userData, `queue-${account}.json`);
  const queueOnDisk = JSON.parse(fs.readFileSync(qfile, 'utf8'));
  check('offline: queue persisted to disk with a negative temp id', queueOnDisk.items.some((i) => i.op.type === 'create' && i.op.tempId < 0));
  check('offline: edit recorded _base for replay', queueOnDisk.items.some((i) => i.op.type === 'update' && i.op.base && i.op.base.description === 'Shared entry'));
  await proxy.start();                       // network is back
  const replayed = await waitFor(async () => { const e = await findEntry('Offline task'); return e && e.stop ? e : null; }, 45000, 500);
  check('replay: offline entry arrives on the server, stopped', !!replayed, replayed ? `duration ${replayed.duration}s` : '');
  const merged = await waitFor(async () => (await api('GET', `/api/v9/workspaces/${wid}/time_entries/${shared.id}`)).description === 'Shared entry (edited offline)', 15000, 500);
  const after = await api('GET', `/api/v9/workspaces/${wid}/time_entries/${shared.id}`);
  check('replay: offline edit applied (description)', !!merged);
  check('replay: newer server value kept via _base (project not clobbered)', after.project_id === projects[1].id, `project ${after.project_id}`);
  check('replay: queue drained and app back online', !!(await waitFor(async () => { const st = await stateOf(); return st.queued === 0 && st.online; }, 20000)));
  await shot('windows-after-replay.png');

  // --- 8. protocol handler: a second launch with a timetracker://connect link connects a disconnected app
  await ev('window.tt.disconnect()');
  await waitFor(() => ev('!document.getElementById("viewLogin").hidden'), 8000);
  const link = `timetracker://connect?token=${encodeURIComponent(TOKEN)}&base=${encodeURIComponent(API)}`;
  if (installed) console.log('Confirm the local demo connection in the installed app:', API);
  spawn(electron, [...launchArgs, link], { env, stdio: 'ignore' }).unref();
  check('protocol link connects the running app', !!(await waitFor(() => ev('!document.getElementById("viewMain").hidden'), installed ? 90000 : 20000)));

  // --- 9. settings
  await click('#btnSettings');
  await sleep(500);
  check('settings view opens', await ev('!document.getElementById("viewSettings").hidden'));
  check('Settings shows as the current workspace page', await ev('document.querySelector("#btnSettings").getAttribute("aria-current") === "page"'));
  for (const format of ['h:mm A', 'H:mm']) {
    await ev(`(() => {
      const select = document.querySelector('#timeFormat');
      select.value = ${JSON.stringify(format)};
      select.dispatchEvent(new Event('change'));
    })()`);
    check(`Time format ${format} saves to the account`, !!(await waitFor(async () =>
      (await api('GET', '/api/v9/me/preferences'))?.time_format === format
      && await ev(`S.prefs.time_format === ${JSON.stringify(format)}`))));
    if (format === 'h:mm A') {
      await click('#navTimer');
      await click('#btnManual');
      check('12-hour mode keeps native manual time fields', await ev(`
        document.querySelectorAll('#formWrap .entry-time[type=time]').length === 2`));
      await ev(`[...document.querySelectorAll('#formWrap button')].find(b => b.textContent === 'Cancel').click()`);
      await click('#btnSettings');
    }
  }
  await shot('windows-settings.png');
  await ev('window.scrollTo(0, 99999)'); await sleep(200);
  await shot('windows-settings-more.png');
  await click('#navTimer');
  check('Timer returns to tracking with focus on its navigation button', await ev('!document.querySelector("#viewMain").hidden && document.activeElement.id === "navTimer"'));
  await click('#btnSettings');
  await ev('window.tt.hide()');
  spawn(electron, [...launchArgs], { env, stdio: 'ignore' }).unref();
  check('relaunch opens Timer from a hidden Settings window', !!(await waitFor(() => ev('!document.querySelector("#viewMain").hidden && !document.hidden'))));

  check('offline queue file is persisted in userData', fs.existsSync(qfile));
  const cred = path.join(userData, 'credentials.json');
  const credTxt = fs.existsSync(cred) ? fs.readFileSync(cred, 'utf8') : '';
  check('token is not stored in plain text', credTxt.length > 0 && !credTxt.includes(TOKEN), credTxt.includes('"enc":true') ? '(safeStorage)' : '');

  ws.close(); cleanup(); await proxy.stop().catch(() => {});
  await sleep(500);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  fs.rmSync(userData, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
