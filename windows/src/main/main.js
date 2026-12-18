'use strict';
const path = require('path');
const { createHash, randomBytes } = require('node:crypto');
const {
  app, BrowserWindow, Tray, Menu, Notification, globalShortcut, ipcMain, nativeImage, powerMonitor, safeStorage, screen, shell, dialog,
} = require('electron');

const { Store } = require('./store');
const { Controller } = require('./controller');
const { IdleService, ReminderService, PomodoroService } = require('./services');
const { parseConnectUrl, connectUrlFromArgv, workSignInGeneration } = require('../core/connect');
const { canRestartUpdate, UPDATE_CHECK_INTERVAL_MS } = require('../core/update-policy');
const { loadOrganization } = require('../core/organization');
const D = require('../core/duration');
const { entriesForDay, totalSeconds } = require('../core/entries');

const ORG = loadOrganization({ appRoot: path.join(__dirname, '..', '..') });
const WORK_WEB = ORG.webBaseURL;
const WORK_API = ORG.apiBaseURL;
const WORK_SIGN_IN_AVAILABLE = !!(WORK_WEB && WORK_API);
const UPDATE_URL = process.env.TT_UPDATE_URL || ORG.updateURL;
const DEV_AUTOCONFIRM = !app.isPackaged && process.env.TT_TEST_AUTOCONFIRM === '1';
const START_HIDDEN = process.argv.includes('--hidden');

if (process.env.TT_USER_DATA) app.setPath('userData', process.env.TT_USER_DATA);
app.setAppUserModelId(ORG.appId);

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let store, controller, idle, reminders, pomodoro;
let mainWin = null, idleWin = null, tray = null;
let quitting = false;
let desktopSignIn = null;
const workSignIn = workSignInGeneration();
let pendingUrl = connectUrlFromArgv(process.argv);
let updateState = { status: 'idle', version: null, percent: 0, message: '' };
let updateDeferred = false;
let resumeUpdateCheck = null;
let shortcutErrors = {};
let pomodoroSnap = { phase: 'idle', remainingMs: null, completed: 0, enabled: false };
let trayKey = '';

const asset = (f) => path.join(__dirname, '..', '..', 'assets', f);
const rendererFile = (f) => path.join(__dirname, '..', 'renderer', f);

// ---------------------------------------------------------------- state push

function zone() { return (controller.state.user && controller.state.user.timezone) || undefined; }

function snapshot() {
  const s = controller.state;
  return {
    ...s,
    settings: store.settings(),
    pomodoro: pomodoroSnap,
    update: { ...updateState, deferred: updateDeferred },
    shortcutErrors,
    version: app.getVersion(),
    platform: process.platform,
    zone: zone() || Intl.DateTimeFormat().resolvedOptions().timeZone,
    webBase: webBase(),
    packaged: app.isPackaged,
    awaitingWorkCode: !!desktopSignIn,
    workSignInAvailable: WORK_SIGN_IN_AVAILABLE,
    organizationName: ORG.organizationName,
    defaultServerUrl: WORK_API,
  };
}

let pushTimer = null;
function pushState() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const snap = snapshot();
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('state', snap);
    refreshTray();
  }, 30);
}

function webBase() {
  const s = controller && controller.state;
  const b = s && s.base;
  if (b && /127\.0\.0\.1|localhost/.test(b)) return b;
  return WORK_WEB;
}

// ---------------------------------------------------------------- notifications

function notify(title, body, opts = {}) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: !!opts.silent });
  n.on('click', () => { if (opts.action === 'show') showMain(); });
  n.show();
}

// ---------------------------------------------------------------- windows

