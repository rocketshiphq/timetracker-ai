// Incoming shared-entry invitations: banner list with Accept / Decline.
import { h, toast, toastError } from './ui.js';
import { get, post } from './api.js';
import { fmtClockMs, fmtDateKey } from './fmt.js';
import { dayKey } from './time.js';
import { state } from './state.js';
import { syncSince } from './data.js';

export function host(id) {
  const root = document.getElementById('banners');
  let el = document.getElementById(id);
  if (!el) { el = h('div', { id }); root.append(el); }
  return el;
}

export async function refresh() {
  let list = [];
  try { list = await get('/tt/v1/me/entry_invitations'); } catch (e) { if (!e.network) console.warn(e); return; }
  render(list);
}

function render(list) {
  const el = host('bn-invites');
  el.replaceChildren(...list.map((inv) => {
    const te = inv.time_entry;
    const when = te ? `${fmtDateKey(dayKey(Date.parse(te.start), state.tz))} ${fmtClockMs(Date.parse(te.start))}${te.stop ? ' - ' + fmtClockMs(Date.parse(te.stop)) : ''}` : '';
    const act = async (what) => {
      try { await post(`/tt/v1/me/entry_invitations/${inv.id}/${what}`); toast(what === 'accept' ? 'Entry added to your time' : 'Invitation declined'); await refresh(); if (what === 'accept') await syncSince(); } catch (e) { toastError(e); }
    };
    return h('div.banner.banner-info', { role: 'status' },
      h('div.grow', h('strong', `${inv.sender_name || 'A teammate'} shared a time entry with you`), h('span', `${te && te.description ? '"' + te.description + '" ' : ''}${when}`)),
      h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => act('accept') }, 'Accept'),
      h('button.btn.btn-sm', { type: 'button', onclick: () => act('decline') }, 'Decline'));
  }));
}

export function start() {
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 60000);
}
