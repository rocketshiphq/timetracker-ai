"""Tenant boundaries and scanner regressions through the real server and memory DB."""
import csv
import io

import pytest

from app import events
from app.seed import WID, ORG

ACME = 150000409
SECRET = 200000454
OTHER = 9876
FOREIGN_PID = 9877
FOREIGN_TASK = 9878
MEMBER = 13100001


@pytest.fixture
def tenants(client, store):
    store.put('organizations', {'id': OTHER, 'name': 'Other organization'})
    store.put('workspaces', {'id': OTHER, 'organization_id': OTHER})
    store.put('users', {'id': OTHER, 'fullname': 'Foreign member', 'active': True})
    store.put('workspace_users', {'id': OTHER, 'wid': OTHER, 'uid': OTHER, 'active': True, 'admin': True})
    store.put('projects', {'id': FOREIGN_PID, 'workspace_id': OTHER, 'name': 'Foreign project', 'active': True})
    store.put('tasks', {'id': FOREIGN_TASK, 'workspace_id': OTHER, 'project_id': FOREIGN_PID, 'name': 'Foreign task'})
    store.put('tasks', {'id': SECRET, 'workspace_id': WID, 'project_id': SECRET, 'name': 'Private task'})
    return store


@pytest.mark.parametrize('method,path,body', [
    ('get', f'/api/v9/workspaces/{WID}/projects/{FOREIGN_PID}/tasks', None),
    ('put', f'/api/v9/workspaces/{OTHER}/projects/{FOREIGN_PID}/tasks/{FOREIGN_TASK}', {'name': 'stolen'}),
    ('post', f'/api/v9/workspaces/{WID}/projects/{FOREIGN_PID}/tasks', {'name': 'planted'}),
    ('put', f'/api/v9/workspaces/{WID}/projects/{ACME}/tasks/{FOREIGN_TASK}', {'name': 'stolen'}),
    ('get', f'/api/v9/organizations/{OTHER}', None),
    ('put', '/api/v9/me', {'default_workspace_id': OTHER}),
    ('post', f'/api/v9/workspaces/{WID}/project_users', {'project_id': FOREIGN_PID, 'user_id': MEMBER}),
    ('post', f'/api/v9/workspaces/{WID}/project_users', {'project_id': ACME, 'user_id': OTHER}),
    ('post', f'/api/v9/workspaces/{WID}/projects', {'name': 'Copy', 'template_id': FOREIGN_PID}),
    ('post', f'/api/v9/workspaces/{WID}/projects', {'name': 'Linked', 'client_id': OTHER}),
])
def test_foreign_ids_never_authorize_access(client, tenants, admin, method, path, body):
    before = tenants.list('tasks')
    response = client.request(method, path, headers=admin, **({'json': body} if body is not None else {}))
    assert response.status_code in (400, 403, 404), response.text
    assert tenants.list('tasks') == before


def test_tasks_respect_project_visibility_and_allow_collaboration(client, tenants, admin, member):
    prefix = f'/api/v9/workspaces/{WID}'
    for path in (f'{prefix}/projects/{SECRET}/tasks', f'/tt/v1/workspaces/{WID}/projects/{SECRET}/dashboard'):
        assert client.get(path, headers=member).status_code in (403, 404)
    for path in (f'{prefix}/tasks', '/api/v9/me/tasks'):
        assert SECRET not in [t['id'] for t in (lambda d: d['data'] if isinstance(d, dict) else d)(client.get(path, headers=member).json())]
    task = client.post(f'{prefix}/projects/{ACME}/tasks', headers=member, json={'name': 'Shared task'}).json()
    assert task['name'] == 'Shared task'
    assert client.put(f"{prefix}/projects/{ACME}/tasks/{task['id']}", headers=member, json={'name': 'Edited'}).status_code == 200
    assert client.get(f'{prefix}/projects/{SECRET}/tasks', headers=admin).status_code == 200


