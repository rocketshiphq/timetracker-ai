import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFilters, filtersToQuery, buildBody, paramsFromFilters, filtersFromParams, summaryRows, aggregateByDay, bucketSeries, stackSeries, billableSeries, editableReportIds, emptyFilters } from '../js/reports/model.js';

const TODAY = '2026-10-22';

test('parseFilters defaults and custom range', () => {
  const d = parseFilters('', TODAY);
  assert.equal(d.period, 'this_week'); assert.equal(d.from, '2026-10-19');
  const f = parseFilters('from=2026-09-14&to=2026-09-20&projects=0,5&billable=yes&q=hi&group=users&sub=time_entries&similar=1&order=duration&dir=desc', TODAY);
  assert.equal(f.period, 'custom');
  assert.deepEqual(f.projects, [0, 5]);
  assert.equal(f.billable, 'yes'); assert.equal(f.grouping, 'users'); assert.equal(f.order, 'duration'); assert.ok(f.similar);
});
test('parseFilters rejects junk', () => {
  const f = parseFilters('from=bad&to=2026-09-20&billable=zzz&group=evil&users=1,x,2&period=nope', TODAY);
  assert.equal(f.period, 'this_week'); assert.equal(f.billable, 'all'); assert.equal(f.grouping, 'projects');
  assert.deepEqual(f.users, [1, 2]);
});
test('period preset beats from/to; roundtrip through query', () => {
  const f = parseFilters('period=last_month&from=2020-01-01&to=2020-01-02', TODAY);
  assert.equal(f.from, '2026-09-01'); assert.equal(f.to, '2026-09-30');
  const q = filtersToQuery(f);
  assert.equal(q, 'period=last_month');
  assert.deepEqual(parseFilters(q, TODAY), f);
  const g = { ...emptyFilters(TODAY), period: 'custom', from: '2026-09-14', to: '2026-09-20', users: [3], tags: [0, 2], q: 'x y', grouping: 'tags', sub: 'users' };
  assert.deepEqual(parseFilters(filtersToQuery(g), TODAY), g);
});
test('buildBody for each kind', () => {
  const f = { ...emptyFilters(TODAY), period: 'custom', from: '2026-09-16', to: '2026-09-18', projects: [0, 7], tags: [0], billable: 'no', q: ' ab ', users: [1], groups: [2], clients: [3] };
  const s = buildBody(f, 'summary');
  assert.deepEqual(s, { start_date: '2026-09-16', end_date: '2026-09-18', user_ids: [1], group_ids: [2], project_ids: [null, 7], client_ids: [3], tag_ids: [null], billable: false, description: 'ab', grouping: 'projects' });
  assert.equal(buildBody({ ...f, grouping: 'users', sub: 'projects' }, 'summary').sub_grouping, 'projects');
  assert.equal('sub_grouping' in buildBody({ ...f, sub: 'projects' }, 'summary'), false);
  const d = buildBody({ ...f, similar: true, order: 'duration', dir: 'desc' }, 'search', { pageSize: 50, firstId: 9, firstRow: 51 });
  assert.equal(d.grouped, true); assert.equal(d.order_by, 'duration'); assert.equal(d.page_size, 50); assert.equal(d.first_row_number, 51);
  const w = buildBody(f, 'weekly', { firstDow: 1 });
  assert.equal(w.start_date, '2026-09-14'); assert.equal(w.end_date, '2026-09-20');
  assert.equal(buildBody(f, 'weekly', { firstDow: 0 }).start_date, '2026-09-13');
  assert.equal('billable' in buildBody({ ...f, billable: 'all' }, 'summary'), false);
});
test('saved params roundtrip incl. relative period', () => {
  const f = { ...emptyFilters(TODAY), projects: [0, 4], billable: 'yes', grouping: 'clients' };
  const p = paramsFromFilters(f, 'summary', { relative: true });
  assert.equal(p.period, 'this_week');
  const back = filtersFromParams(p, 'summary', '2026-11-05');
  assert.equal(back.period, 'this_week'); assert.equal(back.from, '2026-11-02');
  assert.deepEqual(back.projects, [0, 4]); assert.equal(back.grouping, 'clients'); assert.equal(back.billable, 'yes');
  const fixed = paramsFromFilters({ ...f, period: 'custom', from: '2026-09-01', to: '2026-09-02' }, 'summary', { relative: true });
  assert.equal('period' in fixed, false);
  assert.equal(filtersFromParams(fixed, 'summary', TODAY).from, '2026-09-01');
  const sp = paramsFromFilters({ ...f, similar: true, order: 'user' }, 'search');
  const sb = filtersFromParams(sp, 'search', TODAY);
  assert.ok(sb.similar); assert.equal(sb.order, 'user');
});

