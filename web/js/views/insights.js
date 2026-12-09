// Insights: ask a question, auto summary with anomaly cards, past weekly digests.
import { h, toastError, spinner, emptyState } from '../ui.js';
import { state } from '../state.js';
import { get, post } from '../api.js';
import { resolvePeriod } from '../reports/ranges.js';
import { todayKey, fmtDateKey } from '../fmt.js';
import { fmtDur } from '../fmt.js';

const PERIODS = [['this_week', 'This week'], ['last_week', 'Last week'], ['this_month', 'This month'], ['last_month', 'Last month']];
const SEVERITY = { high: 'badge-danger', medium: 'badge-warn', low: '' , info: 'badge-accent' };

/** Friendly text for unavailable insights (not configured, no key, role). */
export function unavailable(e) {
  if (e && (e.status === 404 || e.status === 501 || e.status === 503)) return 'Insights are not available on this server yet.';
  return e && e.message ? e.message : String(e);
}
export function digestParts(d) {
  const title = d.title || (d.week_start ? `Week of ${d.week_start}` : d.run_date ? `Digest ${d.run_date}` : 'Weekly digest');
  const body = d.narrative || d.summary || d.text || d.body || '';
  return { title, body: typeof body === 'string' ? body : JSON.stringify(body), anomalies: Array.isArray(d.anomalies) ? d.anomalies : [] };
}

export async function mount(el) {
  const wid = state.wid;
  const scope = state.admin ? 'the whole workspace' : 'your own time';
  let period = 'last_week';
  let alive = true, summarySeq = 0;

  // ---- ask
  const q = h('input.input', { type: 'text', placeholder: state.admin ? 'e.g. Which project used the most hours last month?' : 'e.g. How many hours did I log last week?', 'aria-label': 'Ask a question' });
  const answer = h('div.ask-answer', { 'aria-live': 'polite' });
  const askBtn = h('button.btn.btn-primary', { type: 'submit' }, 'Ask');
  const ask = h('form.card', { onsubmit: async (ev) => {
    ev.preventDefault();
    if (!q.value.trim()) return;
    askBtn.disabled = true; answer.replaceChildren(spinner());
    try {
      const r = await post(`/tt/v1/workspaces/${wid}/insights/ask`, { question: q.value.trim() });
      if (!alive) return;
      answer.replaceChildren(h('p.ask-text', r.answer || '(no answer)'),
        h('div.small.muted', r.scope ? `Scope: ${r.scope}. ` : '', r.tools_used && r.tools_used.length ? `Looked at: ${[...new Set(r.tools_used.map((t) => (typeof t === 'string' ? t : t.name || t.tool || JSON.stringify(t))))].join(', ')}.` : '', r.model ? ` Model: ${r.model}.` : ''));
    } catch (e) { if (alive) answer.replaceChildren(h('p.err-text', unavailable(e))); } finally { if (alive) askBtn.disabled = false; }
  } }, h('h2', 'Ask about your time'), h('p.muted', `Answers use reports over ${scope}.`), h('div.row', h('div.grow', q), askBtn), answer);

  // ---- summary
  const sumBox = h('div');
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Period' });
  const drawSeg = () => seg.replaceChildren(...PERIODS.map(([id, label]) => h('button', { type: 'button', 'aria-pressed': String(id === period), onclick: () => { period = id; drawSeg(); loadSummary(); } }, label)));
  async function loadSummary() {
    const my = ++summarySeq;
    const r = resolvePeriod(period, todayKey(), state.prefs.first_day_of_week ?? 1);
    sumBox.setAttribute('aria-busy', 'true');
    sumBox.replaceChildren(spinner(), h('p.muted.small', `Loading tracked time for ${fmtDateKey(r.from)} - ${fmtDateKey(r.to)}…`));
    try {
      const s = await get(`/tt/v1/workspaces/${wid}/insights/summary`, { start_date: r.from, end_date: r.to, narrative: false });
      if (!alive || my !== summarySeq) return;
      const stats = s.stats || {};
      const tiles = Object.entries(stats).filter(([, v]) => typeof v === 'number' || typeof v === 'string').slice(0, 6)
        .map(([k, v]) => h('div.stat', h('div.v', /seconds$/.test(k) ? fmtDur(v) : String(v)), h('div.l', k.replace(/_seconds$/, '').replace(/_/g, ' '))));
      sumBox.replaceChildren(...[
        h('p.muted.small', `${fmtDateKey(r.from)} - ${fmtDateKey(r.to)}${s.model ? ` | ${s.model}` : ''}`),
        s.narrative && h('p.ask-text', s.narrative),
        tiles.length ? h('div.stat-grid', tiles) : null,
        h('h3', 'Review flags'),
        (s.anomalies || []).length ? h('div.anomalies', s.anomalies.map(anomalyCard)) : emptyState('Nothing unusual found', 'No anomalies for this period.')].filter(Boolean));
    } catch (e) {
      if (alive && my === summarySeq) sumBox.replaceChildren(h('p.err-text', { role: 'alert' }, unavailable(e)),
        h('button.btn', { type: 'button', onclick: loadSummary }, 'Try again'));
    } finally { if (alive && my === summarySeq) sumBox.removeAttribute('aria-busy'); }
  }
  function anomalyCard(a) {
    return h('div.anomaly', { class: `sev-${a.severity || 'info'}` },
      h('div.row', h('span.badge', { class: SEVERITY[a.severity] || '' }, a.severity || 'info'), h('strong', String(a.kind || 'anomaly').replace(/_/g, ' ')), a.subject && h('span.muted', a.subject)),
      a.detail && h('div.small', a.detail));
  }

  // ---- digests
  const digBox = h('div');
  async function loadDigests() {
    try {
      const list = await get(`/tt/v1/workspaces/${wid}/insights/digests`);
      if (!alive) return;
      digBox.replaceChildren(...(list.length ? list.map((d) => { const p = digestParts(d); return h('details.digest', h('summary', p.title), p.body && h('p.ask-text', p.body), p.anomalies.length ? h('div.anomalies', p.anomalies.map(anomalyCard)) : null); })
        : [emptyState('No digests yet', 'Weekly digests appear here once they have been built.')]));
    } catch (e) { if (alive) digBox.replaceChildren(h('p.err-text', unavailable(e))); }
  }

  el.replaceChildren(h('div.page-head', h('h1', 'Insights'), h('span.badge', state.admin ? 'Workspace' : 'Your data')), ask,
    h('section.card', h('div.page-head', h('h2', 'Summary'), seg), sumBox), h('section.card', h('h2', 'Weekly digests'), digBox));
  drawSeg(); loadSummary(); loadDigests();
  return () => { alive = false; summarySeq++; };
}
