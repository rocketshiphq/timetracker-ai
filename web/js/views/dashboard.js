import { appPath } from '../base.js';
// Dashboard: totals, hours by day, project breakdown, hours by user, who is tracking now, team today.
import { h, icon, spinner, emptyState, toastError, dot } from '../ui.js';
import { state } from '../state.js';
import { get } from '../api.js';
import { fmtDur, fmtDurShort, fmtDateKey, todayKey } from '../fmt.js';
import { dowOfKey, weekdayShort, parseDayKey, monthShort, dayLabel } from '../time.js';
import { PERIODS, resolvePeriod } from '../reports/ranges.js';
import { bucketSeries, dayMapFromDashboard } from '../reports/model.js';
import { roundPercents, collapseTail } from '../reports/charts.js';
import { barChart, donutChart, responsive } from '../reports/svg.js';
import { projectColor, chartVar } from '../reports/lookup.js';

const DASH_PERIODS = PERIODS.filter((p) => ['this_week', 'last_week', 'this_month', 'last_month'].includes(p.id));
const REFRESH_MS = 60000;

export async function mount(el, info) {
  const cleanups = [];
  let alive = true;
  cleanups.push(() => { alive = false; });
  let period = DASH_PERIODS.some((p) => p.id === info.query.get('period')) ? info.query.get('period') : 'this_week';
  const body = h('div.dash-body', spinner());
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Period' });
  const range = h('span.muted.small');
  el.replaceChildren(h('div.page-head', h('h1', 'Dashboard'), h('div.row', range, seg, h('button.btn', { type: 'button', onclick: () => load(true) }, 'Refresh charts'))), body);

  function paintSeg() {
    seg.replaceChildren(...DASH_PERIODS.map((p) => h('button', { type: 'button', 'aria-pressed': String(p.id === period), onclick: () => {
      period = p.id;
      history.replaceState({}, '', appPath(`/app/dashboard${p.id === 'this_week' ? '' : '?period=' + p.id}`));
      paintSeg(); load(true);
    } }, p.label)));
  }
  paintSeg();

  let ticker = null, seq = 0, chartDestroy = [];
  const tickers = new Set();
  const tick = () => tickers.forEach((fn) => fn());
  ticker = setInterval(tick, 1000);
  cleanups.push(() => clearInterval(ticker));

  async function load(showSpinner) {
    const my = ++seq;
    const r = resolvePeriod(period, todayKey(), state.prefs.first_day_of_week ?? 1);
    range.textContent = `${fmtDateKey(r.from)} - ${fmtDateKey(r.to)}`;
    if (showSpinner) body.replaceChildren(spinner());
    try {
      const wid = state.wid;
      const [dash, team] = await Promise.all([
        get(`/tt/v1/workspaces/${wid}/dashboard`, { start_date: r.from, end_date: r.to }),
        state.admin ? get(`/tt/v1/workspaces/${wid}/team_activity`).catch(() => null) : Promise.resolve(null),
      ]);
      if (my !== seq || !alive) return;
      chartDestroy.forEach((d) => d()); chartDestroy = []; tickers.clear();
      body.replaceChildren(render(dash, team, r));
    } catch (e) {
      if (my !== seq || !alive) return;
      if (showSpinner || !body.querySelector('.stat-grid')) body.replaceChildren(h('div.card.error-card', { role: 'alert' }, `Could not load the dashboard: ${e.message || e}`, h('div', h('button.btn.btn-sm', { type: 'button', onclick: () => load(true) }, 'Try again'))));
      else toastError(e);
    }
  }

  function seriesItem(b) {
    if (b.kind === 'month') {
      const { y, m } = parseDayKey(b.from);
      return { ...b, label: monthShort(m - 1), sub: String(y), title: `${monthShort(m - 1)} ${y}: ${fmtDur(b.seconds)}` };
    }
    return { ...b, label: String(parseDayKey(b.key).d), sub: weekdayShort(dowOfKey(b.key)), title: `${dayLabel(b.key)}: ${fmtDur(b.seconds)}` };
  }

  function render(d, team, r) {
    if (!d.entries && !(d.running || []).length && !team) {
      return h('div', stats(d), emptyState('Nothing tracked in this period', 'Start a timer or add time from the Track page.'));
    }
    const series = bucketSeries(dayMapFromDashboard(d.by_day), r.from, r.to).map(seriesItem);
    const unit = series[0] && series[0].kind === 'month' ? 'month' : 'day';
    const chart = responsive((w) => barChart(w, series, {
      ariaLabel: `Hours per ${unit}, ${fmtDateKey(r.from)} to ${fmtDateKey(r.to)}. Total ${fmtDur(d.total_seconds)}.`, valueLabel: (s) => fmtDurShort(s) }));
    chartDestroy.push(chart.destroy);

    const projects = d.by_project.map((p, i) => ({ label: p.name, value: p.seconds, color: p.project_id ? (p.color || projectColor(p.project_id)) : 'var(--muted)' }));
    const pcts = roundPercents(d.by_project.map((p) => p.seconds));
    const donut = donutChart(collapseTail(projects, 8).map((p) => ({ ...p, color: p.color || 'var(--muted)', title: `${p.label}: ${fmtDur(p.value)}` })), {
      ariaLabel: `Hours by project, total ${fmtDur(d.total_seconds)}: ${d.by_project.slice(0, 5).map((p, i) => `${p.name} ${pcts[i]}%`).join(', ')}`,
      centre: [fmtDurShort(d.total_seconds), 'total'] });
    const projTable = h('div.table-wrap', h('table.table.rp-table',
      h('caption.sr-only', 'Hours by project'),
      h('thead', h('tr', h('th', { scope: 'col' }, 'Project'), h('th.num', { scope: 'col' }, 'Duration'), h('th.num', { scope: 'col' }, '%'))),
      h('tbody', d.by_project.map((p, i) => h('tr', h('th', { scope: 'row' }, dot(projects[i].color), ' ', p.name), h('td.num', fmtDur(p.seconds)), h('td.num', `${pcts[i]}%`))))));

    const maxU = Math.max(1, ...d.by_user.map((u) => u.seconds));
    const users = h('div.table-wrap', h('table.table.rp-table',
      h('caption.sr-only', 'Hours by user'),
      h('thead', h('tr', h('th', { scope: 'col' }, 'User'), h('th', { scope: 'col' }, h('span.sr-only', 'Share')), h('th.num', { scope: 'col' }, 'Duration'))),
      h('tbody', d.by_user.map((u, i) => h('tr', h('th', { scope: 'row' }, u.name),
        h('td.rp-barcell', h('div.rp-hbar', { 'aria-hidden': 'true' }, h('span', { style: { width: `${(u.seconds / maxU) * 100}%`, background: chartVar(i) } }))),
        h('td.num', fmtDur(u.seconds)))))));

    const running = d.running || [];
    const showRunning = running.length > 0 || state.admin;
    return h('div',
      stats(d),
      h('div.card', h('h2', `Hours by ${unit}`), chart.el),
      h('div.dash-grid',
        h('div.card', h('div.page-head', h('h2', 'Top projects'), h('a', { href: `/app/reports/summary?period=${period}` }, 'View report')), d.by_project.length ? h('div.rp-split.rp-split-narrow', h('div.rp-donut', donut), projTable) : h('p.muted', 'No projects in this period.')),
        h('div.card', h('h2', 'Hours by user'), d.by_user.length ? users : h('p.muted', 'No data.'))),
      h('div.dash-grid',
        showRunning && runningCard(running),
        team && teamCard(team)));
  }

  function stats(d) {
    return h('div.stat-grid',
      h('div.stat', h('div.v', fmtDur(d.total_seconds)), h('div.l', 'Total hours')),
      h('div.stat', h('div.v', String(d.entries)), h('div.l', 'Time entries')),
      d.participation && h('div.stat', h('div.v', `${d.participation.tracked} / ${d.participation.members}`),
        h('div.l', 'Active members with tracked time'), h('div.l', 'In the selected period')));
  }

  const projLabel = (pid) => (pid ? (state.projects.find((p) => p.id === pid) || {}).name || '' : '');
  function elapsedNode(startMs) {
    const n = h('span.mono.rp-elapsed');
    const upd = () => { n.textContent = fmtDurLive(Math.max(0, Math.floor((Date.now() - startMs) / 1000))); };
    upd(); tickers.add(upd);
    return n;
  }
  const fmtDurLive = (s) => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  function runningCard(list) {
    return h('div.card', h('h2', 'Who is tracking now'),
      list.length ? h('ul.rp-list', list.map((x) => h('li', h('span.rp-live', { 'aria-hidden': 'true' }), h('div.grow', h('strong', x.name), h('div.muted.small', x.description || '(no description)', projLabel(x.project_id) && ` - ${projLabel(x.project_id)}`)), elapsedNode(Date.parse(x.start)))))
        : h('p.muted', 'Nobody is tracking right now.'));
  }
  function teamCard(team) {
    const sorted = [...team].sort((a, b) => b.today_seconds - a.today_seconds || String(a.name).localeCompare(String(b.name)));
    return h('div.card', h('h2', 'Team today'),
      sorted.length ? h('div.table-wrap', h('table.table.rp-table', h('caption.sr-only', 'Hours tracked today per person'),
        h('thead', h('tr', h('th', { scope: 'col' }, 'Person'), h('th', { scope: 'col' }, 'Status'), h('th.num', { scope: 'col' }, 'Today'))),
        h('tbody', sorted.map((t) => h('tr', h('th', { scope: 'row' }, t.name || `User ${t.user_id}`),
          h('td', t.running ? h('span.badge.badge-ok', 'Tracking ', elapsedNode(Date.parse(t.running.start))) : h('span.muted', 'Idle')),
          h('td.num', fmtDur(t.today_seconds)))))))
        : h('p.muted', 'No team members.'));
  }

  await load(true);
  const poll = setInterval(() => { if (!document.hidden) load(false); }, REFRESH_MS);
  cleanups.push(() => clearInterval(poll));
  return () => { cleanups.forEach((c) => c()); chartDestroy.forEach((d) => d()); };
}