const lookup = {
  name: (by, id) => (id == null ? null : `${by}#${id}`),
  color: (by, id, i, hex) => (by === 'projects' ? hex : `c${i}`),
};
test('summaryRows totals, sorting and names', () => {
  const res = { groups: [
    { id: null, project_hex_color: '#111', sub_groups: [{ id: null, title: 'misc', seconds: 600 }] },
    { id: 5, project_hex_color: '#222', sub_groups: [
      { id: null, title: 'a', seconds: 3600, rates: [{ billable_seconds: 3600, hourly_rate_in_cents: 5000, currency: 'EUR' }] },
      { id: null, title: 'b', seconds: 1800 }] },
  ] };
  const r = summaryRows(res, 'projects', 'time_entries', lookup);
  assert.equal(r.totalSeconds, 6000); assert.equal(r.billableSeconds, 3600);
  assert.deepEqual(r.amount, { cents: 5000, currency: 'EUR', mixed: false });
  assert.equal(r.groups[0].name, 'projects#5'); assert.equal(r.groups[1].name, 'Without project');
  assert.equal(r.groups[0].subs[0].label, 'a');
  assert.equal(r.groups[0].color, '#222');
  assert.equal(r.groups.reduce((a, g) => a + g.pct, 0), 100);
  const e = summaryRows({ groups: [] }, 'users', 'projects', lookup);
  assert.equal(e.totalSeconds, 0); assert.equal(e.amount, null);
  const u = summaryRows({ groups: [{ id: 2, sub_groups: [{ id: null, seconds: 5 }] }] }, 'tags', 'projects', lookup);
  assert.equal(u.groups[0].subs[0].label, 'Without project'); assert.equal(u.groups[0].color, 'c0');
});
test('aggregateByDay and bucketSeries', () => {
  const rows = [
    { time_entries: [{ start: '2026-09-14T09:00:00+02:00', seconds: 100 }, { start: '2026-09-14T13:00:00+02:00', seconds: 50 }] },
    { time_entries: [{ start: '2026-09-16T09:00:00+02:00', seconds: 10 }] },
  ];
  const m = aggregateByDay(rows);
  assert.equal(m.get('2026-09-14'), 150);
  const s = bucketSeries(m, '2026-09-14', '2026-09-20');
  assert.equal(s.length, 7); assert.equal(s[2].seconds, 10); assert.equal(s[1].seconds, 0);
  const long = bucketSeries(m, '2026-08-01', '2026-10-31');
  assert.equal(long.length, 3); assert.equal(long[1].kind, 'month'); assert.equal(long[1].seconds, 160);
  assert.deepEqual(bucketSeries(m, '2026-09-20', '2026-09-14'), []);
});

