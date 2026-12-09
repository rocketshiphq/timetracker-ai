// Webhooks: subscriptions, secret shown once, enable/disable, ping.
import { h, toast, toastError, confirmDialog, icon, menu, iconButton, openDialog } from '../ui.js';
import { get, post, put, del } from '../api.js';
import { state } from '../state.js';
import { sectionHead, field, textInput, checkbox, formDialog, FormError, table, tableWrap, badge, panel, showErrors, infoNote, emptyState, copyButton } from './common.js';
const API = (st) => `/webhooks/api/v1/subscriptions/${st.wid}`;
import { validateWebhook, filtersToSelection, describeFilters, pingLabel, randomHex } from './logic.js';

const pings = new Map(); // id -> {text, cls, at}

export async function mount(el) {
  let eventFilters = {};
  try { eventFilters = await get('/webhooks/api/v1/event_filters'); } catch { /* fall back below */ }
  const holder = panel(() => get(API(state)), (subs, reload) => render(subs, eventFilters, reload));
  el.append(sectionHead('Webhooks', 'Send an HTTPS request to another system whenever something changes here.',
    h('button.btn.btn-primary', { type: 'button', onclick: () => editDialog(null, eventFilters, () => holder.reload(true)) }, icon('plus', 14), 'New webhook')),
  infoNote('Each request is signed: check the ', h('code', 'X-Webhook-Signature-256'), ' header, which is ', h('code', 'sha256='), ' plus the HMAC-SHA256 of the raw body using the webhook secret. The secret is shown ', h('strong', 'once'), ' when you create the webhook, so copy it then.'),
  holder);
  return () => holder.dispose();
}

function render(subs, eventFilters, reload) {
  if (!subs.length) return h('div.card', emptyState('No webhooks', 'Create one to push events (new time entries, project changes, ...) to your own systems.'));
  const rows = subs.map((s) => {
    const p = pings.get(s.id);
    return h('tr', { class: s.enabled ? '' : 'row-inactive' },
      h('td', h('div.mono.small.url', s.url_callback), s.description && h('div.small.muted', s.description)),
      h('td', describeFilters(s.event_filters).slice(0, 6).map((f) => h('span.chip', f)), describeFilters(s.event_filters).length > 6 && h('span.muted.small', ` +${describeFilters(s.event_filters).length - 6} more`)),
      h('td', h('label.switch', h('input', { type: 'checkbox', checked: !!s.enabled, 'aria-label': `Enabled for ${s.url_callback}`, onchange: async (e) => {
        try { await put(`${API(state)}/${s.id}`, { enabled: e.target.checked }); toast(e.target.checked ? 'Webhook enabled' : 'Webhook paused'); reload(true); } catch (er) { e.target.checked = !e.target.checked; toastError(er); }
      } }), h('span', s.enabled ? 'On' : 'Paused'))),
      h('td', p ? [badge(p.text, p.cls), h('div.small.muted', p.at)] : h('span.muted', 'Not tested')),
      h('td.actions', h('button.btn.btn-sm', { type: 'button', onclick: (e) => ping(s, e.currentTarget, reload) }, 'Send test'),
        iconButton('more', `More actions for ${s.url_callback}`, (e) => menu(e.currentTarget, [
          { label: 'Edit', icon: 'edit', onclick: () => editDialog(s, eventFilters, () => reload(true)) },
          { label: 'Generate a new secret', onclick: () => rotate(s, reload) },
          { separator: true },
          { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
            if (!(await confirmDialog(`Delete the webhook for ${s.url_callback}? It stops receiving events immediately.`, { title: 'Delete webhook', confirmLabel: 'Delete webhook', danger: true }))) return;
            try { await del(`${API(state)}/${s.id}`); pings.delete(s.id); toast('Webhook deleted'); reload(true); } catch (er) { toastError(er); }
          } },
        ]))));
  });
  return h('div.card.flush', tableWrap(table(['Endpoint', 'Events', 'Status', 'Last test', h('th', { scope: 'col' }, h('span.sr-only', 'Actions'))], rows, { caption: 'Webhook subscriptions' })));
}

