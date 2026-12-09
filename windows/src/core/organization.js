'use strict';
// Organization configuration: the values that differ per deployment (server URLs, app id, update feed).
// Packaged builds read the organization.json that scripts/prepare-organization.js generated next to package.json;
// development (`npm start`) falls back to the repo-root organization.json, or TT_ORGANIZATION_FILE.
// With no file at all, neutral defaults apply: no default server, no work sign-in, no update feed.
const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({
  organizationName: '',
  apiBaseURL: '',
  webBaseURL: '',
  appId: 'com.example.timetracker',
  updateURL: '',
});

function str(v) { return typeof v === 'string' ? v.trim() : ''; }
function url(v) { return str(v).replace(/\/+$/, ''); }

function normalize(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const w = o.windows && typeof o.windows === 'object' ? o.windows : {};
  return {
    organizationName: str(o.organizationName),
    apiBaseURL: url(o.apiBaseURL),
    webBaseURL: url(o.webBaseURL),
    appId: str(w.appId) || DEFAULTS.appId,
    updateURL: str(w.updateURL),
  };
}

function candidates(appRoot, env) {
  const list = [];
  if (env.TT_ORGANIZATION_FILE) list.push(env.TT_ORGANIZATION_FILE);
  list.push(path.join(appRoot, 'organization.json'));
  list.push(path.join(appRoot, '..', 'organization.json'));
  return list;
}

function loadOrganization({ appRoot, env = process.env, readFile = fs.readFileSync } = {}) {
  for (const file of candidates(appRoot, env)) {
    try { return normalize(JSON.parse(readFile(file, 'utf8'))); } catch { /* try the next location */ }
  }
  return normalize(null);
}

module.exports = { loadOrganization, normalize, DEFAULTS };
