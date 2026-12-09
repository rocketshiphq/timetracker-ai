// A sign-in portal that mounts the app under a path strips this prefix before forwarding requests.
export function basePath() {
  return globalThis.document?.querySelector?.('meta[name="tt-base-path"]')?.content || '';
}

export function appPath(path) {
  const base = basePath();
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return path;
  if (base && (path === base || path.startsWith(base + '/'))) return path;
  return base + path;
}

export function stripBasePath(path) {
  const base = basePath();
  return base && (path === base || path.startsWith(base + '/')) ? path.slice(base.length) : path;
}
