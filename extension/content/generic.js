// Generic fallback: a floating "start timer" button on a site the user enabled from the popup
// ("Show button on this site"). Self-contained on purpose; title cleaning and project guessing happen in the
// background worker (messages 'pagePreview' and 'startPage').
(() => {
  if (window.__ttGenericLoaded) return;
  window.__ttGenericLoaded = true;

  let btn = null;
  let timers = [];
  let displayed = null;
  let error = '';
  let preview = { key: '', description: '' };
  let timer = null;

  const send = (msg) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage(msg, (r) => resolve(r || {})); } catch (e) { resolve({ error: String(e) }); }
  });
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s));
    const p = (n) => String(n).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
  };
  const matching = () => timers.filter((entry) => preview.description && entry.description === preview.description);

  function paint() {
    if (!btn) return;
    const matches = matching();
    displayed = matches.length === 1 ? matches[0] : null;
    const on = matches.length > 0;
    const text = matches.length > 1 ? `${matches.length} timers` : displayed ? `■ ${fmt((Date.now() - Date.parse(displayed.start)) / 1000)}` : '▶';
    if (btn.textContent !== text) btn.textContent = text;
    btn.title = error || (matches.length > 1 ? 'Open the extension to choose a timer to stop' : on ? 'Stop the timer' : 'Start a timer for this page');
    btn.setAttribute('aria-label', btn.title);
    btn.style.background = on ? '#d4442e' : '#fff';
    btn.style.color = on ? '#fff' : '#d4442e';
    btn.dataset.state = on ? 'running' : 'idle';
  }

  async function refreshPreview() {
    const key = `${document.title}|${location.href}`;
    if (key === preview.key) return;
    const r = await send({ type: 'pagePreview', title: document.title, url: location.href });
    preview = { key, description: r.description || '' };
    paint();
  }

  function ensureButton() {
    if (btn && btn.isConnected) return;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-tt-generic', '1');
    btn.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483000;min-width:36px;height:36px;padding:0 12px;' +
      'border:1px solid #d4442e;border-radius:18px;font:600 13px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    btn.addEventListener('click', async (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (matching().length > 1) return;
      const entry = displayed;
      btn.disabled = true;
      try {
        const r = entry ? await send({ type: 'stop', entryId: entry.id }) : await send({ type: 'startPage', title: document.title, url: location.href });
        error = r.error || '';
        if (Array.isArray(r.runningTimers)) timers = r.runningTimers;
      } finally { btn.disabled = false; paint(); }
    });
    document.body.appendChild(btn);
  }

  async function init() {
    const { current, runningTimers } = await chrome.storage.local.get(['current', 'runningTimers']);
    timers = runningTimers ?? (current ? [current] : []);
    chrome.storage.onChanged.addListener((c, area) => {
      if (area !== 'local') return;
      if (c.runningTimers) timers = c.runningTimers.newValue || [];
      else if (c.current) timers = c.current.newValue ? [c.current.newValue] : [];
      else return;
      paint();
    });
    ensureButton();
    await refreshPreview();
    paint();
    timer = setInterval(() => { ensureButton(); refreshPreview(); paint(); }, 1000);
  }
  if (document.body) init(); else document.addEventListener('DOMContentLoaded', init);
})();
