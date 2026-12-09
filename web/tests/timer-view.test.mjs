import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PREFS, TIMER_VIEWS, resolveTimerView, canCreateProjects } from '../js/state.js';

test('a configured Timer view opens when the URL has no view', () => {
  for (const [view] of TIMER_VIEWS) {
    const last = view === 'list' ? 'week' : 'list';
    assert.equal(resolveTimerView(null, view, last), view);
  }
});

test('a Timer URL with a view overrides the configured opening view', () => {
  assert.equal(resolveTimerView('day', 'week', 'timesheet'), 'day');
  assert.equal(resolveTimerView('invalid', 'week', 'timesheet'), 'list');
});

test('remembered, missing, and invalid preferences use the last view or List', () => {
  for (const choice of [DEFAULT_PREFS.default_timer_view, undefined, 'invalid', ['day']]) {
    assert.equal(resolveTimerView(null, choice, 'timesheet'), 'timesheet');
    assert.equal(resolveTimerView(null, choice, null), 'list');
    assert.equal(resolveTimerView(null, choice, 'invalid'), 'list');
  }
});

test('project creation follows workspace policy and excludes guests', () => {
  assert.equal(canCreateProjects({ admin: true, only_admins_may_create_projects: true }, false), true);
  assert.equal(canCreateProjects({ admin: false, only_admins_may_create_projects: false }, false), true);
  assert.equal(canCreateProjects({ admin: false, only_admins_may_create_projects: true }, false), false);
  assert.equal(canCreateProjects({ admin: false }, false), false);
  assert.equal(canCreateProjects({ admin: false, only_admins_may_create_projects: false }, true), false);
});
