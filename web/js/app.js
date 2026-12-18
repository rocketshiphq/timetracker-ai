import { appPath, basePath, stripBasePath } from './base.js';
// App bootstrap: session, navigation, global services.
import { loadSession, loadMeta, state, on, workspace, setWorkspace, clearCachedSession } from './state.js';
import { route, startRouter, navigate, pathInfo, preloadRoute } from './router.js';
import { h, icon, menu, toast, toastError } from './ui.js';
import { syncState } from './queue.js';
import { get } from './api.js';
import { accessDeniedCopy, installSessionRecovery } from './session-recovery.js';

route('track', () => import('./views/tracker.js'));
route('reports', () => import('./views/reports.js'));
route('dashboard', () => import('./views/dashboard.js'));
route('admin', () => import('./views/admin.js'));
route('insights', () => import('./views/insights.js'));
route('desktop-sign-in', () => import('./views/desktop-sign-in.js'));
route('settings', () => import('./views/settings.js'));

function applyTheme() {
  let t = null;
  try { t = localStorage.getItem('tt.theme'); } catch { /* ignore */ }
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}
export function setTheme(t) {
  try { if (t === 'auto') localStorage.removeItem('tt.theme'); else localStorage.setItem('tt.theme', t); } catch { /* ignore */ }
  applyTheme();
}

const managementLinks = [
  ['admin/projects', 'Projects', 'folder'],
  ['admin/members', 'Members', 'people'], ['admin/tags', 'Tags', 'tag'],
];

function renderNav() {
  const nav = document.getElementById('nav');
  const { section, sub } = pathInfo();
  const savedHref = pinnedReports.find((r) => r.href === stripBasePath(location.pathname) + location.search)?.href;
  const adminSection = 'admin/' + (sub || 'members');
  const activeSection = section === 'admin'
    ? (managementLinks.some(([path]) => path === adminSection) ? adminSection : 'admin/workspace')
    : section;
  const current = savedHref || activeSection;

  function group(label, items) {
    if (!items.length) return null;
    return h('div.nav-group', h('div.nav-heading', label), items.map(([path, name, symbol]) =>
      h('a', { href: path.startsWith('/') ? path : '/app/' + path, 'aria-current': current === path ? 'page' : null,
        title: name }, icon(symbol, 18), h('span', name))));
  }

  if (state.session?.guest) {
    nav.replaceChildren(group('Track', [['track', 'Timer', 'clock']]));
    return;
  }
  nav.replaceChildren(...[
    group('Track', [['track', 'Timer', 'clock'], ['dashboard', 'Overview', 'grid']]),
    group('Analyze', [['reports', 'Reports', 'chart'], ['insights', 'Insights', 'search']]),
    group('Pinned reports', pinnedReports.map((r) => [r.href, r.name, 'star'])),
    group('Manage', state.admin ? [...managementLinks, ['admin/workspace', 'Admin', 'gear']] : []),
    group('Preferences', [['settings', 'Settings', 'gear']]),
  ].filter(Boolean));
}

