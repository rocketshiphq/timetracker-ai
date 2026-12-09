"""Company rate privacy applies to admins, exports, historical records and writes."""
import csv
import io

from app.config import settings
from app.seed import WID
from app import events

W = f'/api/v9/workspaces/{WID}'
T = f'/tt/v1/workspaces/{WID}'
R = f'/reports/api/v3/workspace/{WID}'
PERIOD = {'start_date': '2026-09-14', 'end_date': '2026-09-20'}


def assert_private(value):
    if isinstance(value, list):
        for item in value:
            assert_private(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            if key in {'rate', 'labor_cost', 'default_hourly_rate', 'hourly_rate_in_cents', 'revenue_per_hour'}:
                assert item is None, (key, item)
            if key in {'view_edit_billable_rates', 'view_edit_labor_costs'}:
                assert item is False
            assert_private(item)


def test_admin_and_member_cannot_read_rates_or_audit_snapshots(client, admin, member, store):
    assert settings.hide_hourly_rates
    store.put('audit_log', {'id': 'historical-rates', 'workspace_id': WID, 'at_ts': 1,
                           'before': {'rate': 123.45, 'labor_cost': 67.89}, 'after': {'rate': 150}})
    for auth in [admin, member]:
        for path in [W, W+'/workspace_users', W+'/projects', W+'/project_users?project_ids=150000409', '/api/v9/me?with_related_data=true']:
            result = client.get(path, headers=auth)
            assert result.status_code == 200, (path, result.text)
            assert_private(result.json())
    audit = client.get(T+'/audit_log', headers=admin)
    assert audit.status_code == 200
    assert_private(audit.json())
    assert_private(events._clean({'rate': 123, 'labor_cost': 45, 'name': 'Member'}))


def test_older_forms_cannot_erase_private_rates_and_new_values_are_rejected(client, admin, store):
    before = store.get('workspace_users', 22000001)
    response = client.put(W+'/workspace_users/22000001', headers=admin,
                          json={'admin': True, 'rate': None, 'labor_cost': None})
    assert response.status_code == 200, response.text
    after = store.get('workspace_users', 22000001)
    assert after['admin'] is True
    assert (after['rate'], after['labor_cost']) == (before['rate'], before['labor_cost'])
    response = client.put(W+'/workspace_users/22000001', headers=admin, json={'rate': 10})
    assert response.status_code == 403
    assert store.get('workspace_users', 22000001)['rate'] == before['rate']


def test_entry_and_saved_exports_do_not_reveal_rates_via_amount_divided_by_hours(client, admin):
    result = client.post(R+'/search/time_entries', headers=admin, json=PERIOD)
    assert result.status_code == 200
    assert_private(result.json())
    assert result.json()
    for row in result.json():
        assert row.get('billable_amount_in_cents') is None
    result = client.post(R+'/search/time_entries.csv', headers=admin, json=PERIOD)
    rows = list(csv.DictReader(io.StringIO(result.text.lstrip('\ufeff'))))
    assert rows and all(r.get('Amount', '') == '' for r in rows)
    saved = client.post(T+'/saved_reports', headers=admin, json={'name': 'Private rates', 'kind': 'search', 'params': PERIOD}).json()
    exported = client.get(T+f"/saved_reports/{saved['id']}/run?format=csv", headers=admin)
    assert exported.status_code == 200
    assert all(r.get('Amount', '') == '' for r in csv.DictReader(io.StringIO(exported.text.lstrip('\ufeff'))))


def test_durable_rate_scrubbing_retains_ordinary_fields():
    from app.privacy import without_hourly_rates

    incoming = {"id": 10, "fixed_fee": 100, "billable": True, "default_hourly_rate": 12,
                "before": {"labor_cost": 5, "name": "Project"},
                "params": [{"hourly_rate_in_cents": 10, "project_id": 2}]}
    assert without_hourly_rates(incoming) == {
        "id": 10, "fixed_fee": 100, "billable": True,
        "before": {"name": "Project"}, "params": [{"project_id": 2}],
    }
    assert incoming["before"]["labor_cost"] == 5
