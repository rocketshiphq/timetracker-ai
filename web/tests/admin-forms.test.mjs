import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../js/admin/logic.js';

test('parseOptNumber handles blanks, commas and limits', () => {
  assert.deepEqual(L.parseOptNumber(''), { value: null });
  assert.equal(L.parseOptNumber('12,5').value, 12.5);
  assert.match(L.parseOptNumber('abc', { label: 'Rate' }).error, /Rate must be a number/);
  assert.match(L.parseOptNumber('-1').error, /at least 0/);
  assert.match(L.parseOptNumber('2.5', { integer: true }).error, /whole/);
  assert.match(L.parseOptNumber('999', { max: 24 }).error, /at most 24/);
});

test('normalizeHex', () => {
  assert.equal(L.normalizeHex('#ABC'), '#aabbcc');
  assert.equal(L.normalizeHex('0b83d9'), '#0b83d9');
  assert.equal(L.normalizeHex('#12'), null);
  assert.equal(L.normalizeHex('zzzzzz'), null);
  assert.equal(L.normalizeHex(''), null);
  assert.ok(L.PALETTE.every((c) => L.normalizeHex(c) === c));
});

test('buildProjectBody validates and builds', () => {
  const r = L.buildProjectBody({ name: '  Alpha ', client_id: '5', color: '#0B83D9', is_private: true, billable: true,
    estimated_hours: '40', rate: '95,5', fixed_fee: '', template: false, template_id: '7' }, { mode: 'create', projects: [] });
  assert.ok(r.ok);
  assert.deepEqual(r.body, { name: 'Alpha', client_id: 5, is_private: true, billable: true, estimated_hours: 40,
    fixed_fee: null, color: '#0b83d9', template: false, template_id: 7 });
  const edit = L.buildProjectBody({ name: 'A', template_id: '7' }, { mode: 'edit', editId: 1, projects: [] });
  assert.equal('template_id' in edit.body, false);
  assert.equal('client_id' in edit.body, false, 'edits leave the existing client relationship untouched');
  const bad = L.buildProjectBody({ name: '', color: 'nope', estimated_hours: 'x', rate: '-2' }, { projects: [] });
  assert.equal(bad.ok, false);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['color', 'estimated_hours', 'name']);
});

test('buildProjectBody rejects duplicate name for the same client only', () => {
  const projects = [{ id: 1, name: 'Alpha', client_id: 5 }, { id: 2, name: 'Beta', client_id: null, server_deleted_at: 'x' }];
  assert.ok(L.buildProjectBody({ name: 'alpha', client_id: '5' }, { projects }).errors.name);
  assert.ok(L.buildProjectBody({ name: 'alpha', client_id: '6' }, { projects }).ok);
  assert.ok(L.buildProjectBody({ name: 'Alpha', client_id: '5' }, { projects, editId: 1, mode: 'edit' }).ok);
  assert.ok(L.buildProjectBody({ name: 'Beta' }, { projects }).ok);
});

test('estimateProgress', () => {
  assert.equal(L.estimateProgress(5, null).hasEstimate, false);
  const a = L.estimateProgress(10, 40);
  assert.deepEqual([a.pct, a.barPct, a.over, a.remaining], [25, 25, false, 30]);
  const b = L.estimateProgress(50, 40);
  assert.deepEqual([b.pct, b.barPct, b.over, b.remaining], [125, 100, true, -10]);
});

test('filterProjects', () => {
  const ps = [{ id: 1, name: 'Alpha', active: true, client_name: 'Acme' }, { id: 2, name: 'Beta', active: false },
    { id: 3, name: 'Gone', active: true, server_deleted_at: 'x' }];
  assert.deepEqual(L.filterProjects(ps, { status: 'active' }).map((p) => p.id), [1]);
  assert.deepEqual(L.filterProjects(ps, { status: 'archived' }).map((p) => p.id), [2]);
  assert.deepEqual(L.filterProjects(ps, { status: 'both' }).map((p) => p.id), [1, 2]);
  assert.deepEqual(L.filterProjects(ps, { q: 'acme', status: 'both' }).map((p) => p.id), []);
});

test('buildMemberBody', () => {
  const r = L.buildMemberBody({ admin: true, rate: '120', labor_cost: '', active: false });
  assert.deepEqual(r.body, { role: 'admin', inactive: true });
  assert.deepEqual(L.buildMemberBody({ admin: false, rate: 'x', labor_cost: '-1', active: true }).body, { role: 'user', inactive: false });
});

test('parseEmails and invite body', () => {
  const r = L.parseEmails('A@x.com, b@y.org\nnot-an-email; a@x.com <c@z.io>');
  assert.deepEqual(r.valid, ['a@x.com', 'b@y.org', 'c@z.io']);
  assert.deepEqual(r.invalid, ['not-an-email']);
  assert.deepEqual(L.buildInviteBody(['a@x.com'], 9), { emails: ['a@x.com'], workspaces: [{ workspace_id: 9, admin: false }] });
  assert.equal(L.appLink({ web_base_url: 'https://tt.example.com/' }), 'https://tt.example.com/app/');
  assert.equal(L.appLink({}, 'http://localhost:8767'), 'http://localhost:8767/app/');
});

test('groups helpers', () => {
  const groups = [{ id: 1, name: 'A', users: [{ user_id: 5 }] }, { id: 2, name: 'B', users: [] }];
  assert.deepEqual(L.groupsForUser(groups, 5), ['A']);
  assert.deepEqual(L.groupsForUser(groups, 6), []);
  assert.equal(L.groupBody(' ', []).ok, false);
  assert.deepEqual(L.groupBody('G', ['1', 1, 2]).body, { name: 'G', users: [1, 2] });
});

