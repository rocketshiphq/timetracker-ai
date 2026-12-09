import { appPath } from './base.js';
// Thin fetch wrapper. Errors from the server are JSON strings with an HTTP status.

export class ApiError extends Error {
  constructor(message, status = 0, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

function errorMessage(data, status, statusText) {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    if (typeof data.detail === 'string') return data.detail;
    if (Array.isArray(data.detail)) return data.detail.map((d) => d.msg).join('; ');
    if (data.message) return data.message;
  }
  return `${status} ${statusText || 'Request failed'}`;
}

/**
 * api('GET', '/api/v9/me') -> parsed JSON (or null). body objects are sent as JSON; strings as text/plain.
 * opts: {raw: true -> return Response, text: true -> return text, headers, query: {a:1}, signal}
 */
export async function api(method, path, body, opts = {}) {
  let url = appPath(path);
  if (opts.query) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
    const s = q.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }
  const headers = { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', ...(opts.headers || {}) };
  let payload;
  if (body !== undefined && body !== null) {
    if (typeof body === 'string' || body instanceof Blob) payload = body;
    else { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    throw new ApiError('You appear to be offline', 0, true);
  }
  if (opts.raw && res.ok) return res;
  const ctype = res.headers.get('content-type') || '';
  if (!res.ok) {
    let data = null;
    try { data = ctype.includes('json') ? await res.json() : await res.text(); } catch { /* ignore */ }
    const err = new ApiError(errorMessage(data, res.status, res.statusText), res.status);
    err.data = data;
    if ((res.status === 401 || res.status === 403) &&
        (res.status === 401 && (res.headers.has('X-Goog-IAP-Generated-Response') ||
          res.headers.get('X-TimeTracker-Session-Expired') === '1') ||
         typeof data === 'string' && data.trim().startsWith('Invalid IAP credentials:'))) {
      err.sessionExpired = true;
      err.message = 'Sign in to Time Tracker again, then retry in this tab.';
      globalThis.document?.dispatchEvent(new Event('tt-session-expired'));
    }
    throw err;
  }
  if (res.status === 204) return null;
  if (opts.text) return res.text();
  if (ctype.includes('json')) {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  return res.text();
}

export const get = (p, query, opts) => api('GET', p, undefined, { ...opts, query });
export const post = (p, body, opts) => api('POST', p, body ?? {}, opts);
export const put = (p, body) => api('PUT', p, body ?? {});
export const patch = (p, body) => api('PATCH', p, body);
export const del = (p) => api('DELETE', p);

/** Download the response of a POST/GET as a file (used for CSV/XLSX/PDF exports). */
export async function download(method, path, body, filename, query) {
  const res = await api(method, path, body, { raw: true, query });
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') || '';
  const m = /filename="?([^";]+)"?/.exec(cd);
  const name = filename || (m && m[1]) || 'download';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