test('tasks and rounding survive URL and saved-report roundtrips for every report kind', () => {
  for (const rounding of ['-1', '0', '1']) {
    const f = parseFilters(`period=this_week&tasks=0,19&rounding=${rounding}&rounding_minutes=5`, TODAY);
    assert.deepEqual(parseFilters(filtersToQuery(f), TODAY), f);
    for (const kind of ['summary', 'search', 'weekly']) {
      const body = buildBody(f, kind);
      assert.deepEqual(body.task_ids, [null, 19]);
      assert.equal(body.rounding, Number(rounding));
      assert.equal(body.rounding_minutes, 5);
      const restored = filtersFromParams(paramsFromFilters(f, kind), kind, TODAY);
      assert.deepEqual(restored.tasks, [0, 19]);
      assert.equal(restored.rounding, rounding);
      assert.equal(restored.roundingMinutes, 5);
    }
  }
  assert.equal(parseFilters('rounding=99&rounding_minutes=0', TODAY).rounding, '');
  assert.equal(parseFilters('rounding=0&rounding_minutes=-5', TODAY).roundingMinutes, 15);
  assert.equal('rounding' in buildBody(emptyFilters(TODAY), 'summary'), false);
});

test('weekly breakdown and seconds/decimal formats survive reload and saved reports', () => {
  for (const weeklyGroup of ['users', 'projects']) for (const weeklySub of ['', weeklyGroup === 'users' ? 'projects' : 'users']) {
    const f = { ...emptyFilters(TODAY), weeklyGroup, weeklySub, duration: 'decimal' };
    assert.deepEqual(parseFilters(filtersToQuery(f), TODAY), f);
    const body = buildBody(f, 'weekly');
    assert.equal(body.grouping, weeklyGroup); assert.equal(body.sub_grouping, weeklySub);
    assert.equal(body.duration_format, 'decimal');
    const back = filtersFromParams(paramsFromFilters(f, 'weekly'), 'weekly', TODAY);
    assert.equal(back.weeklyGroup, weeklyGroup); assert.equal(back.weeklySub, weeklySub); assert.equal(back.duration, 'decimal');
  }
  assert.equal(emptyFilters(TODAY).duration, 'improved');
  assert.equal(parseFilters('weekly_group=tasks&weekly_sub=evil&duration=nope', TODAY).weeklyGroup, 'users');
});


