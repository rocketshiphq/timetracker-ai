'use strict';
// timetracker://connect?token=…&base=… parsing (pure).
const { normalizeBase } = require('./api');

function parseConnectUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'timetracker:') return null;
  const action = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
  if (action === 'work-sign-in') {
    const fields = ['code', 'challenge'];
    if (u.username || u.password || u.port || u.hash || (u.pathname && u.pathname !== '/')
        || [...u.searchParams].length !== fields.length
        || fields.some((field) => !/^[A-Za-z0-9_-]{43}$/.test(u.searchParams.get(field) || ''))) return null;
    return { action, code: u.searchParams.get('code'), challenge: u.searchParams.get('challenge') };
  }
  if (action !== 'connect') return { action };
  const token = (u.searchParams.get('token') || '').trim();
  const baseRaw = (u.searchParams.get('base') || '').trim();
  if (!token || !baseRaw) return null;
  try { return { action, token, base: normalizeBase(baseRaw) }; } catch { return null; }
}

/** The link in process.argv on Windows (second instance / first launch). */
function connectUrlFromArgv(argv) {
  return (argv || []).find((a) => typeof a === 'string' && a.toLowerCase().startsWith('timetracker:')) || null;
}

function workSignInGeneration() {
  let generation = 0;
  return {
    advance: () => { generation++; },
    freshnessCheck: () => {
      const expected = generation;
      return () => generation === expected;
    },
  };
}

module.exports = { parseConnectUrl, connectUrlFromArgv, workSignInGeneration };
