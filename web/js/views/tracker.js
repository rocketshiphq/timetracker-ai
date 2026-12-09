import { appPath } from '../base.js';
// The Timer page: timer bar, favourites, and list / week / day views.
import { h, icon, iconButton, menu, toastError, setChildren } from '../ui.js';
import { TIMER_VIEWS, resolveTimerView, state, on, emit, localStorageGet, localStorageSet } from '../state.js';
import { createTimerBar } from '../timerbar.js';
import { createListView } from '../listview.js';
import { createCalendarView } from '../calendar.js';
import { loadRange, syncSince } from '../data.js';
import { addDays, weekStart, dowOfKey, dayLabel, parseDayKey, monthShort } from '../time.js';
import { todayKey, fmtDateKey } from '../fmt.js';
import { nextView } from '../shortcuts.js';
import { navigate } from '../router.js';
import { startFavoriteAt, startWith } from '../commands.js';
import { removeFavorite, moveFavorite } from '../favorites.js';
import { bus } from '../bus.js';
import { loadGcal, calendarAvailable } from '../gcal.js';
import { createTimesheetView } from '../timesheetview.js';
import { createGoalsPanel } from '../goals.js';

export async function mount(el, info) {
  el.classList.add('wide');
  let view = resolveTimerView(info.query.get('view'), state.prefs.default_timer_view, localStorageGet('tt.view'));
  let date = info.query.get('date') || todayKey();
  let workingWeek = localStorageGet('tt.workweek') === '1';
  let showEvents = localStorageGet('tt.events') !== '0';

  const bar = createTimerBar({
    getDate: () => date,
    onManualAdded: (key) => {
      const { days } = range();
      if (days.includes(key)) return;
      if (view === 'week' && workingWeek && [0, 6].includes(dowOfKey(key))) setDate(key, 'day');
      else setDate(key);
    },
  });
  const favs = h('div.favs', { 'aria-label': 'Favourites' });
  const toolbar = h('div.cal-toolbar');
  const content = h('div.tracker-content');
  const goalsHost = h('div');
  el.replaceChildren(h('div.card.timer-card', bar.el), favs, goalsHost, toolbar, content);
  if (info.query.get('entry') === 'manual') {
    bar.openManual(date);
    const url = new URL(location.href);
    url.searchParams.delete('entry');
    history.replaceState(history.state, '', url);
  }
  const goalsPanel = createGoalsPanel(goalsHost);

  const firstDow = () => (Number.isFinite(+state.prefs.first_day_of_week) ? +state.prefs.first_day_of_week : 1);
  function range() {
    if (view === 'day') return { startKey: date, endKey: date, days: [date] };
    const ws = weekStart(date, firstDow());
    let days = Array.from({ length: 7 }, (_, i) => addDays(ws, i));
    if (view === 'week' && workingWeek) days = days.filter((d) => { const w = dowOfKey(d); return w >= 1 && w <= 5; });
    return { startKey: ws, endKey: addDays(ws, 6), days };
  }
  const rangeLabel = () => {
    const r = range();
    if (view === 'day') return `${dayLabel(date)} ${parseDayKey(date).y}`;
    const a = parseDayKey(r.startKey), b = parseDayKey(r.endKey);
    return `${a.d} ${monthShort(a.m - 1)} - ${b.d} ${monthShort(b.m - 1)} ${b.y}`;
  };

  let list = null, cal = null, sheet = null;
  function mountContent() {
    list && list.destroy(); cal && cal.destroy(); sheet && sheet.destroy(); list = cal = sheet = null;
    content.replaceChildren();
    if (view === 'list') list = createListView(content, range, (key) => bar.openManual(key));
    else if (view === 'timesheet') sheet = createTimesheetView(content, range);
    else cal = createCalendarView(content, {
      getDays: () => range().days, showEvents: () => showEvents,
      onDayClick: (key) => setDate(key, 'day'),
    });
  }
  async function load() {
    const r = range();
    renderToolbar();
    try { await loadRange(r.startKey, r.endKey); } catch (e) { toastError(e); }
    if (list) await list.refresh(); else if (cal) cal.render(); else if (sheet) sheet.render();
  }
  function setView(v) {
    view = v; localStorageSet('tt.view', v);
    history.replaceState({}, '', appPath(`/app/track?view=${view}&date=${date}`));
    mountContent(); load();
  }
  function setDate(key, nextView = view) {
    date = key;
    if (view !== nextView) { setView(nextView); return; }
    history.replaceState({}, '', appPath(`/app/track?view=${view}&date=${date}`));
    load();
  }
  function shift(n) {
    setDate(addDays(date, view === 'day' ? n : 7 * n));
  }
  function renderToolbar() {
    setChildren(toolbar,
      h('div.seg', { role: 'group', 'aria-label': 'View' }, TIMER_VIEWS.map(([v, label]) =>
        h('button', { type: 'button', 'aria-pressed': String(view === v), onclick: () => setView(v) }, label))),
      h('div.track-period',
        h('div.row.track-nav', iconButton('chevL', view === 'day' ? 'Previous day' : 'Previous week', () => shift(-1)),
          h('strong.range-label', { 'aria-live': 'polite' }, rangeLabel()),
          iconButton('chevR', view === 'day' ? 'Next day' : 'Next week', () => shift(1))),
        h('button.btn.btn-sm', { type: 'button', onclick: () => setDate(todayKey()) }, 'Today')),
      h('label.check.small.track-date', h('span.muted', 'Go to'), h('input.input.input-sm', { type: 'date', value: date, 'aria-label': 'Go to date', onchange: (e) => { if (e.target.value) setDate(e.target.value); } })),
      view === 'week' && h('label.check.small', h('input', { type: 'checkbox', checked: workingWeek, onchange: (e) => { workingWeek = e.target.checked; localStorageSet('tt.workweek', workingWeek ? '1' : '0'); load(); } }), 'Working week'),
      view !== 'list' && calendarAvailable() && h('label.check.small', h('input', { type: 'checkbox', checked: showEvents, onchange: (e) => { showEvents = e.target.checked; localStorageSet('tt.events', showEvents ? '1' : '0'); cal && cal.invalidateEvents(); cal && cal.render(); } }), 'Calendar events'));
  }

  function renderFavs() {
    const f = [...state.favorites].sort((a, b) => (a.rank || 0) - (b.rank || 0));
    setChildren(favs, f.map((x, i) => {
      const p = state.projects.find((q) => q.id === x.project_id);
      const label = x.description || (p ? p.name : 'Favourite');
      const chip = h('div.fav', h('button.fav-go', { type: 'button', title: `Start "${label}"${i < 9 ? ` (key ${i + 1})` : ''}`, onclick: () => startFavoriteAt(i) },
        h('span.fav-n', String(i + 1)), p && h('span.dot', { style: { background: p.color } }), h('span', label)),
        iconButton('more', 'Favourite options', (ev) => menu(ev.currentTarget, [
          { label: 'Move earlier', onclick: () => moveFavorite(x.id, -1) }, { label: 'Move later', onclick: () => moveFavorite(x.id, 1) },
          { separator: true }, { label: 'Remove', danger: true, onclick: () => removeFavorite(x.id) }])));
      return chip;
    }));
    if (!f.length) favs.append(h('span.muted.small', 'Favourites: use the star in an entry menu to add one, then start it with one click or keys 1-9.'));
  }

  // commands from keyboard shortcuts / quick search
  const offCmd = bus.on((cmd) => {
    switch (cmd.action) {
      case 'new': bar.focusDescription(); break;
      case 'manual': bar.toggleManual(); break;
      case 'cycleView': setView(nextView(view === 'timesheet' ? 'day' : view)); break;
      case 'prev': shift(-1); break;
      case 'next': shift(1); break;
      case 'today': setDate(todayKey()); break;
      case 'goto': setDate(cmd.date); break;
      default: break;
    }
  });
  const offs = [on('favorites', renderFavs), on('meta', renderFavs), on('prefs', () => load()), on('gcal', renderToolbar)];
  renderFavs();
  mountContent();
  void loadGcal();
  await load();
  // when the user opens an entry from quick search
  const open = info.query.get('focus');
  void open;
  return () => { offCmd(); offs.forEach((f) => f()); bar.destroy(); goalsPanel.destroy(); list && list.destroy(); cal && cal.destroy(); sheet && sheet.destroy(); el.classList.remove('wide'); };
}
void icon; void emit; void navigate; void startWith; void fmtDateKey; void startFavoriteAt;