function createMainWindow() {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(880, area.width);
  const height = Math.min(720, area.height);
  mainWin = new BrowserWindow({
    width, height, x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2),
    minWidth: Math.min(360, width), minHeight: Math.min(420, height),
    show: false, title: 'Time Tracker', backgroundColor: '#f6f7f9', autoHideMenuBar: true,
    icon: asset('icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.loadFile(rendererFile('index.html'));
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  mainWin.once('ready-to-show', () => { if (!START_HIDDEN || !controller.state.connected) mainWin.show(); });
}

function showMain(view) {
  if (!mainWin || mainWin.isDestroyed()) createMainWindow();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
  if (view) {
    const contents = mainWin.webContents;
    const navigate = () => contents.send('nav', view);
    if (contents.isLoadingMainFrame()) contents.once('did-finish-load', navigate);
    else navigate();
  }
}

function composeTimer(entry) {
  showMain('main');
  if (!entry) return;
  const contents = mainWin.webContents;
  const generation = controller.state.accountGeneration;
  const send = () => {
    if (generation === controller.state.accountGeneration) {
      contents.send('timer:draft', { description: entry.description, tag_ids: entry.tag_ids });
    }
  };
  if (contents.isLoadingMainFrame()) contents.once('did-finish-load', send);
  else send();
}

function continueOrCompose(entry) {
  if (entry?.project_id) return controller.continueEntry(entry.id);
  composeTimer(entry);
}

function toggleOrComposeTimer() {
  if (controller.running.length > 1) return showMain('main');
  if (controller.running.length === 1) return controller.stopTimer();
  return continueOrCompose(controller.state.entries.find((entry) => entry.stop));
}

function toggleMain() {
  if (mainWin && mainWin.isVisible() && mainWin.isFocused()) mainWin.hide(); else showMain();
}

function showIdlePrompt(pending) {
  if (idleWin && !idleWin.isDestroyed()) { idleWin.focus(); return; }
  idleWin = new BrowserWindow({
    width: 440, height: 330, resizable: false, minimizable: false, maximizable: false, alwaysOnTop: true, title: 'You were away',
    autoHideMenuBar: true, icon: asset('icon.png'), backgroundColor: '#f6f7f9',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  idleWin.setMenuBarVisibility(false);
  idleWin.loadFile(rendererFile('idle.html'));
  idleWin.webContents.once('did-finish-load', () => {
    idleWin.webContents.send('idle:show', {
      start: pending.period.start, end: pending.period.end, minutes: pending.period.minutes, reason: pending.period.reason,
      description: pending.entry.description || '', entryStart: Date.parse(pending.entry.start),
    });
  });
  idleWin.on('closed', () => { idleWin = null; if (idle.pending) idle.resolve('keep'); });
}

// ---------------------------------------------------------------- tray

function trayImage(running) {
  const img = nativeImage.createFromPath(asset(running ? 'tray-running.png' : 'tray.png'));
  return process.platform === 'darwin' ? img.resize({ width: 18, height: 18 }) : img.resize({ width: 16, height: 16 });
}

function runningLabel() {
  const cur = controller.current;
  if (!cur) return 'Time Tracker: not tracking';
  const secs = D.entrySeconds(cur, Date.now());
  const d = cur.description ? ` ${cur.description}` : ' (no description)';
  return `Time Tracker: ${D.hms(secs)}${d}`.slice(0, 120);
}

function refreshTooltip() {
  if (!tray) return;
  tray.setToolTip(runningLabel());
  if (process.platform === 'darwin') tray.setTitle(controller.current ? D.hm(D.entrySeconds(controller.current, Date.now())) : '');
}

function buildTrayMenu() {
  const s = controller.state;
  const cur = controller.current;
  const items = [];
  if (!s.connected) {
    items.push({ label: 'Connect to Time Tracker…', click: () => showMain() });
  } else {
    if (cur) {
      items.push({ label: 'Start new timer', click: () => showMain('main') });
      items.push({ label: 'Running timers', submenu: controller.running.map((entry) => ({
        label: `Stop ${(entry.description || '(no description)').slice(0, 40)}`,
        click: () => controller.stopTimer(undefined, entry.id),
      })) });
    }
    else {
      const last = s.entries.find((e) => e.stop);
      items.push({ label: last ? `Continue “${(last.description || '(no description)').slice(0, 40)}”` : 'Start timer', click: () => continueOrCompose(last) });
      if (last) items.push({ label: 'Start new timer', click: () => composeTimer() });
    }
    const today = entriesForDay(s.entries, Date.now(), zone());
    items.push({ type: 'separator' });
    items.push({ label: `Today: ${D.compact(totalSeconds(today, Date.now()))}`, enabled: false });
    const sub = today.slice(0, 10).map((e) => ({
      label: `${(e.description || '(no description)').slice(0, 36)}  ·  ${D.compact(D.entrySeconds(e, Date.now()))}${e.stop ? '' : '  ▶'}`,
      click: () => { if (e.stop) continueOrCompose(e); else showMain(); },
    }));
    items.push({ label: "Today's entries", submenu: sub.length ? sub : [{ label: 'No entries yet', enabled: false }] });
  }
  items.push({ type: 'separator' });
  items.push({ label: 'Open Time Tracker', click: () => showMain('main') });
  if (webBase()) items.push({ label: 'Open web app', click: () => shell.openExternal(webBase()) });
  items.push({ label: 'Settings…', click: () => showMain('settings') });
  items.push({ label: 'Check for updates…', click: () => checkForUpdates(true) });
  items.push({ type: 'separator' });
  items.push({ label: 'Quit Time Tracker', click: () => { quitting = true; app.quit(); } });
  return Menu.buildFromTemplate(items);
}

function refreshTray() {
  if (!tray) return;
  const s = controller.state;
  const cur = controller.current;
  const key = JSON.stringify([s.connected, cur && [cur.id, cur.description], s.entries.slice(0, 12).map((e) => [e.id, e.description, e.stop])]);
  if (key !== trayKey) {
    trayKey = key;
    tray.setImage(trayImage(!!cur));
    tray.setContextMenu(buildTrayMenu());
  }
  refreshTooltip();
}

function createTray() {
  tray = new Tray(trayImage(false));
  tray.on('click', () => toggleMain());
  tray.on('double-click', () => showMain());
  tray.setContextMenu(buildTrayMenu());
  refreshTooltip();
  setInterval(() => { refreshTooltip(); if (controller.current) trayKey = ''; }, 1000);
  // rebuild the menu (durations in labels) at most every 15 s while a timer runs
  setInterval(() => { if (controller.current) refreshTray(); }, 15000);
}

// ---------------------------------------------------------------- shortcuts

function registerShortcuts() {
  globalShortcut.unregisterAll();
  shortcutErrors = {};
  const sc = store.settings().shortcuts;
  const table = [['toggle', sc.toggle, () => controller.state.connected && toggleOrComposeTimer()], ['show', sc.show, () => showMain()]];
  for (const [name, accel, fn] of table) {
    if (!accel) continue;
    try { if (!globalShortcut.register(accel, fn)) shortcutErrors[name] = 'Another app is using this shortcut'; }
    catch (e) { shortcutErrors[name] = 'Invalid shortcut'; }
  }
  pushState();
}

// ---------------------------------------------------------------- protocol / connect

async function startWorkSignIn() {
  if (controller.state.connected || !WORK_SIGN_IN_AVAILABLE) return;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  workSignIn.advance();
  const pending = { verifier, challenge, expires: Date.now() + 10 * 60_000, busy: false };
  desktopSignIn = pending;
  const query = new URLSearchParams({ platform: 'windows', challenge, manual_code: '1' });
  try {
    await shell.openExternal(`${WORK_WEB}/app/desktop-sign-in?${query}`);
  } catch (error) {
    if (desktopSignIn === pending) desktopSignIn = null;
    throw error;
  } finally {
    pushState();
  }
}

async function finishWorkSignIn(link) {
  const pending = desktopSignIn;
  if (!WORK_SIGN_IN_AVAILABLE || !pending || pending.busy || pending.challenge !== link.challenge || controller.state.connected) return;
  pending.busy = true;
  const remainsCurrent = workSignIn.freshnessCheck();
  const isCurrent = () => remainsCurrent() && !controller.state.connected;
  showMain();
  try {
    if (pending.expires <= Date.now()) {
      desktopSignIn = null;
      throw new Error('Sign-in expired. Start sign-in again from Time Tracker.');
    }
    const response = await fetch(WORK_API + '/tt/v1/desktop/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: link.code, verifier: pending.verifier }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error('The one-time code was declined. Check the code or start sign-in again.');
    const { api_token: token } = await response.json();
    if (!isCurrent()) return;
    if (await controller.connect({ base: WORK_API, token, canConnect: isCurrent })) afterConnect();
  } catch (error) {
    if (isCurrent()) throw error;
  } finally {
    pending.busy = false;
    if (desktopSignIn === pending && controller.state.connected) desktopSignIn = null;
    pushState();
  }
}

async function handleUrl(raw) {
  const p = parseConnectUrl(raw);
  if (!p) return;
  if (p.action === 'work-sign-in') {
    try { await finishWorkSignIn(p); }
    catch { dialog.showErrorBox('Could not sign in', 'Check your connection or start sign-in again from Time Tracker.'); }
    return;
  }
  if (p.action === 'show') { showMain(); return; }
  if (p.action === 'settings') { showMain('settings'); return; }
  if (p.action !== 'connect') return;
  showMain();
  let ok = DEV_AUTOCONFIRM;
  if (!ok) {
    const r = await dialog.showMessageBox(mainWin, {
      type: 'question', buttons: ['Connect', 'Cancel'], defaultId: 0, cancelId: 1, title: 'Connect Time Tracker',
      message: 'Connect Time Tracker to this server?', detail: `${p.base}\n\nOnly continue if you started this from the Time Tracker web app.`,
    });
    ok = r.response === 0;
  }
  if (!ok) return;
  try { await connectWithToken({ base: p.base, token: p.token }); }
  catch (e) { dialog.showErrorBox('Could not connect', e.message || String(e)); }
}

function beginConnectionChange() {
  workSignIn.advance();
  desktopSignIn = null;
  return workSignIn.freshnessCheck();
}

async function connectWithToken({ base, token }) {
  const isCurrent = beginConnectionChange();
  try {
    if (await controller.connect({ base, token, canConnect: isCurrent })) {
      afterConnect();
      return true;
    }
  } catch (error) {
    if (isCurrent()) throw error;
  }
  return false;
}

function afterConnect() {
  idle.configure(); pomodoro.configure(); reminders.checkLeave();
  pushState();
}

// ---------------------------------------------------------------- auto update

let updater = null;
function setupUpdater() {
  if (!app.isPackaged && !process.env.TT_UPDATER_DEV) return;
  if (!UPDATE_URL) return; // no update feed configured: auto-update disabled
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    if (process.env.TT_UPDATE_URL) updater.setFeedURL({ provider: 'generic', url: UPDATE_URL });
    const set = (patch) => { updateState = { ...updateState, ...patch }; pushState(); };
    updater.on('checking-for-update', () => set({ status: 'checking', message: '' }));
    updater.on('update-available', (i) => set({ status: 'downloading', version: i.version, percent: 0 }));
    updater.on('update-not-available', () => set({ status: 'none', message: 'You are up to date.' }));
    updater.on('download-progress', (p) => set({ status: 'downloading', percent: Math.round(p.percent) }));
    updater.on('update-downloaded', (i) => {
      updateDeferred = false;
      set({ status: 'ready', version: i.version, percent: 100 });
      notify('Update ready', `Time Tracker ${i.version} is ready. Review the restart option in Time Tracker when convenient.`, { action: 'show' });
    });
    updater.on('error', (e) => set({ status: 'error', message: (e && e.message ? e.message : String(e)).slice(0, 200) }));
    setTimeout(checkForAutomaticUpdate, 15000);
    setInterval(checkForAutomaticUpdate, UPDATE_CHECK_INTERVAL_MS);
  } catch (e) { updateState = { status: 'error', message: String(e.message || e), version: null, percent: 0 }; }
}

function checkForUpdates(show) {
  if (show) showMain('settings');
  if (!updater) { updateState = { status: 'none', message: app.isPackaged ? (UPDATE_URL ? 'Updates are unavailable.' : 'Automatic updates are not configured for this build.') : 'Updates only run in the installed app.', version: null, percent: 0 }; pushState(); return; }
  updater.checkForUpdates().catch((e) => { updateState = { ...updateState, status: 'error', message: String(e.message || e).slice(0, 200) }; pushState(); });
}

function checkForAutomaticUpdate() {
  if (updater && updateState.status !== 'ready' && store.settings().autoUpdate) {
    updater.checkForUpdates().catch(() => {});
  }
}

function deferUpdatePrompt() {
  updateDeferred = true;
  pushState();
}

function installUpdate() {
  if (!updater || updateState.status !== 'ready') throw new Error('No update is ready to install.');
  if (!canRestartUpdate(controller.running)) throw new Error('Stop active timers before restarting to install the update.');
  quitting = true;
  updater.quitAndInstall();
}

function checkForUpdatesAfterResume() {
  clearTimeout(resumeUpdateCheck);
  resumeUpdateCheck = setTimeout(() => {
    resumeUpdateCheck = null;
    checkForAutomaticUpdate();
  }, 5000);
}

// ---------------------------------------------------------------- IPC

function ipc() {
  const h = (name, fn) => ipcMain.handle(name, async (_e, ...a) => {
    try { return { ok: true, value: await fn(...a) }; }
    catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  });
  const accountAction = (fn) => (generation, ...args) => {
    if (generation !== controller.state.accountGeneration) throw new Error('The active Time Tracker account changed.');
    return fn(...args);
  };
  h('state:get', () => snapshot());
  h('work-sign-in', startWorkSignIn);
  h('work-sign-in:code', (input) => {
    const code = typeof input === 'string' ? input.trim() : '';
    if (!desktopSignIn) throw new Error('Start sign-in from Time Tracker first.');
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('Paste the complete one-time code from the browser.');
    return finishWorkSignIn({ code, challenge: desktopSignIn.challenge });
  });
  h('connect', connectWithToken);
  h('disconnect', () => { beginConnectionChange(); controller.disconnect(); pushState(); });
  h('timer:start', accountAction((p) => controller.startTimer(p || {})));
  h('timer:stop', accountAction((id) => controller.stopTimer(undefined, id)));
  h('tag:create', accountAction((name) => controller.createTag(name)));
  h('timer:toggle', toggleOrComposeTimer);
  h('timer:continue', accountAction((id) => continueOrCompose(controller.state.entries.find((entry) => entry.id === id))));
  h('entry:suggest', accountAction((text, excludeId) => controller.suggestEntryDescriptions(text, excludeId)));
  h('entry:create', accountAction((p) => controller.createEntry(p)));
  h('entry:split', accountAction((id, at) => controller.splitEntry(id, at)));
  h('entry:update', accountAction((id, patch) => controller.updateEntry(id, patch)));
  h('entry:delete', accountAction((id) => controller.deleteEntry(id)));
  h('sync:now', () => controller.refresh());
  h('queue:retry', () => controller.retryQueue());
  h('queue:discard', accountAction((operationId) => controller.discardBlocked(operationId)));
  h('prefs:set', accountAction(async (partial) => { await controller.savePrefs(partial); idle.configure(); pomodoro.configure(); }));
  h('settings:set', (patch) => {
    const cur = store.settings();
    const next = { ...cur, ...patch, shortcuts: { ...cur.shortcuts, ...(patch.shortcuts || {}) } };
    store.saveSettings(next);
    if (patch.shortcuts) registerShortcuts();
    if ('startAtLogin' in patch) applyLoginItem(next.startAtLogin);
    idle.configure(); pomodoro.configure();
    pushState();
  });
  h('pomodoro', (cmd, projectId) => { if (cmd === 'start') pomodoro.begin(projectId); else if (cmd === 'stop') pomodoro.end(); else pomodoro.advance(); });
  h('idle:resolve', async (action) => { const ops = await idle.resolve(action); if (idleWin && !idleWin.isDestroyed()) { const w = idleWin; idleWin = null; w.destroy(); } return ops.length; });
  h('app:openWeb', (p) => { const base = webBase(); if (base) return shell.openExternal(base + (p || '')); });
  h('app:checkUpdates', () => checkForUpdates(false));
  h('app:installUpdate', installUpdate);
  h('app:deferUpdate', deferUpdatePrompt);
  h('app:quit', () => { quitting = true; app.quit(); });
  h('app:hide', () => mainWin && mainWin.hide());
}

function applyLoginItem(on) {
  try { app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }); } catch { /* unsupported platform */ }
}

// ---------------------------------------------------------------- lifecycle

app.on('second-instance', (_e, argv) => {
  const url = connectUrlFromArgv(argv);
  if (url) handleUrl(url); else if (!argv.includes('--hidden')) showMain('main');
});
app.on('open-url', (e, url) => { e.preventDefault(); if (app.isReady() && controller) handleUrl(url); else pendingUrl = url; });
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* tray app: keep running */ });
app.on('activate', () => showMain());

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  store = new Store(app.getPath('userData'), {
    encrypt: (t) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t).toString('base64') : null),
    decrypt: (b) => { try { return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(b, 'base64')) : null; } catch { return null; } },
  });
  controller = new Controller({ store });
  controller.on('state', pushState);
  idle = new IdleService({ controller, powerMonitor, store, onPrompt: showIdlePrompt });
  reminders = new ReminderService({ controller, store, notify });
  pomodoro = new PomodoroService({ controller, store, notify, beep: () => shell.beep(), onChange: (snap) => { pomodoroSnap = snap; for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('pomodoro', snap); } });

  if (app.isPackaged) { try { app.setAsDefaultProtocolClient('timetracker'); } catch { /* ignore */ } }
  ipc();
  createMainWindow();
  createTray();
  registerShortcuts();
  idle.start(); reminders.start(); pomodoro.start();
  setupUpdater();
  powerMonitor.on('resume', () => {
    checkForUpdatesAfterResume();
    if (controller.state.connected) { controller.refresh(); reminders.checkLeave(); }
  });
  powerMonitor.on('unlock-screen', () => { if (controller.state.connected) controller.refresh(); });

  await controller.init();
  idle.configure(); pomodoro.configure();
  pomodoroSnap = pomodoro.snapshot();
  pushState();
  if (pendingUrl) { const u = pendingUrl; pendingUrl = null; handleUrl(u); }
  // One-time hint: Windows often tucks new tray icons into the overflow (^) area.
  const s = store.settings();
  if (!s.trayHintShown) {
    notify('Time Tracker is in the system tray',
      "If you don't see the stopwatch icon, click the ^ arrow next to the clock (you can drag it onto the taskbar). " +
      'Opening Time Tracker from the Start menu again always shows this window.', { action: 'show' });
    store.saveSettings({ ...s, trayHintShown: true });
  }
});
