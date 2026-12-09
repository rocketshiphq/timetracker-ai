// Service worker: caches the app shell so the app opens offline. API calls are never cached.
const scope = new URL(self.registration.scope).pathname;
const prefix = scope.slice(0, -1);
const cachePrefix = prefix ? 'tt-shell-' + prefix + '-' : 'tt-shell-';
const version = new URL(self.location.href).searchParams.get('assets');
const release = /^[a-f0-9]{16}$/.test(version || '') ? version : '';
const CACHE = cachePrefix + 'v11-' + (release || 'legacy');
const assets = release ? '/static/' + release : '/static';
const SHELL = [
  '/', '/manifest.webmanifest',
  ...['app', 'tracker', 'reports', 'admin'].map((name) => assets + '/css/' + name + '.css'),
  '/static/icons/icon.svg', '/static/icons/icon-192.png', '/static/icons/icon-512.png',
].map((path) => prefix + path);

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => (prefix ? k.startsWith(cachePrefix) : /^tt-shell-v/.test(k)) && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(scope) || url.searchParams.has('gcp-iap-mode')) return;
  const p = url.pathname.slice(prefix.length);
  // never cache API traffic
  if (p.startsWith('/api/') || p.startsWith('/tt/') || p.startsWith('/reports/') || p.startsWith('/webhooks/') || p === '/healthz') return;
  // navigations (/, /app/*): network first, fall back to the cached shell
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => {
      if (r.ok && !r.redirected && !r.headers.has('X-Goog-IAP-Generated-Response')) {
        const copy = r.clone(); caches.open(CACHE).then((c) => c.put(scope, copy));
      }
      return r;
    })
      .catch(() => caches.match(scope).then((r) => r || new Response('Offline', { status: 503 }))));
    return;
  }
  // static assets: network first (keeps the ES module graph consistent), cached copy when offline
  if (p.startsWith('/static/') || p === '/manifest.webmanifest') {
    if (release && (p.startsWith(assets + '/js/') || p.startsWith(assets + '/css/'))) {
      e.respondWith(caches.open(CACHE).catch(() => null).then(async (cache) => {
        const cached = await cache?.match(req).catch(() => null);
        if (cached) return cached;
        const response = await fetch(req);
        if (cache && response.ok && !response.redirected) e.waitUntil(cache.put(req, response.clone()).catch(() => {}));
        return response;
      }));
      return;
    }
    e.respondWith(fetch(req, { cache: 'no-cache' }).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return r; })
      .catch(() => caches.match(req).then((r) => r || new Response('Offline', { status: 503 }))));
  }
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => {
    if (cs.length) return cs[0].focus();
    return self.clients.openWindow(prefix + '/app/track');
  }));
});