def test_project_aggregates_follow_team_visibility(client, tenants, member, admin):
    prefix = f'/api/v9/workspaces/{WID}'
    dashboard = client.get(f'/tt/v1/workspaces/{WID}/projects/{ACME}/dashboard', headers=member).json()
    assert dashboard['tracked_hours'] == 15
    assert {u['user_id'] for u in dashboard['by_user']} == {MEMBER}
    detail = client.get(f'{prefix}/projects/{ACME}', headers=member).json()
    listing = client.get(f'{prefix}/projects?with_actual=true', headers=member).json()
    assert detail['actual_seconds'] == next(p['actual_seconds'] for p in listing if p['id'] == ACME) == 15 * 3600
    flags = client.get(f'/tt/v1/workspaces/{WID}/insights/anomalies?start_date=2026-09-14&end_date=2026-09-20', headers=member).json()
    assert not any(f['kind'] == 'budget_burn' and f.get('project_id') == ACME for f in flags)
    ws = tenants.get('workspaces', WID)
    ws['only_admins_see_team_dashboard'] = False
    tenants.put('workspaces', ws)
    assert client.get(f'/tt/v1/workspaces/{WID}/projects/{ACME}/dashboard', headers=member).json()['tracked_hours'] == 35
    assert client.get(f'/tt/v1/workspaces/{WID}/projects/{ACME}/dashboard', headers=admin).json()['tracked_hours'] == 35


def test_template_and_nested_ids_stay_in_authorized_workspace(client, tenants, admin, member):
    prefix = f'/api/v9/workspaces/{WID}'
    p = client.post(f'{prefix}/projects', headers=admin, json={'name': 'Authorized copy', 'template_id': ACME}).json()
    tasks = client.get(f"{prefix}/projects/{p['id']}/tasks", headers=member).json()
    assert tasks[0]['workspace_id'] == WID and tasks[0]['project_id'] == p['id']
    assert client.put(f"{prefix}/projects/{p['id']}/tasks/19000001", headers=member, json={'name': 'Wrong parent'}).status_code in (400, 404)
    entry = {'start': '2026-09-22T09:00:00Z', 'duration': 60, 'project_id': ACME}
    for bad in ({'task_id': FOREIGN_TASK}, {'task_id': SECRET}, {'tag_ids': [OTHER]}, {'shared_with_user_ids': [OTHER]}):
        assert client.post(f'{prefix}/time_entries', headers=member, json={**entry, **bad}).status_code in (400, 403, 404)


def test_invitation_and_webhook_must_belong_to_authorized_workspace(client, tenants, admin, monkeypatch):
    tenants.put('invitations', {'id': OTHER, 'status': 'pending', 'workspaces': [{'workspace_id': OTHER}]})
    assert client.delete(f'/tt/v1/workspaces/{WID}/invitations/{OTHER}', headers=admin).status_code == 404
    assert tenants.get('invitations', OTHER)['status'] == 'pending'
    tenants.put('invitations', {'id': ACME, 'status': 'pending', 'workspaces': [{'workspace_id': WID}, {'workspace_id': OTHER}]})
    assert client.delete(f'/tt/v1/workspaces/{WID}/invitations/{ACME}', headers=admin).status_code in (403, 404)
    tenants.put('webhooks', {'id': OTHER, 'workspace_id': OTHER})
    sent = []
    monkeypatch.setattr(events, 'deliver', lambda *args: sent.append(args) or 200)
    assert client.post(f'/webhooks/api/v1/ping/{WID}/{OTHER}', headers=admin).status_code == 404
    assert not sent
    tenants.put('webhooks', {'id': ACME, 'workspace_id': WID})
    assert client.post(f'/webhooks/api/v1/ping/{WID}/{ACME}', headers=admin).status_code == 200
    assert len(sent) == 1
    assert client.get(f'/api/v9/organizations/{ORG}', headers=admin).status_code == 200


@pytest.mark.parametrize('text', ['=1+1', '+SUM(1)', '-1+2', '@SUM(1)', '\t=1+1', '\r=1+1', '  =1+1'])
def test_spreadsheet_exports_never_execute_user_text(text):
    from openpyxl import load_workbook
    from app import reports
    raw = reports.to_csv(['Name'], [[text], [12]])
    assert list(csv.reader(io.StringIO(raw.decode('utf-8-sig'))))[1][0].startswith("'")
    wb = load_workbook(io.BytesIO(reports.to_xlsx(['Name'], [[text], [12]])))
    assert wb.active['A2'].data_type == 's' and wb.active['A2'].value == text.replace('\r', '\n')
    assert wb.active['A3'].value == 12