function setupSidebar() {
  const shell = document.getElementById('workspace-shell');
  const sidebar = document.getElementById('sidebar');
  const toggle = document.getElementById('sidebar-toggle');
  const narrow = matchMedia('(max-width: 840px)');
  const open = () => shell.hasAttribute('data-nav-open');

  function setOpen(next) {
    shell.toggleAttribute('data-nav-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    sidebar.inert = narrow.matches && !next;
  }

  toggle.append(icon('menu', 22));
  toggle.addEventListener('click', () => {
    setOpen(!open());
    if (open()) (sidebar.querySelector('[aria-current="page"]') || sidebar.querySelector('.nav a'))?.focus();
  });
  narrow.addEventListener('change', () => setOpen(false));
  document.addEventListener('click', (event) => {
    if (open() && !sidebar.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open() && !event.defaultPrevented) {
      setOpen(false);
      toggle.focus();
    }
  });
  document.addEventListener('route', () => {
    const opened = open();
    setOpen(false);
    renderNav();
    if (opened) document.getElementById('view').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  });
  setOpen(false);
}

let pinnedReports = [];
async function refreshPinnedReports() {
  try {
    const reports = await get(`/tt/v1/workspaces/${state.wid}/saved_reports`);
    pinnedReports = reports.filter((r) => r.pinned).map((r) => ({
      name: r.name,
      href: r.kind === 'custom' ? `/app/reports/custom?id=${r.id}` : `/app/reports/${{ summary: 'summary', search: 'detailed', weekly: 'weekly' }[r.kind]}?saved=${r.id}`,
    }));
    renderNav();
  } catch { /* navigation remains usable if reports are temporarily unavailable */ }
}

function renderSync() {
  const el = document.getElementById('sync');
  const s = syncState({ online: state.online, pending: state.pending, syncing: state.syncing, pendingProject: state.pendingProject });
  el.textContent = s.label;
  el.dataset.state = s.key;
}

let signingOut = false;
const signOutPath = () => basePath() ? '/logout' : '/?gcp-iap-mode=CLEAR_LOGIN_COOKIE';
const signOutEvent = 'tt.sign-out';
async function signOut() {
  if (signingOut) return;
  signingOut = true;
  try {
    if (!navigator.onLine) {
      toast('Reconnect to the internet to sign out.', { kind: 'error' });
      return;
    }
    const { hasUnsyncedChanges } = await import('./data.js');
    if (await hasUnsyncedChanges()) {
      toast('Wait for your time entries to sync before signing out.', { kind: 'error' });
      return;
    }
    clearCachedSession();
    try { localStorage.setItem(signOutEvent, String(Date.now())); } catch { /* Storage may be disabled. */ }
    // A sign-in portal owns the shared session. Its logout URL is outside the Time Tracker mount.
    location.replace(signOutPath());
  } catch (error) {
    toastError(error);
  } finally {
    signingOut = false;
  }
}

function forbiddenPage() {
  const { title, detail } = accessDeniedCopy(state.forbiddenMessage);
  document.getElementById('view').replaceChildren(h('div.card', { style: { maxWidth: '520px', margin: '48px auto' } },
    h('h1', title),
    h('p', detail),
    h('button.btn', { type: 'button', onclick: signOut }, 'Sign out')));
}

function ensureCurrentShell() {
  const url = new URL(location.href);
  const triedRefresh = url.searchParams.has('tt-refresh');
  if (document.getElementById('workspace-shell')) {
    if (triedRefresh) {
      url.searchParams.delete('tt-refresh');
      history.replaceState(history.state, '', url);
    }
    return true;
  }
  if (!triedRefresh && navigator.onLine) {
    url.searchParams.set('tt-refresh', Date.now().toString(36));
    location.replace(url);
  } else {
    document.getElementById('view')?.replaceChildren(h('div.card.error-card', { role: 'alert' },
      'Open Time Tracker while online to load the latest page.',
      h('p', h('button.btn', { onclick: () => location.reload() }, 'Retry'))));
  }
  return false;
}

function showSessionRefresh() {
  const banner = h('div#session-refresh.banner.banner-warn', { role: 'alert' },
    h('span.grow', 'Sign in with the same Google account and return here. Any saved timer stop will sync automatically.'),
    h('a.btn', { href: basePath() ? appPath('/') : '/?gcp-iap-mode=DO_SESSION_REFRESH', target: '_blank', rel: 'noopener' }, 'Sign in again'));
  document.getElementById('banners').prepend(banner);
  return banner;
}

async function boot() {
  if (!ensureCurrentShell()) return;
  preloadRoute();
  applyTheme();
  installSessionRecovery({
    currentUserId: () => state.user?.id,
    showSignIn: showSessionRefresh,
    resumeBoot: () => location.reload(),
  });
  setupSidebar();
  document.addEventListener('saved-reports-changed', refreshPinnedReports);
  window.addEventListener('online', () => { state.online = true; renderSync(); });
  window.addEventListener('offline', () => { state.online = false; renderSync(); });
  // Close this session in other Time Tracker tabs on explicit sign-out.
  window.addEventListener('storage', (event) => {
    if (event.key === signOutEvent && event.newValue && state.user) {
      location.replace(signOutPath());
    }
  });
  on('sync', renderSync);
  let status;
  try {
    status = await loadSession();
  } catch (e) {
    document.getElementById('view').replaceChildren(h('div.card.error-card', `Could not reach the server: ${e.message}`,
      h('p', h('button.btn', { onclick: () => location.reload() }, 'Retry'))));
    return;
  }
  if (status === 'forbidden') return forbiddenPage();
  document.getElementById('workspace-shell').classList.add('app-ready');
  document.getElementById('sidebar').hidden = false;
  document.getElementById('topbar').hidden = false;
  const name = document.getElementById('workspace-name');
  name.textContent = workspace()?.name || 'Time Tracker';
  const u = document.getElementById('user-btn');
  u.textContent = state.user.fullname || state.user.email;
  u.addEventListener('click', () => menu(u, [
    { label: state.user.email, onclick: () => {} },
    { separator: true },
    { label: 'Theme: automatic', onclick: () => setTheme('auto') },
    { label: 'Theme: light', onclick: () => setTheme('light') },
    { label: 'Theme: dark', onclick: () => setTheme('dark') },
    { separator: true },
    ...(!state.session.guest ? [{ label: 'Settings', onclick: () => navigate('settings') }] : []),
    { label: 'Sign out', onclick: signOut },
  ]));
  const wsb = document.getElementById('ws-switch');
  if (state.session.workspaces.length > 1) {
    name.hidden = true;
    wsb.hidden = false; wsb.replaceChildren(document.createTextNode(workspace().name), icon('chevD'));
    wsb.addEventListener('click', () => menu(wsb, state.session.workspaces.map((w) => ({
      label: w.name, onclick: async () => { setWorkspace(w.id); await loadMeta(); location.reload(); },
    }))));
  }
  renderSync();
  if (state.session.guest && pathInfo().section !== 'track') history.replaceState({}, '', appPath('/app/track'));
  const opening = startRouter();
  import('./services.js').then(({ startServices }) => startServices(opening)).catch(console.error);
  await opening;
  if (!state.session.guest) refreshPinnedReports();
  if ('serviceWorker' in navigator) {
    const version = new URL('../', import.meta.url).pathname.split('/').filter(Boolean).at(-1);
    const worker = new URL(appPath('/sw.js'), location.origin);
    if (/^[a-f0-9]{16}$/.test(version)) worker.searchParams.set('assets', version);
    navigator.serviceWorker.register(worker).catch((e) => console.warn('sw', e));
  }
}
boot();