test('billable stack series preserves total time and zero days across daily and monthly ranges', () => {
  const rows = [
    { billable: true, time_entries: [{ start: '2026-09-14T09:00:00+02:00', seconds: 61 }] },
    { billable: false, time_entries: [{ start: '2026-09-14T10:00:00+02:00', seconds: 29 }, { start: '2026-09-16T10:00:00+02:00', seconds: 100 }] },
  ];
  const series = billableSeries(rows, '2026-09-14', '2026-09-20');
  assert.deepEqual(series.map((s) => [s.seconds, s.billableSeconds]), [[90, 61], [0, 0], [100, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
  const monthly = billableSeries(rows, '2026-08-01', '2026-10-31');
  assert.deepEqual(monthly.map((s) => [s.seconds, s.billableSeconds]), [[0, 0], [190, 61], [0, 0]]);
});

test('report editing permits owner/admin and selects distinct stored IDs from grouped rows', () => {
  const row = { user_id: 17, time_entries: [{ id: 100 }, { id: 101 }, { id: 100 }, { id: -1 }] };
  assert.deepEqual(editableReportIds(row, { userId: 17 }), [100, 101]);
  assert.deepEqual(editableReportIds(row, { userId: 18 }), []);
  assert.deepEqual(editableReportIds(row, { userId: 18, admin: true }), [100, 101]);
  assert.deepEqual(editableReportIds({ user_id: 17 }, { userId: 17 }), []);
});

test('advanced rules carry through tab URLs, request bodies and saved reports', () => {
  const advanced = { match: 'any', rules: [
    { field: 'description', op: 'not_contains', value: 'Roadmap & review' },
    { field: 'tasks', op: 'is', value: 0 },
    { field: 'billable', op: 'is', value: false },
  ] };
  const f = { ...emptyFilters(TODAY), advanced, stack: 'clients' };
  const urlState = parseFilters(filtersToQuery(f), TODAY);
  assert.deepEqual(urlState.advanced, advanced);
  assert.equal(urlState.stack, 'clients');
  for (const kind of ['summary', 'search', 'weekly']) {
    assert.deepEqual(buildBody(urlState, kind).advanced_filters, advanced);
    const params = paramsFromFilters(urlState, kind, { relative: true });
    const restored = filtersFromParams(params, kind, TODAY);
    assert.deepEqual(restored.advanced, advanced);
    if (kind === 'summary') assert.equal(restored.stack, 'clients');
  }
});

test('category stacks share time buckets and group the tail without dropping duration', () => {
  const input = {
    '2026-08-01': [{ id: 1, seconds: 20 }, { id: null, seconds: 11 }],
    '2026-08-02': [{ id: 2, seconds: 13 }],
    '2026-09-01': [{ id: 1, seconds: 5 }, { id: 3, seconds: 2 }],
  };
  const byDay = Object.fromEntries(Object.entries(input).map(([day, segments]) => [day, segments.reduce((sum, s) => sum + s.seconds, 0)]));
  const monthly = bucketSeries(byDay, '2026-08-01', '2026-10-31');
  const result = stackSeries(input, monthly, 2);
  assert.deepEqual(result.ids, [1, 2, 'other']);
  assert.deepEqual(result.buckets, [[20, 13, 11], [5, 0, 2], [0, 0, 0]]);
  assert.deepEqual(result.buckets.map((segments) => segments.reduce((a, b) => a + b, 0)), monthly.map((bucket) => bucket.seconds));
});

test('invalid advanced filter state is discarded from links and stored report parameters', () => {
  const bad = [
    { match: 'all', rules: [] },
    { match: 'neither', rules: [{ field: 'billable', op: 'is', value: true }] },
    { match: 'any', rules: [null] },
    { match: 'all', rules: [{ field: 'projects', op: 'is', value: '5' }] },
    { match: 'all', rules: [{ field: 'description', op: 'contains', value: ' ' }] },
    { match: 'all', rules: [{ field: 'billable', op: 'is', value: true }] },
  ];
  bad.at(-1).rules = Array(21).fill(bad.at(-1).rules[0]);
  for (const config of bad) {
    const linked = parseFilters(new URLSearchParams({ advanced: JSON.stringify(config) }), TODAY);
    const saved = filtersFromParams({ advanced_filters: config }, 'weekly', TODAY);
    for (const f of [linked, saved]) {
      assert.equal(f.advanced, null);
      assert.equal(buildBody(f, 'weekly').advanced_filters, undefined);
      assert.equal(new URLSearchParams(filtersToQuery(f)).has('advanced'), false);
    }
  }
});

test('legacy relative weekly presets use the week containing the period start', () => {
  const f = filtersFromParams({ period: 'this_month' }, 'weekly', '2026-11-01', 0);
  assert.equal(buildBody(f, 'weekly', { firstDow: 0 }).start_date, '2026-11-01');
  assert.equal(buildBody(f, 'weekly', { firstDow: 0 }).end_date, '2026-11-07');
});

test('legacy chart display settings resolve to total time while stored filters retain their effect', () => {
  const f = parseFilters('billable=yes&slice=billable&stack=billable', TODAY);
  assert.equal(f.stack, 'none');
  assert.equal(f.slice, '');
  assert.equal(f.billable, 'yes');
  assert.equal(buildBody(f, 'summary').billable, true);
  assert.equal(new URLSearchParams(filtersToQuery(f)).has('stack'), false);

  const saved = filtersFromParams({ billable: false, slice_by: 'billable', stack: 'billable' }, 'summary', TODAY);
  assert.equal(saved.stack, 'none');
  assert.equal(saved.slice, '');
  assert.equal(buildBody(saved, 'summary').billable, false);
});
