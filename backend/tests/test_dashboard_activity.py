from app.seed import WID
from app.timeutil import now, ts

BASE = f'/tt/v1/workspaces/{WID}'


def test_dashboard_active_participation_and_unknown_project(client, store, admin, member):
    store.put('workspace_users', {**store.get('workspace_users', 22000002), 'inactive': True})
    entry = store.get('time_entries', 4558000001)
    store.put('time_entries', {**entry, 'project_id': 999999})
    params = {'start_date': '2026-09-14', 'end_date': '2026-09-20'}
    result = client.get(BASE + '/dashboard', params=params, headers=admin).json()
    assert sum(day['billable_seconds'] for day in result['by_day']) == result['billable_seconds']
    assert result['participation'] == {'tracked': 2, 'members': 2}
    assert next(p for p in result['by_project'] if p['project_id'] == 999999)['name'] == 'Project 999999'
    assert next(p for p in result['by_project'] if p['project_id'] is None)['name'] == 'Without project'
    member_result = client.get(BASE + '/dashboard', params=params, headers=member).json()
    assert member_result['participation'] is None
    assert member_result['running'] == []


def test_team_activity_uses_active_members_and_current_workspace(client, store, admin):
    store.put('workspace_users', {**store.get('workspace_users', 22000002), 'inactive': True})
    store.put('workspace_users', {**store.get('workspace_users', 22000001), 'id': 99000})
    entry = store.get('time_entries', 4558000001)
    for eid, wid in [(99001, WID), (99002, WID + 1)]:
        store.put('time_entries', {**entry, 'id': eid, 'start_ts': ts(now()) - 60,
                                  'stop_ts': ts(now()), 'duration': 60, 'workspace_id': wid})
    store.put('time_entries', {**entry, 'id': 99003, 'workspace_id': WID + 1,
                              'start_ts': ts(now()) - 30, 'stop_ts': None, 'running': True, 'duration': -1})
    result = client.get(BASE + '/team_activity', headers=admin).json()
    assert {r['user_id'] for r in result} == {4100001, 13100001}
    assert len(result) == 2
    ada = next(r for r in result if r['user_id'] == 4100001)
    assert ada['today_seconds'] == 60
    assert ada['running'] is None


def test_live_dashboard_includes_all_running_timers_for_one_member(client, admin, member):
    start = now().isoformat()
    entries = [
        client.post(f'/api/v9/workspaces/{WID}/time_entries', headers=member,
                    json={"project_id": 150000421, 'start': start, 'duration': -1, 'description': description}).json()
        for description in ('Regular work', 'AI work')
    ]
    params = {'start_date': '2026-09-14', 'end_date': '2026-09-20'}
    dashboard = client.get(BASE + '/dashboard', params=params, headers=admin).json()
    assert [t['id'] for t in dashboard['running']] == [entries[1]['id'], entries[0]['id']]
    team = client.get(BASE + '/team_activity', headers=admin).json()
    tracker = next(row for row in team if row['user_id'] == entries[0]['user_id'])
    assert [t['id'] for t in tracker['running_timers']] == [entries[1]['id'], entries[0]['id']]
    assert tracker['running'] == tracker['running_timers'][0]


def test_team_activity_requires_allowed_role(client, member):
    response = client.get(BASE + '/team_activity', headers=member)
    assert response.status_code == 403