@pytest.mark.parametrize('url', ['https://127.0.0.1/feed', 'https://169.254.169.254/latest', 'https://[::1]/feed', 'https://10.0.0.1/hook', 'http://public.test/feed', 'https://user:password@public.test/feed'])
def test_calendar_and_webhook_reject_unsafe_destinations(client, admin, member, monkeypatch, url):
    import socket
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *args, **kwargs: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.0.0.1', 443))])
    assert client.post('/api/v9/me/preferences', headers=member, json={'calendar_ics_urls': [url]}).status_code == 400
    assert client.post(f'/webhooks/api/v1/subscriptions/{WID}', headers=admin, json={'url_callback': url}).status_code == 400


def test_outbound_transport_pins_public_dns_and_never_follows_redirects(monkeypatch):
    import socket
    import urllib3
    from app import outbound
    calls = []
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *args, **kwargs: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))])
    class Reply:
        status = 200
        headers = {}
        def read(self, size): return b'feed'
        def close(self): pass
        def release_conn(self): pass
    class Pool:
        def __init__(self, host, **kwargs): calls.append(('connect', host, kwargs))
        def urlopen(self, method, path, **kwargs):
            calls.append(('request', method, path, kwargs))
            return Reply()
        def close(self): pass
    monkeypatch.setattr(urllib3, 'HTTPSConnectionPool', Pool)
    assert outbound.request('GET', 'https://public.test/feed?private=1')[1] == b'feed'
    assert calls[0][1] == '93.184.216.34'
    assert calls[0][2]['server_hostname'] == calls[0][2]['assert_hostname'] == 'public.test'
    assert calls[1][3]['redirect'] is False and calls[1][3]['retries'] is False
    Reply.status = 302
    with pytest.raises(ValueError): outbound.request('GET', 'https://public.test/feed')
    Reply.status = 200
    Reply.read = lambda self, size: b'x' * size
    with pytest.raises(ValueError): outbound.request('GET', 'https://public.test/feed')


def test_stored_unsafe_calendar_and_webhook_are_blocked_at_delivery(client, store, member, monkeypatch):
    import requests
    from app.tt_api import _calendar_events_for
    from app.timeutil import now
    calls = []
    monkeypatch.setattr(requests, 'get', lambda *a, **k: calls.append(a))
    monkeypatch.setattr(requests, 'post', lambda *a, **k: calls.append(a))
    store.put('preferences', {'id': MEMBER, 'values': {'calendar_ics_urls': ['https://127.0.0.1/feed']}})
    with pytest.raises(ValueError): _calendar_events_for(store, store.get('users', MEMBER), now(), now())
    assert events.deliver(store, {'id': 1, 'workspace_id': WID, 'url_callback': 'https://127.0.0.1/hook'}, {}) is None
    assert not calls


def test_profitability_privacy_blocks_overlapping_window_differencing_in_all_exports(client, store, admin, rate_visibility):
    from app import profitability
    from app.config import settings
    from openpyxl import load_workbook
    rate_visibility(True)
    # Three day-one contributors plus an extra one-person day; both overlapping
    # windows passed the former threshold, revealing the extra person's rates.
    base = next(e for e in store.list('time_entries') if e['user_id'] == MEMBER)
    for old in store.list('time_entries'): store.delete('time_entries', old['id'])
    for i, uid in enumerate([4100001, MEMBER, 12100001, MEMBER]):
        start = base['start_ts'] + (86400 if i == 3 else 0)
        store.put('time_entries', {**base, 'id': i + 1, 'user_id': uid, 'duration': 3600, 'start_ts': start, 'stop_ts': start + 3600})
    for end in ['2026-09-14', '2026-09-15']:
        body = {'start_date': '2026-09-14', 'end_date': end}
        report = client.post(f'/tt/v1/workspaces/{WID}/profitability/report', headers=admin, json=body).json()
        assert report['rows'][0]['revenue'] is None
        assert report['rows'][0]['labor_cost'] is None
        assert report['rows'][0]['profit'] is None
        assert report['rows'][0]['margin_pct'] is None
        assert report['totals_by_currency'] == {}
        user = store.get('users', 4100001)
        head, rows = profitability.table(profitability.run(store, WID, user, body))
        assert rows[0][4:8] == ['', '', '', '']  # Shared by PDF, CSV and XLSX routes.
        csv_data = client.post(f'/tt/v1/workspaces/{WID}/profitability/report.csv', headers=admin, json=body)
        assert list(csv.reader(io.StringIO(csv_data.text)))[1][4:8] == ['', '', '', '']
        xlsx = client.post(f'/tt/v1/workspaces/{WID}/profitability/report.xlsx', headers=admin, json=body)
        cells = list(load_workbook(io.BytesIO(xlsx.content)).active.values)[1]
        assert cells[4:8] == (None, None, None, None)
        assert client.post(f'/tt/v1/workspaces/{WID}/profitability/report.pdf', headers=admin, json=body).content.startswith(b'%PDF')
    rate_visibility(False)
    amounts = []
    for end in ['2026-09-14', '2026-09-15']:
        result = client.post(f'/tt/v1/workspaces/{WID}/profitability/report', headers=admin,
                             json={'start_date': '2026-09-14', 'end_date': end}).json()
        amounts.append(result['rows'][0]['revenue'])
    assert amounts[1] - amounts[0] == 95


