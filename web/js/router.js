import { appPath, stripBasePath } from './base.js';
// Tiny History API router. Client routes live under /app/*.
const routes = [];
let current = null;
let cleanup = null;

export function route(prefix, loader) { routes.push({ prefix, loader }); }

export function pathInfo(pathname = location.pathname) {
  let p = stripBasePath(pathname).replace(/^\/app\/?/, '').replace(/^\/+|\/+$/g, '');
  const parts = p ? p.split('/') : [];
  return { section: parts[0] || 'track', sub: parts[1] || '', rest: parts.slice(2), query: new URLSearchParams(location.search) };
}

function currentRoute(info) {
  return routes.find((r) => r.prefix === info.section) || routes[0];
}

export function preloadRoute() {
  currentRoute(pathInfo()).loader().catch(() => {});
}

export function navigate(path, { replace = false } = {}) {
  const url = appPath(path.startsWith('/') ? path : `/app/${path}`);
  if (url === location.pathname + location.search) return;
  history[replace ? 'replaceState' : 'pushState']({}, '', url);
  render();
}

export async function reloadRetiredRelease(stillCurrent, asset = new URL(import.meta.url)) {
  const release = asset.pathname.match(/\/static\/([a-f0-9]{16})\/js\/router\.js$/)?.[1];
  if (!release || !navigator.onLine) return false;
  try {
    const key = `tt.reloaded-release.${release}`;
    if (sessionStorage.getItem(key)) return false;
    // Probe the shell's own release, not the destination view. A real view
    // failure on the current release should still show the normal error.
    const result = await fetch(asset, { method: 'HEAD', cache: 'no-store' });
    if (result.status !== 404 || result.redirected || !stillCurrent() || sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, '1');
    location.reload();
    return true;
  } catch {
    return false;
  }
}

export async function render(container = document.getElementById('view')) {
  const info = pathInfo();
  const r = currentRoute(info);
  if (typeof cleanup === 'function') { try { cleanup(); } catch (e) { console.error(e); } }
  cleanup = null;
  const token = Symbol('render');
  current = token;
  container.replaceChildren();
  container.setAttribute('aria-busy', 'true');
  document.dispatchEvent(new CustomEvent('route', { detail: info }));
  let loadingModule = true;
  try {
    const mod = await r.loader();
    loadingModule = false;
    if (current !== token) return;
    const c = await mod.mount(container, info);
    if (current !== token) { if (typeof c === 'function') c(); return; }
    cleanup = c;
  } catch (e) {
    console.error(e);
    if (current === token && loadingModule && await reloadRetiredRelease(() => current === token)) return;
    if (current === token) {
      const d = document.createElement('div');
      d.className = 'card error-card';
      d.textContent = `Something went wrong: ${e.message || e}`;
      container.replaceChildren(d);
    }
  } finally {
    if (current === token) container.removeAttribute('aria-busy');
  }
}

export function startRouter() {
  window.addEventListener('popstate', () => render());
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest && ev.target.closest(`a[href^="${appPath('/app/')}"]`);
    if (!a || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || a.target === '_blank') return;
    ev.preventDefault();
    navigate(a.getAttribute('href'));
  });
  return render();
}
