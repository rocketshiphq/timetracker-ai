// Calendar week / day view with drag to create, move and resize.
import { h, icon, dot, toastError, toast, popover, setChildren } from './ui.js';
import { state, on, projectById, localStorageGet, localStorageSet } from './state.js';
import { entriesInRange, updateEntry, createEntry, iso, loadRange } from './data.js';
import { endMs, isRunning, startMs } from './entries.js';
import { layoutColumns, dragResult } from './layout.js';
import { addDays, clipInterval, startOfDayMs, atMinutes, dowOfKey, dayLabel, weekdayShort, parseDayKey, formatClockHM, dayKey, minutesIntoDay } from './time.js';
import { fmtDur, todayKey, fmtClockMs } from './fmt.js';
import { openEntryEditor, splitDialogFor } from './editors.js';
import { get, post } from './api.js';
import { calendarAvailable } from './gcal.js';
import { chooseRecordingProject } from './components.js';

const hourSizes = [32, 48, 96, 192];

export function createCalendarView(container, opts) {
  // opts: getDays() -> [dayKey], showEvents() -> bool, onDayClick(key)
  const root = h('div.cal');
  container.append(root);
  let events = [];
  let eventsKey = '';
  let requestId = 0;
  let loading = false;
  let refreshAfter = 0;
  let drag = null;
  let redrawPending = false;
  let destroyed = false;
  let scrolled = false;
  const tz = () => state.tz;

  const saved = Number(localStorageGet('tt.calendarHourPx'));
  let hourPx = hourSizes.includes(saved) ? saved : 48;
  let ppm = hourPx / 60;
  let splitMode = false;
  const step = () => hourPx >= 192 ? 1 : hourPx >= 96 ? 5 : 15;
  const zoomOut = h('button.btn.btn-sm', { type: 'button', onclick: () => zoom(-1) }, 'Zoom out');
  const zoomIn = h('button.btn.btn-sm', { type: 'button', onclick: () => zoom(1) }, 'Zoom in');
  const hint = h('span.small.muted', { 'aria-live': 'polite' });
  const splitButton = h('button.btn.btn-sm', { type: 'button', onclick: () => {
    splitMode = !splitMode;
    render();
  } }, icon('split', 14), 'Split entry');
  const controls = h('div.cal-controls', zoomOut, zoomIn, splitButton, hint);
  const grid = h('div');
  root.append(controls, grid);

  function zoom(delta) {
    const scroll = root.querySelector('.cal-scroll');
    const minute = scroll.scrollTop / ppm;
    hourPx = hourSizes[hourSizes.indexOf(hourPx) + delta];
    ppm = hourPx / 60;
    localStorageSet('tt.calendarHourPx', String(hourPx));
    render();
    root.querySelector('.cal-scroll').scrollTop = minute * ppm;
  }

  function hourLabel(hh) { return formatClockHM(hh, 0, state.prefs.time_format); }

  function invalidateEvents() {
    requestId++;
    loading = false;
    eventsKey = '';
    events = [];
    refreshAfter = 0;
  }

  async function loadEvents(days) {
    if (!opts.showEvents() || !calendarAvailable()) {
      if (eventsKey) invalidateEvents();
      return;
    }
    const key = [days[0], days.at(-1), tz()].join('/');
    if (key !== eventsKey) {
      invalidateEvents();
      eventsKey = key;
    }
    if (loading || Date.now() < refreshAfter) return;
    const id = ++requestId;
    loading = true;
    try {
      const result = await get('/tt/v1/calendar/events', { start: iso(startOfDayMs(days[0], tz())), end: iso(startOfDayMs(addDays(days[days.length - 1], 1), tz())) });
      if (id !== requestId) return;
      events = result;
      // A partial response can look successful when multiple sources are configured.
      const singleFeed = state.prefs.calendar_ics_urls?.length === 1 && state.gcal?.connected === false;
      refreshAfter = singleFeed ? Date.now() + 300000 : Infinity;
    } catch (e) {
      if (id !== requestId) return;
      refreshAfter = Date.now() + 60000;
      if (!e.network) toast(`Calendar events unavailable: ${e.message}`, { kind: 'error' });
    } finally {
      if (id === requestId) {
        loading = false;
        render();
      }
    }
  }

  const days0 = () => opts.getDays();

  function segmentsFor(dayK, items) {
    const lo = startOfDayMs(dayK, tz()), hi = startOfDayMs(addDays(dayK, 1), tz());
    const out = [];
    for (const it of items) {
      const slice = clipInterval(it.start, it.end, lo, hi);
      if (slice) out.push({ ...it, ...slice, startMin: (slice.start - lo) / 60000, endMin: (slice.end - lo) / 60000 });
    }
    return out;
  }

  function render() {
    if (destroyed) return;
    if (drag) { redrawPending = true; return; }
    redrawPending = false;
    const days = opts.getDays();
    const now = Math.floor(Date.now() / 1000) * 1000;
    const items = entriesInRange(startOfDayMs(days[0], tz()), startOfDayMs(addDays(days[days.length - 1], 1), tz()), now)
      .map((e) => {
        const project = projectById(e.project_id);
        const color = project?.color || e.project_color || '#7a8699';
        return { id: e.id, entry: e, project, color, start: startMs(e), end: endMs(e, now) };
      });
    const projectTotals = new Map();
    const evItems = events.map((ev) => ({ id: `ev-${ev.id}`, ev, start: Date.parse(ev.start), end: Date.parse(ev.end) }));
    const hasEvents = opts.showEvents() && calendarAvailable();
    const t = todayKey();
    const head = h('div.cal-head', { style: { gridTemplateColumns: `48px repeat(${days.length}, 1fr)` } }, h('div'));
    const body = h('div.cal-body', { style: { gridTemplateColumns: `48px repeat(${days.length}, 1fr)`, height: `${24 * hourPx}px`, '--hour-height': `${hourPx}px` } });
    const gutter = h('div.cal-gutter');
    for (let hh = 0; hh < 24; hh++) gutter.append(h('div.cal-hour', { style: { top: `${hh * hourPx}px` } }, hh ? hourLabel(hh) : ''));
    body.append(gutter);
    for (const dk of days) {
      const segs = segmentsFor(dk, items);
      let total = 0;
      for (const s of segs) {
        const seconds = s.seconds;
        total += seconds;
        if (days.length > 1 && seconds > 0) {
          const key = s.entry.project_id || null;
          if (!projectTotals.has(key)) {
            const name = key === null ? 'No project' : s.project?.name || s.entry.project_name || `Project ${key}`;
            projectTotals.set(key, { name, color: s.color, seconds: 0 });
          }
          projectTotals.get(key).seconds += seconds;
        }
      }
      const { d } = parseDayKey(dk);
      head.append(h('button.cal-dayhead', { type: 'button', class: dk === t ? 'today' : '', onclick: () => opts.onDayClick && opts.onDayClick(dk), 'aria-label': `Open ${dayLabel(dk)}` },
        h('span.cal-dow', weekdayShort(dowOfKey(dk))), h('span.cal-dom', String(d)), h('span.cal-tot.mono.small', total ? fmtDur(total) : '')));
      const col = h('div.cal-col', { 'data-day': dk, class: `${dk === t ? 'today' : ''} ${hasEvents ? 'with-events' : ''}` });
      col.addEventListener('pointerdown', (ev) => { if (!drag && !splitMode && ev.target === col && ev.button === 0 && ev.pointerType !== 'touch') startCreate(ev, col, dk); });
      const lay = layoutColumns(segs.map((s) => ({ id: s.id, start: s.startMin, end: s.endMin })));
      for (const s of segs) {
        const pos = lay.get(s.id);
        col.append(block(s, pos, dk, now));
      }
      if (hasEvents) {
        const evSegs = segmentsFor(dk, evItems);
        const elay = layoutColumns(evSegs.map((s) => ({ id: s.id, start: s.startMin, end: s.endMin })));
        for (const s of evSegs) col.append(eventBlock(s, elay.get(s.id)));
      }
      if (dk === t) col.append(h('div.cal-now', { style: { top: `${minutesIntoDay(now, tz()) * ppm}px` } }));
      body.append(col);
    }
    const scroll = h('div.cal-scroll', body);
    const prevTop = root.querySelector('.cal-scroll') ? root.querySelector('.cal-scroll').scrollTop : null;
    const totals = [...projectTotals.values()].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
    const summary = totals.length ? h('ul.cal-project-totals.small', { 'aria-label': 'Weekly time by project' },
      totals.map(({ color, name, seconds }) => h('li.cal-project-total',
        dot(color), h('span', name), h('span.mono.muted', fmtDur(seconds))))) : null;
    zoomOut.disabled = hourPx === hourSizes[0];
    zoomIn.disabled = hourPx === hourSizes.at(-1);
    splitButton.hidden = !!state.session?.guest;
    splitButton.setAttribute('aria-pressed', String(splitMode));
    root.classList.toggle('splitting', splitMode);
    hint.textContent = splitMode ? 'Select where to split an entry.' : `Drag in ${step()}-minute steps`;
    setChildren(grid, summary, head, scroll);
    if (prevTop != null && scrolled) scroll.scrollTop = prevTop;
    else {
      const first = items.length ? Math.min(...items.map((i) => minutesIntoDay(i.start, tz()))) : 8 * 60;
      scroll.scrollTop = Math.max(0, Math.min(first, 8 * 60) - 45) * ppm;
      scrolled = true;
    }
    loadEvents(days);
  }

  function block(s, pos, dk, now) {
    const e = s.entry;
    const p = s.project;
    const running = isRunning(e);
    const top = s.startMin * ppm, height = Math.max((s.endMin - s.startMin) * ppm, 14);
    const cols = pos ? pos.cols : 1, c = pos ? pos.col : 0;
    const title = e.description || (p ? p.name : '(no description)');
    const startText = fmtClockMs(s.start), endText = running && s.end === now ? 'now' : fmtClockMs(s.end);
    const el = h('div.cal-block', {
      tabindex: '0', role: 'button', 'data-id': e.id, class: running ? 'running' : '',
      'aria-label': `${title}, ${startText} to ${endText}. Press Enter to ${splitMode ? 'split' : 'edit'}.`,
      style: { top: `${top}px`, height: `${height}px`, left: `calc(${(c / cols) * 100}% + 1px)`, width: `calc(${100 / cols}% - 2px)`, '--c': s.color },
    },
      !running && h('div.cal-handle.top', { 'data-mode': 'resize-start' }),
      h('div.cal-title', title), height > 30 && p && h('div.cal-sub', p.name),
      height > 44 && h('div.cal-time.mono', `${startText} - ${endText}`),
      !running && h('div.cal-handle.bottom', { 'data-mode': 'resize-end' }));
    el.addEventListener('pointerdown', (ev) => {
      if (drag || ev.button !== 0) return;
      const mode = ev.target.dataset && ev.target.dataset.mode ? ev.target.dataset.mode : 'move';
      if (splitMode || running || ev.pointerType === 'touch') return;
      ev.stopPropagation();
      startDrag(ev, mode, s, el, dk);
    });
    function activate(ev) {
      if (drag?.moved) return;
      ev.stopPropagation();
      if (!splitMode) {
        openEntryEditor(el, { ...e }, { onChange: render });
        return;
      }
      if (state.session?.guest) return;
      const rect = el.getBoundingClientRect();
      const fraction = ev.detail && rect.height ? (ev.clientY - rect.top) / rect.height : 0.5;
      const selectedMs = s.start + (s.end - s.start) * fraction;
      splitMode = false;
      render();
      return splitDialogFor(e, render, null, selectedMs);
    }
    el.addEventListener('click', activate);
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activate(ev); }
    });
    return el;
  }

  function eventBlock(s, pos) {
    const top = s.startMin * ppm, height = Math.max((s.endMin - s.startMin) * ppm, 14);
    const cols = pos ? pos.cols : 1, c = pos ? pos.col : 0;
    const el = h('button.cal-event', { type: 'button', style: { top: `${top}px`, height: `${height}px`, left: `calc(65% + ${(c / cols) * 35}%)`, width: `calc(${35 / cols}% - 2px)` },
      title: `${s.ev.title} (calendar event)`, 'aria-label': `Calendar event ${s.ev.title}` }, h('div.cal-title', s.ev.title), height > 40 && h('div.cal-time.mono', `${fmtClockMs(s.start)} - ${fmtClockMs(s.end)}`));
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const pop = popover(el, h('div', { style: { padding: '12px' } },
        h('strong', s.ev.title), h('div.muted.small', `${fmtClockMs(s.start)} - ${fmtClockMs(s.end)}${s.ev.location ? ' | ' + s.ev.location : ''}`),
        h('div.muted.small', s.ev.source === 'google' ? `Google Calendar${s.ev.calendar ? ': ' + s.ev.calendar : ''}` : 'Calendar feed'),
        h('div.row', { style: { marginTop: '10px' } }, h('button.btn.btn-primary.btn-sm', { type: 'button', onclick: async () => {
          try {
            const project_id = await chooseRecordingProject('Create entry');
            if (!project_id) return;
            const e = await post('/tt/v1/calendar/events/to_entry', { title: s.ev.title, start: s.ev.start, end: s.ev.end, description: s.ev.title, project_id, workspace_id: state.wid });
            if (e && e.id) { await loadRange(days0()[0], days0()[days0().length - 1]); }
            toast('Time entry created'); pop.close(); render();
          } catch (e) { toastError(e); }
        } }, icon('copy', 14), 'Create entry'))), { width: 260 });
    });
    return el;
  }

  // ------------------------------------------------------------------ dragging
  function colUnder(x) {
    const cols = [...root.querySelectorAll('.cal-col')];
    return cols.find((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; });
  }
  function startDrag(ev, mode, s, el, dk) {
    const col = el.parentElement;
    const colRect = col.getBoundingClientRect();
    drag = { mode, s, el, dk, y0: ev.clientY, x0: ev.clientX, moved: false, colW: colRect.width, origTop: el.offsetTop, origH: el.offsetHeight, dMin: 0, dDays: 0 };
    el.setPointerCapture(ev.pointerId);
    el.classList.add('dragging');
    const move = (e) => {
      const dy = e.clientY - drag.y0, dx = e.clientX - drag.x0;
      if (!drag.moved && Math.abs(dy) < 4 && Math.abs(dx) < 4) return;
      drag.moved = true;
      const deltaMin = dy / ppm;
      const r = dragResult(mode, s.startMin, s.endMin, deltaMin, step(), step());
      drag.res = r;
      drag.dDays = mode === 'move' ? Math.round(dx / drag.colW) : 0;
      el.style.top = `${r.startMin * ppm}px`;
      el.style.height = `${Math.max((r.endMin - r.startMin) * ppm, 14)}px`;
      el.style.transform = drag.dDays ? `translateX(${drag.dDays * drag.colW}px)` : '';
      el.dataset.preview = `${fmtMin(r.startMin)} - ${fmtMin(r.endMin)}`;
    };
    const up = async (event) => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      el.removeEventListener('lostpointercapture', up);
      el.classList.remove('dragging');
      const d = drag;
      setTimeout(endInteraction, 0);
      if (event.type === 'lostpointercapture' || !d.moved || !d.res) return;
      const e = s.entry;
      const r = d.res;
      const changes = {};
      const dStart = (r.startMin - s.startMin) * 60000 + d.dDays * 86400000;
      const dEnd = (r.endMin - s.endMin) * 60000 + d.dDays * 86400000;
      if (mode === 'resize-end') changes.stop = iso(Date.parse(e.stop) + dEnd);
      else if (mode === 'resize-start') { changes.start = iso(startMs(e) + dStart); changes.stop = e.stop; }
      else { changes.start = iso(startMs(e) + dStart); changes.stop = iso(Date.parse(e.stop) + dEnd); }
      try { await updateEntry(e.id, changes); } catch (x) { toastError(x); }
      render();
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
  }
  const fmtMin = (m) => formatClockHM(Math.floor(m / 60) % 24, Math.round(m % 60), state.prefs.time_format);

  function endInteraction() {
    drag = null;
    if (redrawPending) render();
  }

  function startCreate(ev, col, dk) {
    const rect = col.getBoundingClientRect();
    const y0 = ev.clientY - rect.top;
    const m0 = y0 / ppm;
    const ghost = h('div.cal-block.ghost', { style: { top: `${Math.round(m0 / step()) * step() * ppm}px`, height: '2px' } });
    col.append(ghost);
    col.setPointerCapture(ev.pointerId);
    drag = { mode: 'create' };
    let moved = false, res = null;
    const move = (e) => {
      const dy = e.clientY - rect.top - y0;
      if (Math.abs(dy) > 4) moved = true;
      res = dragResult('create', m0, 0, dy / ppm, step(), step());
      ghost.style.top = `${res.startMin * ppm}px`; ghost.style.height = `${(res.endMin - res.startMin) * ppm}px`;
      ghost.dataset.preview = `${fmtMin(res.startMin)} - ${fmtMin(res.endMin)}`;
    };
    const up = async (event) => {
      col.removeEventListener('pointermove', move); col.removeEventListener('pointerup', up); col.removeEventListener('pointercancel', up);
      col.removeEventListener('lostpointercapture', up);
      ghost.remove();
      endInteraction();
      if (event.type !== 'pointerup' || !moved || !res) return;
      const s = atMinutes(dk, res.startMin, tz()), e = atMinutes(dk, res.endMin, tz());
      try {
        const project_id = await chooseRecordingProject('Create entry');
        if (!project_id) return;
        const created = await createEntry({ description: '', project_id }, s, e);
        render();
        const el = root.querySelector(`.cal-block[data-id="${created.id}"]`);
        if (el) openEntryEditor(el, { ...created }, { onChange: () => render() });
      } catch (x) { toastError(x); }
    };
    col.addEventListener('pointermove', move); col.addEventListener('pointerup', up); col.addEventListener('pointercancel', up);
    col.addEventListener('lostpointercapture', up);
  }

  const offs = [on('entries', render), on('meta', render), on('prefs', () => { invalidateEvents(); render(); }), on('gcal', () => { invalidateEvents(); render(); })];
  const tick = setInterval(() => { if (!drag && !document.hidden) { const n = root.querySelector('.cal-now'); if (n) n.style.top = `${minutesIntoDay(Date.now(), tz()) * ppm}px`; if (state.current) render(); else loadEvents(days0()); } }, 30000);
  return { render, invalidateEvents, destroy() { destroyed = true; invalidateEvents(); clearInterval(tick); offs.forEach((f) => f()); root.remove(); } };
}
void dayKey;