def test_team_queries_never_include_members_other_workspaces(client, tenants, admin):
    from app import insights
    from app.timeutil import now, ts
    tenants.put('workspace_users', {'id': FOREIGN_TASK, 'wid': OTHER, 'uid': MEMBER, 'active': True})
    base = next(e for e in tenants.list('time_entries') if e['user_id'] == MEMBER)
    # Same legitimate person tracks elsewhere too: authorized team reads must
    # neither add that time nor expose the other organization's people.
    tenants.put('time_entries', {**base, 'id': OTHER, 'workspace_id': OTHER, 'duration': 900000})
    body = {'start_date': '2026-09-14', 'user_id': MEMBER}
    sheet = client.post(f'/tt/v1/workspaces/{WID}/timesheets', headers=admin, json=body).json()
    assert sheet['tracked_seconds'] == 20 * 3600
    context = insights.run_tool(tenants, WID, tenants.get('users', 4100001), 'find', {'kind': 'person', 'name': 'Foreign'})
    assert context == []
    # Team reminders use their authorized workspace even when a member belongs
    # to another one, including today and alert totals.
    today = ts(now()) - 120
    tenants.put('time_entries', {**base, 'id': ACME, 'start_ts': today, 'stop_ts': today + 60, 'duration': 60})
    tenants.put('time_entries', {**base, 'id': SECRET, 'workspace_id': OTHER, 'start_ts': today, 'stop_ts': today + 3600, 'duration': 3600})
    reminders = client.get(f'/tt/v1/workspaces/{WID}/reminders/team', headers=admin).json()
    assert next(r for r in reminders if r['user_id'] == MEMBER)['today_hours'] == round(60 / 3600, 2)
    assert client.post(f'/tt/v1/workspaces/{WID}/timesheets', headers=admin,
                       json={'start_date': '2026-09-14', 'user_id': OTHER}).status_code in (400, 403, 404)


def test_revoked_membership_blocks_existing_entry_and_service_writes(client, tenants, member):
    from app import domain
    user = tenants.get('users', MEMBER)
    entry = next(e for e in tenants.list('time_entries') if e['user_id'] == MEMBER)
    m = tenants.get('workspace_users', 22000001)
    m['inactive'] = True
    tenants.put('workspace_users', m)
    paths = [f'/api/v9/me/time_entries/{entry["id"]}', '/api/v9/me/time_entries?since=1', '/api/v9/me/favorites']
    for path in paths:
        r = client.get(path, headers=member)
        assert r.status_code in (403, 404) or not r.json()
    with pytest.raises(domain.ApiError):
        domain.simple_update(tenants, 'tasks', WID, user, 19000001, {'name': 'No access'}, ('name',), admin_only=False)
    with pytest.raises(domain.ApiError):
        domain.get_entry(tenants, WID, user, entry['id'])


@pytest.mark.parametrize('address', ['127.0.0.1', '10.0.0.1', '169.254.169.254', '224.0.0.1', '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::'])
def test_public_host_with_nonpublic_dns_answer_is_rejected(monkeypatch, address):
    import socket
    from app import outbound
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443)), (socket.AF_INET6, socket.SOCK_STREAM, 6, '', (address, 443))])
    with pytest.raises(ValueError): outbound.validate_url('https://public.test/feed')


