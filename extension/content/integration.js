// Page integration content script: injects a "Start timer" button into ClickUp tasks and, when enabled in Settings,
// Notion pages, Google Docs/Sheets/Slides, Gmail threads and GitHub issues/PRs.
// Classic content script; shared logic is loaded as ES modules from the extension.
(async () => {
  if (window.__ttIntegrationLoaded) return;
  window.__ttIntegrationLoaded = true;

  const core = await import(chrome.runtime.getURL('lib/core.js'));
  const ints = await import(chrome.runtime.getURL('lib/integrations.js'));

  let settings = { ...core.DEFAULT_SETTINGS };
  let timers = [];
  let displayed = null;
  let btn = null;
  let errorUntil = 0;
  let tickTimer = null;
  let scheduled = false;

  const send = (msg) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage(msg, (r) => resolve(r || {})); } catch (e) { resolve({ error: String(e) }); }
  });

  async function loadState() {
    const r = await chrome.storage.local.get(['settings', 'current', 'runningTimers']);
    settings = { ...core.DEFAULT_SETTINGS, ...(r.settings || {}) };
    timers = r.runningTimers ?? (r.current ? [r.current] : []);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) settings = { ...core.DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    if (changes.runningTimers) timers = changes.runningTimers.newValue || [];
    else if (changes.current) timers = changes.current.newValue ? [changes.current.newValue] : [];
    schedule();
  });

  // window.__ttTestUrl is only a test hook (the e2e script runs this file on an extension page); page scripts can't set it
  // because content scripts run in an isolated world.
  const pageUrl = () => window.__ttTestUrl || location.href;

  function info() {
    const integ = ints.findIntegration(pageUrl());
    if (!integ || !core.integrationEnabled(settings, integ.id) || !settings.token) return null;
    const extracted = integ.extract(document, pageUrl());
    return extracted ? { integ, ...extracted } : null;
  }

  function remove() {
    if (btn) { btn.remove(); btn = null; }
    displayed = null;
    stopTicking();
  }

  function render() {
    scheduled = false;
    const it = info();
    if (!it) { remove(); return; }
    const floating = it.integ.placement === 'floating' || !it.anchor;
    const placedOk = btn && btn.isConnected && (floating ? btn.dataset.floating === '1' : btn.previousElementSibling === it.anchor);
    if (!placedOk) {
      remove();
      btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-tt-button', '1');
      const base = 'display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid #d4442e;border-radius:6px;' +
        'font:600 12px/1.4 system-ui,sans-serif;cursor:pointer;';
      if (floating) {
        btn.dataset.floating = '1';
        btn.style.cssText = base + 'position:fixed;bottom:20px;right:20px;z-index:2147483000;box-shadow:0 2px 8px rgba(0,0,0,.25);padding:8px 14px;';
        document.body.appendChild(btn);
      } else {
        btn.style.cssText = base + 'margin:6px 0;';
        it.anchor.insertAdjacentElement('afterend', btn);
      }
      btn.addEventListener('click', onClick);
    }
    btn.dataset.key = it.key;
    paint(it);
    if (displayed) startTicking(); else stopTicking();
  }

  const matching = (it) => timers.filter((entry) => core.isRunning(entry) && ints.entryMatchesInfo(entry, it));

  function paint(it = info()) {
    if (!btn || !it) return;
    const matches = matching(it);
    displayed = matches.length === 1 ? matches[0] : null;
    const running = matches.length > 0;
    let text = matches.length > 1 ? `${matches.length} timers running` : displayed
      ? `■ Stop  ${core.formatDuration(core.entrySeconds(displayed))}`
      : '▶ Start timer';
    let tip = matches.length > 1 ? 'Open the extension to choose a timer to stop' : '';
    if (Date.now() < errorUntil && btn.dataset.error) { text = '! Open the popup to finish'; tip = btn.dataset.error; }
    if (btn.textContent !== text) btn.textContent = text;
    btn.title = tip;
    btn.style.background = running ? '#d4442e' : '#fff';
    btn.style.color = running ? '#fff' : '#d4442e';
    btn.dataset.state = running ? 'running' : 'idle';
  }

  function startTicking() { if (!tickTimer) tickTimer = setInterval(() => paint(), 1000); }
  function stopTicking() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

  async function onClick(ev) {
    ev.preventDefault(); ev.stopPropagation();
    const it = info();
    if (!it) return;
    if (it.key !== btn.dataset.key || matching(it).length > 1) return;
    const entry = displayed;
    btn.disabled = true;
    try {
      let r;
      if (entry) {
        r = await send({ type: 'stop', entryId: entry.id });
      } else {
        const pr = await send({ type: 'projects' });
        const projectId = core.pickProjectForTask(it.context, pr.projects || [], settings.defaultProjectId);
        r = await send({ type: 'start', entry: { description: it.description, project_id: projectId } });
      }
      if (Array.isArray(r.runningTimers)) timers = r.runningTimers;
      if (r.error) { btn.dataset.error = r.error; errorUntil = Date.now() + 8000; } else { delete btn.dataset.error; errorUntil = 0; }
    } finally {
      btn.disabled = false;
      paint(it);
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(render, 250);
  }

  await loadState();
  // Pick up cross-device changes made while this tab was open.
  send({ type: 'refresh' }).then((r) => { if (Array.isArray(r.runningTimers)) { timers = r.runningTimers; schedule(); } });
  new MutationObserver((muts) => {
    if (muts.every((m) => btn && btn.contains(m.target))) return;
    schedule();
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  window.addEventListener('hashchange', schedule);
  setInterval(schedule, 3000); // SPA navigation safety net
  schedule();
})();
