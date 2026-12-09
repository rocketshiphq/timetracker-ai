// End-to-end check in a real Chrome (Chrome for Testing / Chromium) against a local backend.
// Usage: node scripts/e2e.mjs "<chrome binary>"   (backend must be running on :8765 with TT_SEED=demo)
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const chromeBin = process.argv[2];
const TOKEN = 'demo-member-token-000000000000000';
const API = process.env.TT_API || "http://127.0.0.1:8765";
const work = mkdtempSync(join(tmpdir(), 'tt-e2e-'));
const extDir = join(here, '..');
const shots = process.env.SHOTS_DIR || work;
mkdirSync(shots, { recursive: true });

const results = [];
const check = (name, ok, extra = '') => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backend = async (path, method = 'GET', body) => {
  const r = await fetch(API + path, { method, headers: { Authorization: 'Basic ' + btoa(`${TOKEN}:api_token`), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.status === 204 ? null : r.json();
};

// ClickUp fixture: static mock of a task header; never contacts ClickUp.
const fixture = readFileSync(join(here, '..', 'test-fixtures', 'clickup-task.html'));

const chrome = spawn(chromeBin, [
  '--headless=new', `--user-data-dir=${join(work, 'profile')}`, `--load-extension=${extDir}`,
  '--disable-features=DisableLoadExtensionCommandLineSwitch', '--remote-debugging-port=9555',
  '--no-first-run', '--no-default-browser-check', '--window-size=900,900', 'about:blank',
], { stdio: 'ignore' });

// minimal CDP client
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const handlers = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method) handlers.forEach((h) => h(d)); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, (d) => (d.error ? reject(new Error(JSON.stringify(d.error))) : resolve(d.result)));
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, on: (h) => handlers.push(h), close: () => ws.close() };
}
async function waitFor(fn, ms = 10000, step = 200) {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch { /* retry */ } await sleep(step); }
  return last;
}