def test_calendar_public_feed_and_webhook_updates_use_safe_transport(client, store, admin, member, monkeypatch):
    import socket
    from app import outbound, tt_api
    from app.timeutil import UTC
    from datetime import datetime
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))])
    feed = b'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:synthetic\r\nDTSTART:20260914T090000Z\r\nDTEND:20260914T100000Z\r\nSUMMARY:Public feed event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
    calls = []
    monkeypatch.setattr(outbound, 'request', lambda *a, **k: calls.append((a, k)) or (200, feed))
    assert client.post('/api/v9/me/preferences', headers=member, json={'calendar_ics_urls': ['https://public.test/feed']}).status_code == 200
    tt_api._ICS_CACHE.clear()
    result = tt_api._calendar_events_for(store, store.get('users', MEMBER), datetime(2026, 9, 14, tzinfo=UTC), datetime(2026, 9, 15, tzinfo=UTC))
    assert result[0]['title'] == 'Public feed event' and calls[0][0][0] == 'GET'
    sub = client.post(f'/webhooks/api/v1/subscriptions/{WID}', headers=admin, json={'url_callback': 'https://public.test/hook', 'enabled': False}).json()
    before = store.get('webhooks', sub['id'])
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))])
    assert client.put(f"/webhooks/api/v1/subscriptions/{WID}/{sub['id']}", headers=admin, json={'url_callback': 'https://public.test/hook2'}).status_code == 400
    assert store.get('webhooks', sub['id']) == before


def test_fixed_fee_revenue_survives_privacy_without_releasing_private_costs(client, store, admin):
    from app.profitability import run
    entry = next(e for e in store.list('time_entries') if e['user_id'] == 4100001)
    store.put('time_entries', {**entry, 'id': OTHER, 'project_id': ACME, 'billable': True})
    p = store.get('projects', ACME)
    p['fixed_fee'] = 2000
    store.put('projects', p)
    result = run(store, WID, store.get('users', 4100001), {'start_date': '2026-09-14', 'end_date': '2026-09-20'})
    row = next(r for r in result['rows'] if r['project_id'] == ACME)
    assert row['revenue'] == 2000 and row['labor_cost'] is row['profit'] is row['margin_pct'] is None
    assert result['totals_by_currency'] == {}


def test_existing_entry_metadata_cannot_follow_foreign_related_ids(client, tenants, member):
    entry = next(e for e in tenants.list('time_entries') if e['user_id'] == MEMBER)
    tenants.put('time_entries', {**entry, 'project_id': FOREIGN_PID})
    response = client.get('/api/v9/me/time_entries?start_date=2026-09-14&end_date=2026-09-20&meta=true', headers=member)
    row = next(r for r in response.json() if r['id'] == entry['id'])
    assert row['project_name'] is None


def test_reference_aliases_have_one_validated_value(client, tenants, admin):
    prefix = f'/api/v9/workspaces/{WID}'
    client_id = 70000001
    project = {'name': 'Alias normalization', 'cid': str(client_id)}
    created = client.post(f'{prefix}/projects', headers=admin, json=project)
    assert created.is_success and created.json()['client_id'] == client_id
    pid = created.json()['id']
    assert client.put(f'{prefix}/projects/{pid}', headers=admin,
                      json={'client_id': client_id, 'cid': str(client_id)}).is_success
    assert client.post(f'{prefix}/projects', headers=admin,
                       json={**project, 'name': 'Ambiguous', 'client_id': None}).status_code == 400
    assert client.put(f'{prefix}/projects/{pid}', headers=admin,
                      json={'client_id': None, 'cid': client_id}).status_code == 400
    assert tenants.get('projects', pid)['client_id'] == client_id

    task_id = 19000001
    entry = {'start': '2026-09-22T09:00:00Z', 'duration': 60, 'pid': str(ACME), 'tid': str(task_id)}
    saved = client.post(f'{prefix}/time_entries', headers=admin, json=entry)
    assert saved.is_success and saved.json()['task_id'] == task_id
    assert client.post(f'{prefix}/time_entries', headers=admin,
                       json={**entry, 'task_id': None}).status_code == 400
    assert client.put(f"{prefix}/time_entries/{saved.json()['id']}", headers=admin,
                      json={'task_id': None, 'tid': task_id}).status_code == 400
    assert tenants.get('time_entries', saved.json()['id'])['task_id'] == task_id