test('buildWorkspaceBody', () => {
  const ok = L.buildWorkspaceBody({ name: 'RS', default_hourly_rate: '', default_currency: 'eur', report_locked_at: '2026-09-01',
    rounding: '1', rounding_minutes: '15', only_admins_see_team_dashboard: true, disable_approvals: false });
  assert.ok(ok.ok);
  assert.equal(ok.body.default_currency, 'EUR');
  assert.equal(ok.body.report_locked_at, '2026-09-01');
  assert.equal('default_hourly_rate' in ok.body, false);
  assert.equal(ok.body.rounding_minutes, 15);
  assert.equal(ok.body.only_admins_see_team_dashboard, true);
  assert.equal(ok.body.disable_approvals, false);
  const cleared = L.buildWorkspaceBody({ name: 'RS', default_currency: 'USD', report_locked_at: '', rounding: 0, rounding_minutes: '' });
  assert.equal(cleared.body.report_locked_at, null);
  const bad = L.buildWorkspaceBody({ name: '', default_currency: 'DOLLARS', report_locked_at: '2026-13-45', rounding: 3, rounding_minutes: '1.5' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['default_currency', 'name', 'report_locked_at', 'rounding', 'rounding_minutes']);
  assert.equal(L.startOfMonthKey('2026-10-22'), '2026-10-01');
});

test('approvals helpers', () => {
  assert.equal(L.weekLabel('2026-09-14', '2026-09-20'), '14 Sep - 20 Sep 2026');
  assert.equal(L.weekLabel('2026-12-28', '2027-01-03'), '28 Dec 2026 - 3 Jan 2027');
  assert.equal(L.timesheetStatus('approved').cls, 'badge-ok');
  assert.equal(L.timesheetStatus('weird').label, 'weird');
  assert.equal(L.validateReview('reject', '  ').ok, false);
  assert.equal(L.validateReview('approve', '').ok, true);
  assert.equal(L.validateReview('reject', ' fix Friday ').comment, 'fix Friday');
});

test('validateAlert mirrors server rules', () => {
  assert.ok(L.validateAlert({ threshold_hours: '8', frequency: '1' }).ok);
  assert.ok(L.validateAlert({ threshold_hours: '40', frequency: '7' }).ok);
  assert.match(L.validateAlert({ threshold_hours: '30', frequency: '1' }).errors.threshold_hours, /at most 24/);
  assert.match(L.validateAlert({ threshold_hours: '200', frequency: '7' }).errors.threshold_hours, /at most 168/);
  assert.ok(L.validateAlert({ threshold_hours: '0', frequency: '1' }).errors.threshold_hours);
  assert.ok(L.validateAlert({ threshold_hours: '', frequency: '1' }).errors.threshold_hours);
  assert.ok(L.validateAlert({ threshold_hours: '5', frequency: '3' }).errors.frequency);
  assert.deepEqual(L.validateAlert({ threshold_hours: '7.5', frequency: '1', user_ids: ['3'], group_ids: [] }).body,
    { threshold_hours: 7.5, frequency: 1, user_ids: [3], group_ids: [] });
  const d = L.describeAlert({ threshold_hours: 8, frequency: 7, user_ids: [1], group_ids: [2] }, () => 'Ann', () => 'Ops');
  assert.equal(d.rule, 'Under 8 h per week');
  assert.deepEqual(d.who, ['Ann', 'Group: Ops']);
  assert.deepEqual(L.describeAlert({ threshold_hours: 8, frequency: 1 }, String, String).who, ['Everyone']);
});

test('webhook validation and filters', () => {
  assert.ok(L.validateWebhook({ url_callback: 'https://example.com/hook', allEvents: true, enabled: true }).ok);
  assert.ok(L.validateWebhook({ url_callback: 'http://example.com', allEvents: true }).errors.url_callback);
  assert.ok(L.validateWebhook({ url_callback: '', allEvents: true }).errors.url_callback);
  assert.ok(L.validateWebhook({ url_callback: 'https://', allEvents: true }).errors.url_callback);
  const none = L.validateWebhook({ url_callback: 'https://a.io/x', allEvents: false, selected: new Set() });
  assert.ok(none.errors.event_filters);
  const some = L.validateWebhook({ url_callback: 'https://a.io/x', allEvents: false, selected: new Set(['project:created', 'tag:deleted']), enabled: false });
  assert.deepEqual(some.body.event_filters, [{ entity: 'project', action: 'created' }, { entity: 'tag', action: 'deleted' }]);
  assert.equal(some.body.enabled, false);
  assert.deepEqual(L.filtersToSelection([{ entity: '*', action: '*' }]).all, true);
  assert.deepEqual([...L.filtersToSelection([{ entity: 'tag', action: 'created' }]).selected], ['tag:created']);
  assert.deepEqual(L.describeFilters([{ entity: 'tag', action: 'created' }]), ['tag created']);
  assert.equal(L.pingLabel(200).cls, 'badge-ok');
  assert.equal(L.pingLabel(500).cls, 'badge-warn');
  assert.equal(L.pingLabel(null).cls, 'badge-danger');
  assert.equal(L.randomHex(4, () => new Uint8Array([1, 2, 255, 16])), '0102ff10');
});