async function ping(s, btn, reload) {
  btn.disabled = true; const old = btn.textContent; btn.textContent = 'Sending...';
  try {
    const r = await post(`/webhooks/api/v1/ping/${state.wid}/${s.id}`);
    const l = pingLabel(r && r.status);
    pings.set(s.id, { ...l, at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) });
    toast(l.text, { kind: l.cls === 'badge-ok' ? undefined : 'error' });
  } catch (e) { pings.set(s.id, { ...pingLabel(null, e.message), at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }); toastError(e); }
  reload(true);
}

async function rotate(s, reload) {
  if (!(await confirmDialog('Generate a new secret? The receiver must be updated with it, or signature checks will fail.', { title: 'New secret', confirmLabel: 'Generate secret' }))) return;
  const secret = randomHex(16);
  try { await put(`${API(state)}/${s.id}`, { secret }); await showSecret(secret, s.url_callback); reload(true); } catch (e) { toastError(e); }
}

function showSecret(secret, url) {
  return openDialog({
    title: 'Copy your webhook secret now',
    body: h('div.stack',
      h('p', `This secret signs the requests sent to ${url}. `, h('strong', 'It is shown only once'), ' and cannot be retrieved later.'),
      h('div.secret-box', h('code.mono', { 'data-testid': 'webhook-secret' }, secret)), copyButton(secret, 'Copy secret')),
    actions: [{ label: 'I have saved it', value: true, primary: true }],
  });
}

function editDialog(s, eventFilters, done) {
  const editing = !!s;
  const url = textInput(s ? s.url_callback : '', { type: 'url', placeholder: 'https://example.com/hooks/time-tracker', 'aria-label': 'URL' });
  const desc = textInput(s ? s.description : '', { 'aria-label': 'Description', maxlength: 255 });
  const enabled = checkbox('Enabled', s ? s.enabled : true);
  const sel = filtersToSelection(s ? s.event_filters : null);
  const selected = new Set(sel.selected);
  const all = checkbox('All events', sel.all);
  const entities = Object.keys(eventFilters).length ? eventFilters : { time_entry: ['created', 'updated', 'deleted'], project: ['created', 'updated', 'deleted'] };
  const matrix = h('div.event-matrix', { role: 'group', 'aria-label': 'Events' }, Object.entries(entities).map(([ent, actions]) =>
    h('div.ev-row', h('span.ev-ent', ent.replace(/_/g, ' ')), actions.map((a) => h('label.check', h('input', { type: 'checkbox', checked: selected.has(`${ent}:${a}`), 'data-key': `${ent}:${a}`, onchange: (e) => (e.target.checked ? selected.add(`${ent}:${a}`) : selected.delete(`${ent}:${a}`)) }), h('span', a))))));
  const sync = () => { matrix.classList.toggle('disabled', all.input.checked); matrix.querySelectorAll('input').forEach((i) => { i.disabled = all.input.checked; }); };
  all.input.addEventListener('change', sync); sync();
  const fUrl = field('Payload URL', url, 'Must start with https://'), fDesc = field('Description', desc);
  const fEv = field('Events', h('div.stack-sm', all, matrix));
  return formDialog({
    title: editing ? 'Edit webhook' : 'New webhook', submitLabel: editing ? 'Save webhook' : 'Create webhook', wide: true,
    body: h('div.stack', fUrl, fDesc, fEv, enabled),
    onSubmit: async () => {
      const r = validateWebhook({ url_callback: url.value, description: desc.value, enabled: enabled.input.checked, allEvents: all.input.checked, selected });
      if (!showErrors({ url_callback: fUrl, description: fDesc, event_filters: fEv }, r.errors)) throw new FormError(Object.values(r.errors)[0]);
      if (editing) { await put(`${API(state)}/${s.id}`, r.body); toast('Webhook saved'); done(); return true; }
      const created = await post(API(state), r.body);
      done();
      // close this dialog first, then show the secret
      setTimeout(() => showSecret(created.secret, created.url_callback), 0);
      toast('Webhook created');
      return true;
    },
  });
}