def test_create_entry_validates_share_before_side_effects(client, tenants, admin):
    prefix = f'/api/v9/workspaces/{WID}/time_entries'
    running = {'start': '2026-09-22T09:00:00Z', 'duration': -1}
    initial = client.post(prefix, headers=admin, json={**running, 'project_id': ACME})
    assert initial.is_success
    kinds = ('time_entries', 'tags', 'audit_log', 'entry_invitations')
    before = {kind: tenants.list(kind) for kind in kinds}
    shared = {**running, 'start': '2026-09-22T10:00:00Z', 'tags': ['New tag'], 'shared_with_user_ids': [MEMBER]}
    denied = client.post(prefix, headers=admin, json={**shared, 'project_id': SECRET})
    assert denied.status_code == 403
    assert {kind: tenants.list(kind) for kind in kinds} == before

    allowed = client.post(prefix, headers=admin, json={**shared, 'project_id': ACME})
    assert allowed.is_success
    assert tenants.get('time_entries', initial.json()['id'])['running']
    assert len(tenants.list('entry_invitations', time_entry_id=allowed.json()['id'], user_id=MEMBER)) == 1


def test_invitation_follows_current_private_project_access(client, tenants, admin, member):
    assignment = {'id': 98701, 'workspace_id': WID, 'project_id': SECRET, 'user_id': MEMBER}
    tenants.put('project_users', assignment)
    shared = client.post(f'/api/v9/workspaces/{WID}/time_entries', headers=admin, json={
        'project_id': SECRET, 'description': 'Private project entry', 'duration': 60,
        'start': '2026-09-22T09:00:00Z', 'shared_with_user_ids': [MEMBER]})
    assert shared.is_success
    url = '/tt/v1/me/entry_invitations'
    invite, = client.get(url, headers=member).json()
    assert invite['time_entry']['id'] == shared.json()['id']
    tenants.delete('project_users', assignment['id'])
    assert client.get(url, headers=member).json() == []
    before = tenants.list('time_entries', user_id=MEMBER)
    assert client.post(f"{url}/{invite['id']}/accept", headers=member).status_code == 404
    assert tenants.list('time_entries', user_id=MEMBER) == before
    assert tenants.get('entry_invitations', invite['id'])['status'] == 'pending'
    tenants.put('project_users', assignment)
    assert client.post(f"{url}/{invite['id']}/accept", headers=member).is_success


def test_membership_changes_preserve_other_workspaces_and_global_disable(client, tenants, admin, member, monkeypatch):
    from app import auth
    person = tenants.get('users', MEMBER)
    monkeypatch.setattr(auth, '_iap_email', lambda _: person['email'])
    tenants.put('workspace_users', {'id': 98701, 'wid': OTHER, 'uid': MEMBER, 'active': True})
    primary, = tenants.list('workspace_users', wid=WID, uid=MEMBER)
    url = f"/api/v9/workspaces/{WID}/workspace_users/{primary['id']}"
    assert client.put(url, headers=admin, json={'inactive': True}).is_success
    for headers in (member,):
        profile = client.get('/api/v9/me', headers=headers)
        assert profile.is_success and profile.json()['default_workspace_id'] == OTHER
        assert client.get(f'/api/v9/workspaces/{WID}', headers=headers).status_code == 403
        assert client.get(f'/api/v9/workspaces/{OTHER}', headers=headers).is_success
    assert tenants.get('users', MEMBER) == person
    assert client.put(url, headers=admin, json={'active': True}).is_success
    assert client.get(f'/api/v9/workspaces/{WID}', headers=member).is_success

    tenants.put('users', {**person, 'active': False})
    for active in (False, True):
        assert client.put(url, headers=admin, json={'active': active}).is_success
    assert tenants.get('users', MEMBER)['active'] is False
    assert client.get('/api/v9/me', headers=member).status_code == 403
    assert client.get('/api/v9/me').is_success  # verified company web sign-in restores primary membership
    assert client.get(f'/api/v9/workspaces/{OTHER}').status_code == 403
    assert client.get('/api/v9/me', headers=member).status_code == 403


def _feed_setup(client, store, member, monkeypatch, responder):
    import socket
    from app import outbound, tt_api
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))])
    monkeypatch.setattr(outbound, 'request', responder)
    tt_api._ICS_CACHE.clear()


_WEEK = {'start': '2026-09-14T00:00:00Z', 'end': '2026-09-15T00:00:00Z'}
_GOOD_FEED = (b'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ok\r\nDTSTART:20260914T090000Z\r\n'
              b'DTEND:20260914T100000Z\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')


