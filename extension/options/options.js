import { DEFAULT_SETTINGS, normalizeServerUrl, integrationEnabled } from '../lib/core.js';
import { INTEGRATIONS } from '../lib/integrations.js';
import { getSettings, saveSettings, api } from '../lib/api.js';

const $ = (id) => document.getElementById(id);
const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];
const BOOLS = ['idleEnabled', 'remindersEnabled', 'stopAtDayEnd'];
const VALUES = ['serverUrl', 'token', 'remindersFrom', 'remindersTo', 'dayEndTime'];
const NUMS = ['idleMinutes', 'remindersInterval'];

for (const [n, label] of DAYS) {
  const l = document.createElement('label');
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.value = String(n); cb.name = 'weekday';
  l.append(cb, document.createTextNode(label));
  $('weekdays').append(l);
}

for (const i of INTEGRATIONS) {
  const l = document.createElement('label');
  l.className = 'inline';
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.id = `int-${i.id}`; cb.dataset.integration = i.id;
  l.append(cb, document.createTextNode(` ${i.label}`));
  $('integrations').append(l);
  cb.addEventListener('change', () => onIntegrationToggle(i, cb));
}

async function onIntegrationToggle(i, cb) {
  const status = $('integrations-status');
  status.textContent = '';
  if (!i.defaultEnabled) {
    if (cb.checked) {
      let ok = false;
      try { ok = await chrome.permissions.request({ origins: i.origins }); } catch { ok = false; }
      if (!ok) { cb.checked = false; status.textContent = `Access to ${i.label} was not granted, so the button stays off.`; return; }
    } else {
      try { await chrome.permissions.remove({ origins: i.origins }); } catch { /* ignore */ }
    }
  }
  const cur = await getSettings();
  await saveSettings({ integrations: { ...cur.integrations, [i.id]: cb.checked } });
  await chrome.runtime.sendMessage({ type: 'syncIntegrations' }).catch(() => {});
  status.textContent = cb.checked ? `${i.label} button enabled. Reload open ${i.label} tabs.` : `${i.label} button disabled.`;
}

function fill(s) {
  for (const i of INTEGRATIONS) $(`int-${i.id}`).checked = integrationEnabled(s, i.id);
  for (const k of BOOLS) $(k).checked = !!s[k];
  for (const k of VALUES) $(k).value = s[k] ?? '';
  for (const k of NUMS) $(k).value = s[k];
  for (const cb of document.querySelectorAll('input[name=weekday]')) cb.checked = (s.remindersWeekdays || []).includes(+cb.value);
}

function read() {
  const out = {};
  for (const k of BOOLS) out[k] = $(k).checked;
  for (const k of VALUES) out[k] = $(k).value.trim();
  for (const k of NUMS) out[k] = Math.max(1, Number($(k).value) || DEFAULT_SETTINGS[k]);
  out.serverUrl = normalizeServerUrl(out.serverUrl);
  out.remindersWeekdays = [...document.querySelectorAll('input[name=weekday]:checked')].map((c) => +c.value);
  out.integrations = Object.fromEntries(INTEGRATIONS.map((i) => [i.id, $(`int-${i.id}`).checked]));
  out.defaultProjectId = $('defaultProjectId').value ? Number($('defaultProjectId').value) : null;
  return out;
}

async function ensureHostPermission(url) {
  try {
    const origin = new URL(url).origin + '/*';
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return await chrome.permissions.request({ origins: [origin] });
  } catch { return false; }
}

async function loadProjects(selected) {
  const sel = $('defaultProjectId');
  sel.length = 1;
  try {
    const projects = await api('/api/v9/me/projects', { settings: { ...(await getSettings()), ...read() } });
    for (const p of projects.filter((x) => x.active !== false)) {
      const o = document.createElement('option');
      o.value = p.id; o.textContent = p.name;
      sel.append(o);
    }
    sel.value = selected ? String(selected) : '';
  } catch { /* not connected yet */ }
}

$('test').addEventListener('click', async () => {
  const out = $('test-result');
  out.textContent = 'Testing...';
  const v = read();
  // Ask for access to a custom server, but still try: the API allows chrome-extension:// origins via CORS.
  await ensureHostPermission(v.serverUrl);
  try {
    const me = await api('/api/v9/me', { settings: { ...(await getSettings()), ...v } });
    out.textContent = `Connected as ${me.fullname || me.email}.`;
    await loadProjects(v.defaultProjectId);
  } catch (e) {
    out.textContent = `Failed: ${e.status === 403 ? 'token rejected' : e.message}`;
  }
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = read();
  const granted = await ensureHostPermission(v.serverUrl);
  await saveSettings(v);
  await chrome.storage.local.remove(['wid', 'webUrl']);
  $('saved').textContent = granted ? 'Saved.' : 'Saved, but the browser did not grant access to that server.';
  setTimeout(() => { $('saved').textContent = ''; }, 3000);
});

const s = await getSettings();
fill(s);
if (s.token) await loadProjects(s.defaultProjectId);