try {
  const ver = await waitFor(async () => (await fetch('http://localhost:9555/json/version')).json(), 20000);
  const cdp = await connect(ver.webSocketDebuggerUrl);
  cdp.on((ev) => { if (ev.method === 'Runtime.exceptionThrown') console.log('PAGE EXCEPTION', JSON.stringify(ev.params.exceptionDetails).slice(0, 400)); });
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  // Chrome for Testing ships built-in component extensions; pick ours by manifest name.
  const sw = await waitFor(async () => {
    for (const t of (await targets()).filter((x) => x.type === 'service_worker' && x.url.endsWith('/background.js'))) {
      const sid = (await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, sid);
      const r = await cdp.send('Runtime.evaluate', { expression: 'chrome.runtime.getManifest().name', returnByValue: true }, sid);
      if (r.result?.value === 'Time Tracker') return t;
    }
    return null;
  }, 15000);
  check('service worker running', !!sw, sw?.url);
  const extId = new URL(sw.url).host;
  const attach = async (targetId) => (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const evalIn = async (sessionId, expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  const swS = await attach(sw.targetId);
  await cdp.send('Runtime.enable', {}, swS);

  // Clean slate on the backend
  for (const entry of await backend('/api/v9/me/time_entries/running')) {
    await backend(`/api/v9/workspaces/${entry.workspace_id}/time_entries/${entry.id}/stop`, 'PATCH');
  }

  async function openPage(url) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const s = await attach(targetId);
    await cdp.send('Runtime.enable', {}, s); await cdp.send('Page.enable', {}, s);
    const nav = await cdp.send('Page.navigate', { url }, s);
    if (nav.errorText) console.log('navigate error', url, nav.errorText);
    await sleep(500);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 700, deviceScaleFactor: 2, mobile: false }, s).catch(() => {});
    return { targetId, s };
  }
  const shot = async (p, name) => {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, p.s);
    (await import('node:fs')).writeFileSync(join(shots, name), Buffer.from(r.data, 'base64'));
  };

  // 1. Options page: fill and save settings through the real form
  const setup = await openPage(`chrome-extension://${extId}/popup/popup.html`);
  // Default server/web URLs come from lib/organization.js (empty in a checkout, filled in by scripts/package.py).
  const { TEAM_API_URL, TEAM_WEB_URL } = await import('../lib/core.js');
  check('fresh install: popup shows setup and the configured web link', await waitFor(() => evalIn(setup.s, `!document.getElementById('setup').hidden && (${JSON.stringify(TEAM_WEB_URL)} ? document.getElementById('web-link').href === ${JSON.stringify(TEAM_WEB_URL)} : document.getElementById('web-link').getAttribute('href') === '#')`)));
  await evalIn(setup.s, `chrome.storage.local.set({webUrl:'https://web-cache.example.test'}).then(()=>location.reload())`);
  check('existing install: popup ignores a cached web URL for the configured server', await waitFor(() => evalIn(setup.s, `!document.getElementById('setup').hidden && (${JSON.stringify(TEAM_WEB_URL)} ? document.getElementById('web-link').href === ${JSON.stringify(TEAM_WEB_URL)} : true)`)));
  await evalIn(setup.s, `chrome.storage.local.remove('webUrl')`);
  const opt = await openPage(`chrome-extension://${extId}/options/options.html`);
  await waitFor(() => evalIn(opt.s, `!!document.getElementById('serverUrl') && document.readyState==='complete'`));
  await sleep(500);
  check('fresh install: configured server is filled in (empty when unconfigured)', await evalIn(opt.s, `document.getElementById('serverUrl').value === ${JSON.stringify(TEAM_API_URL)}`));
  await evalIn(opt.s, `(async()=>{
    document.getElementById('serverUrl').value='${API}';
    document.getElementById('token').value='${TOKEN}';
    document.getElementById('idleEnabled').checked=true;
    document.getElementById('remindersEnabled').checked=true;
    document.getElementById('test').click();
  })()`);
  await waitFor(() => evalIn(opt.s, `document.getElementById('test-result').textContent.startsWith('Connected')`));
  const testMsg = await evalIn(opt.s, `document.getElementById('test-result').textContent`);
  check('options: test connection', testMsg.startsWith('Connected as'), testMsg);
  await evalIn(opt.s, `(()=>{ const sel=document.getElementById('defaultProjectId'); sel.value=[...sel.options].find(o=>o.text==='Internal').value; document.querySelector('button.primary').click(); })()`);
  await sleep(600);
  const saved = await evalIn(opt.s, `chrome.storage.local.get('settings').then(r=>r.settings)`);
  check('options: settings saved in storage.local', saved.token === TOKEN && saved.idleEnabled && saved.remindersEnabled && saved.defaultProjectId, JSON.stringify({ ...saved, token: '***' }));
  const sync = await evalIn(opt.s, `chrome.storage.sync.get(null).then(r=>JSON.stringify(r))`);
  check('options: token not in storage.sync', sync === '{}');
  await shot(opt, 'options.png');

  // 2. Popup: start a timer with description + project
  const pop = await openPage(`chrome-extension://${extId}/popup/popup.html`);
  await waitFor(() => evalIn(pop.s, `document.getElementById('main').hidden===false && document.querySelectorAll('#project-list').length===1`));
  await sleep(1200);
  await evalIn(pop.s, `(()=>{ const d=document.getElementById('description'); d.value='E2E popup timer'; d.dispatchEvent(new Event('input')); document.getElementById('project-btn').click(); })()`);
  await evalIn(pop.s, `[...document.querySelectorAll('#project-list li')].find(l=>l.textContent==='Acme Apps').click()`);
  await evalIn(pop.s, `document.getElementById('billable-btn').click()`);
  await evalIn(pop.s, `document.getElementById('toggle').click()`);
  const started = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description === 'E2E popup timer' ? c : null; }, 8000);
  check('popup: start -> backend sees running entry', !!started, started ? `id=${started.id} project=${started.project_id} billable=${started.billable}` : '');
  check('popup: project + billable sent', started && started.project_id === 150000409 && started.billable === true);
  await sleep(2500);
  const dur = await evalIn(pop.s, `document.getElementById('duration').textContent`);
  check('popup: live duration ticking', /^0:00:0[1-9]|^0:00:[1-5]\d/.test(dur), dur);
  await shot(pop, 'popup-running.png');

  // 3. Badge from service worker
  await evalIn(swS, `refreshOnce()`).catch(() => {});
  const badge = await waitFor(async () => { const t = await evalIn(swS, `chrome.action.getBadgeText({})`); return t ? t : null; }, 6000);
  check('background: badge shows running time', /^\d+:\d\d$/.test(badge || ''), `badge="${badge}"`);

  // 4. Edit the running entry (description) via popup
  await evalIn(pop.s, `(()=>{ const d=document.getElementById('description'); d.focus(); d.value='E2E renamed'; d.blur(); })()`);
  const renamed = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description === 'E2E renamed' ? c : null; }, 6000);
  check('popup: editing running entry updates backend', !!renamed);

  // 5. Cross-device: stop on backend, popup/worker poll picks it up
  await backend(`/api/v9/workspaces/${started.workspace_id}/time_entries/${started.id}/stop`, 'PATCH');
  await evalIn(swS, `chrome.alarms.get('tt-tick').then(a=>!!a)`).then((has) => check('background: tick alarm registered', has));
  await evalIn(swS, `chrome.runtime.sendMessage ? 0 : 0`);
  const r = await evalIn(pop.s, `chrome.runtime.sendMessage({type:'refresh'})`);
  check('background: refresh after remote stop clears current', r && r.current === null);
  await sleep(500);
  check('background: badge cleared', (await evalIn(swS, `chrome.action.getBadgeText({})`)) === '');

  // 6. Popup stop flow
  await evalIn(pop.s, `location.reload()`);
  await sleep(1500);
  await evalIn(pop.s, `(()=>{ const d=document.getElementById('description'); d.value='E2E stop test'; document.getElementById('toggle').click(); })()`);
  await waitFor(async () => (await backend('/api/v9/me/time_entries/current'))?.description === 'E2E stop test', 6000);
  await sleep(1500);
  await evalIn(pop.s, `document.getElementById('toggle').click()`);
  const stopped = await waitFor(async () => (await backend('/api/v9/me/time_entries/current')) === null, 6000);
  check('popup: stop -> backend current is null', stopped);
  await sleep(800);
  const listed = await evalIn(pop.s, `[...document.querySelectorAll('#entries .desc')].map(e=>e.textContent)`);
  check('popup: today list shows stopped entries', listed.includes('E2E stop test') && listed.includes('E2E renamed'), JSON.stringify(listed));
  await shot(pop, 'popup-today.png');

  const remoteEntry = await backend(`/api/v9/workspaces/${started.workspace_id}/time_entries`, 'POST', {
    created_with: 'remote-client-test', workspace_id: started.workspace_id, project_id: started.project_id,
    start: new Date().toISOString(), duration: -1, description: 'E2E remote start',
  });
  await evalIn(pop.s, `location.reload()`);
  check('popup: opens on a timer started by another client', await waitFor(() => evalIn(pop.s, `
    document.getElementById('description').value === 'E2E remote start'
      && document.getElementById('toggle').textContent === 'Stop'
  `)));
  await evalIn(pop.s, `(() => {
    document.getElementById('start-another').click();
    document.getElementById('description').value = 'E2E parallel start';
    document.getElementById('tags-btn').click();
    document.getElementById('new-tag').value = 'E2E AI';
    document.getElementById('create-tag-form').requestSubmit();
  })()`);
  check('popup: a regular member can create and select a tag', await waitFor(() => evalIn(pop.s, `document.getElementById('tags-label').textContent === 'E2E AI'`)));
  await evalIn(pop.s, `document.getElementById('toggle').click()`);
  const parallelEntry = await waitFor(async () => {
    const running = await backend('/api/v9/me/time_entries/running');
    return running.some((entry) => entry.id === remoteEntry.id) && running.find((entry) => entry.description === 'E2E parallel start');
  });
  check('popup: starting another timer keeps the remote timer running', !!parallelEntry);
  check('popup: new tag was written to the entry', Array.isArray(parallelEntry?.tag_ids) && parallelEntry.tag_ids.length === 1);
  await evalIn(pop.s, `document.querySelector('[aria-label="Stop E2E remote start"]').click()`);
  check('popup: stops the same remotely started entry', await waitFor(async () => {
    const entry = await backend(`/api/v9/workspaces/${started.workspace_id}/time_entries/${remoteEntry.id}`);
    const current = await backend('/api/v9/me/time_entries/current');
    return !!entry?.stop && entry.duration >= 0 && current?.id === parallelEntry?.id;
  }));
  await evalIn(pop.s, `document.querySelector('[aria-label="Stop E2E parallel start"]').click()`);
  await waitFor(async () => (await backend('/api/v9/me/time_entries/current')) === null);

  // 7. Keyboard command handler path (message toggle) starts + stops
  const t1 = await evalIn(pop.s, `chrome.runtime.sendMessage({type:'toggle'}).then(r=>r.current&&r.current.id)`);
  check('command toggle: starts', !!t1 && !!(await backend('/api/v9/me/time_entries/current')));
  await evalIn(pop.s, `chrome.runtime.sendMessage({type:'toggle'})`);
  check('command toggle: stops', (await backend('/api/v9/me/time_entries/current')) === null);

  // 8. Context menu registered
  // (cannot click a native menu in headless; verify registration by checking the item was created via an API round trip)
  const menu = await evalIn(swS, `new Promise(res=>{ try { chrome.contextMenus.create({id:'tt-probe',title:'x'},()=>res(chrome.runtime.lastError? 'err':'ok')) } catch(e){res(String(e))} })`);
  check('contextMenus API usable by worker', menu === 'ok', menu);

  // 9. ClickUp fixture content script
  // Headless-new Chrome stalls on http(s) navigations in this environment, so the real content script
  // (content/integration.js, unmodified) is exercised on an extension page: fixture markup replaces the body and the
  // page URL is supplied through the script's test hook. Real chrome.runtime messaging to the worker, real storage.
  const { INTEGRATIONS } = await import('../lib/integrations.js');
  const { SITE_CASES } = await import('../tests/fixtures/sites.mjs');
  const allOn = Object.fromEntries(INTEGRATIONS.map((i) => [i.id, true]));
  await evalIn(opt.s, `chrome.storage.local.get('settings').then(r=>chrome.storage.local.set({settings:{...r.settings,integrations:${JSON.stringify(allOn)}}}))`);
  const fixtureHtml = (f) => readFileSync(join(here, '..', f), 'utf8');
  async function integrationPage(url, html) {
    const page = await openPage(`chrome-extension://${extId}/options/options.html`);
    await sleep(500);
    const title = (/<title>([^<]*)<\/title>/.exec(html) || [])[1] || '';
    const body = html.replace(/<title>[^<]*<\/title>/, '').replace(/<script>[\s\S]*<\/script>/, '');
    await evalIn(page.s, `(async()=>{
      document.body.innerHTML = ${JSON.stringify(body)};
      document.title = ${JSON.stringify(title)};
      window.__ttTestUrl = ${JSON.stringify(url)};
      window.rerender = () => { const wrap = document.querySelector('[data-test="task-title"]'); const h = wrap.innerHTML.replace(/<button[^>]*data-tt-button[\\s\\S]*?<\\/button>/g, ''); wrap.innerHTML = ''; setTimeout(() => { wrap.innerHTML = h; }, 100); };
      await import(chrome.runtime.getURL('content/integration.js'));
    })()`);
    return page;
  }
  const cu = await integrationPage('https://app.clickup.com/t/86e2e1', fixtureHtml('test-fixtures/clickup-task.html'));
  const btnText = await waitFor(() => evalIn(cu.s, `document.querySelector('[data-tt-button]')?.textContent`), 10000, 300);
  check('clickup: button injected next to title', btnText === '▶ Start timer', btnText);
  check('clickup: button sits right after the title element', await evalIn(cu.s, `document.querySelector('[data-tt-button]').previousElementSibling === document.querySelector('#title')`));
  await evalIn(cu.s, `document.querySelector('[data-tt-button]').click()`);
  const cuEntry = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description.startsWith('[86e2e1]') ? c : null; }, 8000);
  check('clickup: click starts "[id] Title"', cuEntry?.description === '[86e2e1] Fix login redirect bug', cuEntry?.description);
  check('clickup: project guessed from breadcrumb (Acme Apps)', cuEntry?.project_id === 150000409, String(cuEntry?.project_id));
  const stopTxt = await waitFor(() => evalIn(cu.s, `(()=>{const t=document.querySelector('[data-tt-button]')?.textContent; return t&&t.startsWith('■ Stop')?t:null})()`), 6000, 300);
  check('clickup: button flips to Stop with duration', !!stopTxt, stopTxt);
  await shot(cu, 'clickup-running.png');
  await evalIn(cu.s, `rerender()`);
  const back = await waitFor(() => evalIn(cu.s, `document.querySelector('[data-tt-button]')?.textContent?.startsWith('■ Stop')`), 6000, 300);
  check('clickup: button re-injected after header re-render (MutationObserver)', !!back);
  await evalIn(cu.s, `document.querySelector('[data-tt-button]').click()`);
  check('clickup: Stop click stops the timer', await waitFor(async () => (await backend('/api/v9/me/time_entries/current')) === null, 6000));
  // setting off hides button
  await cdp.send('Page.bringToFront', {}, cu.s);
  await evalIn(cu.s, `window.__ev=0; chrome.storage.onChanged.addListener((c,a)=>{window.__ev++; window.__last=a+':'+Object.keys(c)})`);
  await evalIn(opt.s, `chrome.storage.local.get('settings').then(r=>chrome.storage.local.set({settings:{...r.settings,integrations:{...r.settings.integrations,clickup:false}}}))`);
  const removed = await waitFor(() => evalIn(cu.s, `!document.querySelector('[data-tt-button]')`), 6000, 300);
  check('clickup: disabling setting removes button', removed, removed ? '' : await evalIn(cu.s, `(async()=>window.__ev+' '+window.__last+' '+JSON.stringify((await chrome.storage.local.get('settings')).settings.integrations))()`));

  // 9b. Other integrations: button appears with the right placement (floating vs after title); never clicked
  const cases = [
    ['notion', 'https://www.notion.so/Q4-Roadmap-0123456789abcdef0123456789abcdef', 'tests/fixtures/notion-page.html', true],
    ['google', 'https://docs.google.com/document/d/1AbC_d-9/edit', 'tests/fixtures/gdoc.html', true],
    ['gmail', 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQbdkjHhZZZ', 'tests/fixtures/gmail-thread.html', true],
    ['github', 'https://github.com/octo-org/time-tracker/issues/42', 'tests/fixtures/github-issue.html', false],
  ];
  for (const [name, url, file, floating] of cases) {
    const pg = await integrationPage(url, fixtureHtml(file));
    const got = await waitFor(() => evalIn(pg.s, `(()=>{const b=document.querySelector('[data-tt-button]'); return b ? (b.dataset.floating==='1' ? 'floating' : 'inline')+'|'+b.textContent : null})()`), 8000, 300);
    check(`${name}: button injected (${floating ? 'floating' : 'after title'})`, got === `${floating ? 'floating' : 'inline'}|▶ Start timer`, String(got));
  }
  const gh = await integrationPage('https://github.com/octo-org/time-tracker/issues/42', fixtureHtml('tests/fixtures/github-issue.html'));
  await waitFor(() => evalIn(gh.s, `!!document.querySelector('[data-tt-button]')`), 6000, 300);
  await evalIn(gh.s, `document.querySelector('[data-tt-button]').click()`);
  const ghEntry = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description.startsWith('[octo-org/time-tracker#42]') ? c : null; }, 8000);
  check('github: click starts "[owner/repo#n] Title"', ghEntry?.description === '[octo-org/time-tracker#42] Crash on startup', ghEntry?.description);
  await evalIn(gh.s, `document.querySelector('[data-tt-button]').click()`);
  await waitFor(async () => (await backend('/api/v9/me/time_entries/current')) === null, 6000);

  // 9c. Required fields: backend answers 400 on stop without a project; popup shows it and opens the project picker
  const ADMIN = 'demo-admin-token-0000000000000000';
  const adminCall = (path, method, body) => fetch(API + path, { method, headers: { Authorization: 'Basic ' + btoa(`${ADMIN}:api_token`), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
  const wid = started.workspace_id;
  try {
    const st = await adminCall(`/api/v9/workspaces/${wid}`, 'PUT', { required_fields: ['project'] });
    check('admin set required_fields=[project]', st === 200, String(st));
    await evalIn(opt.s, `chrome.storage.local.get('settings').then(r=>chrome.storage.local.set({settings:{...r.settings,defaultProjectId:null}}))`);
    const pop2 = await openPage(`chrome-extension://${extId}/popup/popup.html`);
    await waitFor(() => evalIn(pop2.s, `document.getElementById('main').hidden===false && document.querySelectorAll('#project-list li').length>=0`));
    await sleep(1200);
    await evalIn(pop2.s, `(()=>{ document.getElementById('description').value='E2E required fields'; document.getElementById('toggle').click(); })()`);
    await waitFor(async () => (await backend('/api/v9/me/time_entries/current'))?.description === 'E2E required fields', 6000);
    await sleep(1500);
    await evalIn(pop2.s, `document.getElementById('toggle').click()`);
    await sleep(1500);
    const errTxt = await evalIn(pop2.s, `document.getElementById('error').textContent`);
    const menuOpen = await evalIn(pop2.s, `!document.getElementById('project-menu').hidden`);
    const stillRunning = !!(await backend('/api/v9/me/time_entries/current'));
    check('popup: 400 on stop shows backend message', /required fields/i.test(errTxt) && stillRunning, errTxt);
    check('popup: project picker opened after 400', menuOpen);
    await shot(pop2, 'popup-required-fields.png');
    await evalIn(pop2.s, `[...document.querySelectorAll('#project-list li')].find(l=>l.textContent==='Internal').click()`);
    await sleep(800);
    await evalIn(pop2.s, `document.getElementById('toggle').click()`);
    check('popup: after picking a project, stop succeeds', await waitFor(async () => (await backend('/api/v9/me/time_entries/current')) === null, 6000));
  } finally {
    await adminCall(`/api/v9/workspaces/${wid}`, 'PUT', { required_fields: [] });
  }

  // 9d. Optional-integration registration: nothing registered without host permission
  const regs = await evalIn(opt.s, `chrome.runtime.sendMessage({type:'syncIntegrations'}).then(()=>chrome.scripting.getRegisteredContentScripts()).then(r=>JSON.stringify(r.map(x=>x.id)))`);
  check('integrations: none registered without granted host permission', regs === '[]', regs);

  // 9e. Every declarative integration on its fixture (real content script; button key must match the expected key)
  const decode = (h) => h.replace(/&middot;/g, '·').replace(/&ndash;/g, '–');
  let fixtureOk = 0, fixtureTotal = 0;
  for (const c of SITE_CASES.filter((x) => x.expect)) {
    fixtureTotal += 1;
    const pg = await integrationPage(c.url, decode(c.html));
    const got = await waitFor(() => evalIn(pg.s, `document.querySelector('[data-tt-button]')?.dataset.key || null`), 6000, 250);
    if (got === c.expect.key) fixtureOk += 1; else console.log('  fixture mismatch', c.id, c.url, got);
    await cdp.send('Target.closeTarget', { targetId: pg.targetId }).catch(() => {});
  }
  check(`integrations: ${fixtureTotal} fixture pages across ${new Set(SITE_CASES.filter((x) => x.expect).map((x) => x.id)).size} tools got a button with the right key`, fixtureOk === fixtureTotal, `${fixtureOk}/${fixtureTotal}`);
  const negative = SITE_CASES.filter((x) => x.expect === null)[0];
  const npg = await integrationPage(negative.url, decode(negative.html));
  await sleep(1500);
  check('integrations: no button on a non-item page', await evalIn(npg.s, `!document.querySelector('[data-tt-button]')`));

  // 9f. Generic fallback: page title cleaning + host project guess via the worker, and the floating button
  const prev = await evalIn(opt.s, `chrome.runtime.sendMessage({type:'pagePreview', title:'(2) Quarterly plan - Acme Apps', url:'https://www.acmeapps.com/plan'})`);
  check('generic: title cleaned and project guessed from host', prev.description === 'Quarterly plan' && prev.project_id === 150000409, JSON.stringify(prev));
  const sp = await evalIn(opt.s, `chrome.runtime.sendMessage({type:'startPage', title:'(2) Quarterly plan - Acme Apps', url:'https://www.acmeapps.com/plan'}).then(r=>r.current&&r.current.description)`);
  const gEntry = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description === 'Quarterly plan' ? c : null; }, 6000);
  check('generic: startPage starts a timer on the backend', sp === 'Quarterly plan' && gEntry?.project_id === 150000409, JSON.stringify(gEntry && [gEntry.description, gEntry.project_id]));
  await evalIn(opt.s, `chrome.runtime.sendMessage({type:'stop', entryId:${JSON.stringify(gEntry?.id)}})`);
  const gp = await openPage(`chrome-extension://${extId}/options/options.html`);
  await sleep(500);
  await evalIn(gp.s, `(async()=>{ document.title = 'Weekly sync'; await import(chrome.runtime.getURL('content/generic.js')); })()`);
  const gbtn = await waitFor(() => evalIn(gp.s, `document.querySelector('[data-tt-generic]')?.textContent`), 6000, 250);
  check('generic: floating button appears', gbtn === '▶', String(gbtn));
  await evalIn(gp.s, `document.querySelector('[data-tt-generic]').click()`);
  const gStart = await waitFor(async () => { const c = await backend('/api/v9/me/time_entries/current'); return c && c.description === 'Weekly sync' ? c : null; }, 6000);
  check('generic: button click starts a timer with the page title', !!gStart);
  check('generic: button shows running state', !!(await waitFor(() => evalIn(gp.s, `document.querySelector('[data-tt-generic]')?.dataset.state==='running'`), 5000, 250)));
  const otherDevice = await backend(`/api/v9/workspaces/${started.workspace_id}/time_entries`, 'POST', {
    created_with: 'remote-client-test', workspace_id: started.workspace_id, project_id: started.project_id,
    start: new Date().toISOString(), duration: -1, description: 'E2E different device',
  });
  await evalIn(gp.s, `document.querySelector('[data-tt-generic]').click()`);
  check('generic: button stops its entry and keeps the other device running', await waitFor(async () => {
    const running = await backend('/api/v9/me/time_entries/running');
    return running.length === 1 && running[0]?.id === otherDevice.id;
  }));
  await backend(`/api/v9/workspaces/${otherDevice.workspace_id}/time_entries/${otherDevice.id}/stop`, 'PATCH');

  // 9g. Offline queue (server URL pointed at a closed port = network down)
  const setUrl = (u) => evalIn(opt.s, `chrome.storage.local.get('settings').then(r=>chrome.storage.local.set({settings:{...r.settings,serverUrl:'${u}'}}))`);
  const todayList = async () => backend(`/api/v9/me/time_entries?start_date=${encodeURIComponent(new Date(Date.now() - 864e5).toISOString())}&end_date=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`);
  await setUrl('http://127.0.0.1:1');
  await sleep(500);
  const po = await openPage(`chrome-extension://${extId}/popup/popup.html`);
  await waitFor(() => evalIn(po.s, `document.getElementById('main').hidden===false`));
  await sleep(1500);
  const bannerOff = await evalIn(po.s, `document.getElementById('offline').textContent`);
  check('offline: popup shows an offline notice', /offline/i.test(bannerOff), bannerOff);
  await evalIn(po.s, `(()=>{ document.getElementById('description').value='E2E offline'; document.getElementById('toggle').click(); })()`);
  await waitFor(() => evalIn(po.s, `document.getElementById('toggle').textContent==='Stop'`), 6000);
  check('offline: start works optimistically', (await evalIn(po.s, `chrome.storage.local.get('current').then(r=>String(r.current&&r.current.id))`)).startsWith('local-'));
  await sleep(1500);
  await evalIn(po.s, `document.getElementById('toggle').click()`);
  await waitFor(() => evalIn(po.s, `document.getElementById('toggle').textContent==='Start'`), 6000);
  const qlen = await evalIn(po.s, `chrome.storage.local.get('offlineQueue').then(r=>(r.offlineQueue||[]).length)`);
  check('offline: start+stop folded into one queued entry', qlen === 1, String(qlen));
  check('offline: popup lists the queued entry', (await evalIn(po.s, `[...document.querySelectorAll('#entries .desc')].map(e=>e.textContent).includes('E2E offline')`)));
  check('offline: backend has not seen it yet', !(await todayList()).some((e) => e.description === 'E2E offline'));
  await shot(po, 'popup-offline.png');
  await setUrl(API);
  await sleep(500);
  const sy = await evalIn(po.s, `chrome.runtime.sendMessage({type:'sync'})`);
  const synced = await waitFor(async () => (await todayList()).find((e) => e.description === 'E2E offline'), 6000);
  check('offline: replay on reconnect creates the completed entry', !!synced && synced.stop && synced.duration >= 1, JSON.stringify(sy) + ' ' + (synced ? synced.duration : ''));
  check('offline: queue drained', (await evalIn(po.s, `chrome.storage.local.get('offlineQueue').then(r=>(r.offlineQueue||[]).length)`)) === 0);

  // Offline edit of a server entry sends _base; unrelated server-side change survives
  const mergeEntry = await backend(`/api/v9/workspaces/${wid}/time_entries`, 'POST', { created_with: 'e2e', workspace_id: wid, start: new Date().toISOString(), duration: -1, description: 'E2E merge' });
  await setUrl('http://127.0.0.1:1');
  await sleep(500);
  const edited = await evalIn(po.s, `(async()=>{ const m = await import('../lib/sync.js'); const r = await m.doEdit(${JSON.stringify(mergeEntry)}, {description:'E2E merge edited'}); const q = await m.getQueue(); return JSON.stringify({queued:r.queued, op:q[0]}) })()`);
  const ed = JSON.parse(edited);
  check('offline: edit queued with _base of the patched field', ed.queued && ed.op.op === 'edit' && ed.op.base.description === 'E2E merge', edited);
  await backend(`/api/v9/workspaces/${wid}/time_entries/${mergeEntry.id}`, 'PUT', { project_id: 150000421 }); // other device changes the project
  await setUrl(API);
  await sleep(500);
  await evalIn(po.s, `chrome.runtime.sendMessage({type:'sync'})`);
  const merged = await waitFor(async () => { const m = (await todayList()).find((e) => e.id === mergeEntry.id); return m && m.description === 'E2E merge edited' ? m : null; }, 6000);
  check('offline: replayed edit applied and the other device\'s project change kept', !!merged && merged.project_id === 150000421, merged ? String(merged.project_id) : '');
  await backend(`/api/v9/workspaces/${wid}/time_entries/${mergeEntry.id}/stop`, 'PATCH');

  // 10. Idle prompt + reminder notifications use the real notifications API
  const notif = await evalIn(swS, `new Promise(res=>chrome.notifications.create('tt-probe',{type:'basic',iconUrl:'icons/icon-128.png',title:'t',message:'m',buttons:[{title:'a'},{title:'b'}]},id=>res(chrome.runtime.lastError?'err:'+chrome.runtime.lastError.message:'ok')))`);
  check('notifications with 2 buttons accepted', notif === 'ok', notif);
  const idleOk = await evalIn(swS, `new Promise(res=>{chrome.idle.queryState(15,s=>res(s))})`);
  check('idle API available', ['active', 'idle', 'locked'].includes(idleOk), idleOk);

  cdp.close();
} catch (e) {
  console.error('E2E error:', e);
  results.push(['e2e crashed', false]);
} finally {
  chrome.kill();
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed. Screenshots: ${shots}`);
  process.exit(failed ? 1 : 0);
}