def test_calendar_feed_failures_return_a_readable_error_instead_of_500(client, store, member, monkeypatch):
    import urllib3

    def not_found(*a, **k): raise ValueError('Integration returned a non-success response (redirects are disabled)')
    def too_big(*a, **k): raise ValueError('Integration response exceeds size limit')
    def unreachable(*a, **k): raise urllib3.exceptions.ReadTimeoutError(None, 'u', 'timed out')
    cases = [(not_found, 'Secret address in iCal format'), (too_big, 'larger than 10 MB'), (unreachable, 'could not be reached'),
             (lambda *a, **k: (200, b'<html>Sign in</html>'), 'valid iCal file')]
    for index, (responder, expected) in enumerate(cases):
        _feed_setup(client, store, member, monkeypatch, responder)
        store.put('preferences', {'id': MEMBER, 'values': {'calendar_ics_urls': [f'https://public.test/feed{index}']}})
        r = client.get('/tt/v1/calendar/events', headers=member, params=_WEEK)
        assert r.status_code == 422 and expected in r.text, (r.status_code, r.text)
        assert 'public.test' not in r.text  # the secret address is never echoed


def test_one_bad_calendar_feed_does_not_hide_the_others_and_feeds_may_exceed_2mb(client, store, member, monkeypatch):
    from app import tt_api
    seen = []

    def responder(method, url, **k):
        seen.append(k.get('max_bytes'))
        if 'bad' in url: raise ValueError('Integration returned a non-success response (redirects are disabled)')
        return 200, _GOOD_FEED
    _feed_setup(client, store, member, monkeypatch, responder)
    store.put('preferences', {'id': MEMBER, 'values': {'calendar_ics_urls': ['https://public.test/bad', 'https://public.test/good']}})
    r = client.get('/tt/v1/calendar/events', headers=member, params=_WEEK)
    assert r.status_code == 200 and [e['title'] for e in r.json()] == ['Standup']
    assert seen and all(limit == tt_api.ICS_MAX_BYTES and limit > 2 * 1024 * 1024 for limit in seen)


def test_calendar_feed_skips_all_day_and_malformed_events(client, store, member, monkeypatch):
    feed = (b'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'
            b'BEGIN:VEVENT\r\nUID:allday\r\nDTSTART;VALUE=DATE:20260914\r\nDTEND;VALUE=DATE:20260915\r\nSUMMARY:Leave\r\nEND:VEVENT\r\n'
            b'BEGIN:VEVENT\r\nUID:mixed\r\nDTSTART:20260914T110000Z\r\nDTEND;VALUE=DATE:20260915\r\nSUMMARY:Mixed\r\nEND:VEVENT\r\n'
            b'BEGIN:VEVENT\r\nUID:ok\r\nDTSTART:20260914T090000Z\r\nDTEND:20260914T100000Z\r\nSUMMARY:Standup\r\nEND:VEVENT\r\n'
            b'END:VCALENDAR\r\n')
    _feed_setup(client, store, member, monkeypatch, lambda *a, **k: (200, feed))
    store.put('preferences', {'id': MEMBER, 'values': {'calendar_ics_urls': ['https://public.test/feed']}})
    r = client.get('/tt/v1/calendar/events', headers=member, params=_WEEK)
    assert r.status_code == 200 and [e['title'] for e in r.json()] == ['Standup']


def test_chrome_extension_download_requires_a_web_workspace_member(client, member, store, tmp_path, monkeypatch):
    from dataclasses import replace
    import app.main as main
    from app.seed import WID

    archive = tmp_path / "extension.zip"
    archive.write_bytes(b"test archive")
    monkeypatch.setattr(main, "_extension_archive", archive)
    path = "/tt/v1/downloads/chrome-extension"
    monkeypatch.setattr(main, "settings", replace(main.settings, mode="api"))
    assert client.get(path, headers=member).status_code == 404
    monkeypatch.setattr(main, "settings", replace(main.settings, mode="web"))
    assert client.get(path).status_code == 403
    downloaded = client.get(path, headers=member)
    assert downloaded.status_code == 200 and downloaded.content == b"test archive"
    assert downloaded.headers["cache-control"] == "private, no-store"
    monkeypatch.setattr(main, "settings", replace(main.settings, default_workspace_id=WID + 1))
    assert client.get(path, headers=member).status_code == 403
