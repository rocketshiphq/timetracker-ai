"""Profitability privacy and accounting invariants."""
import csv
import io


from app.seed import WID

BASE = f"/tt/v1/workspaces/{WID}/profitability"
PERIOD = {"start_date": "2026-09-14", "end_date": "2026-09-20"}
ACME = 150000409


def _third_person(store):
    entry = next(e for e in store.list("time_entries") if e["user_id"] == 4100001)
    store.put("time_entries", {**entry, "id": store.next_id(), "project_id": ACME, "billable": True})


def test_small_cohorts_hide_money_in_json_and_csv(client, admin, member):
    report = client.post(f"{BASE}/report", headers=admin, json={**PERIOD, "grouping": "clients"}).json()
    acme = next(r for r in report["rows"] if r["name"] == "Acme Apps")
    assert acme["hours"] == 35
    assert acme["revenue"] is acme["labor_cost"] is acme["profit"] is acme["margin_pct"] is None
    assert report["totals_by_currency"] == {}
    assert report["hidden_groups_by_currency"]["USD"] > 0
    assert "revenue_per_hour" not in str(report)
    exported = client.post(f"{BASE}/report.csv", headers=admin, json=PERIOD)
    assert exported.status_code == 200
    rows = list(csv.reader(io.StringIO(exported.text)))
    assert "Revenue per hour" not in rows[0]
    assert next(r for r in rows[1:] if r[0] == "Acme Apps")[4:8] == ["", "", "", ""]
    xlsx = client.post(f"{BASE}/report.xlsx", headers=admin, json=PERIOD)
    assert xlsx.status_code == 200 and xlsx.content.startswith(b"PK")
    pdf = client.post(f"{BASE}/report.pdf", headers=admin, json=PERIOD)
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    assert client.post(f"{BASE}/report", headers=member, json=PERIOD).status_code == 403
    assert client.post(f"{BASE}/report.csv", headers=member, json=PERIOD).status_code == 403


def test_cohort_financials_fixed_fee_zero_and_client_totals(client, admin, store, rate_visibility):
    rate_visibility(False)
    _third_person(store)
    report = client.post(f"{BASE}/report", headers=admin, json=PERIOD).json()
    acme = next(r for r in report["rows"] if r["project_id"] == ACME)
    assert acme["revenue"] == 15 * 95 + 20 * 60 + 2 * 120
    assert acme["labor_cost"] == 15 * 35 + 20 * 20 + 2 * 60
    assert report["totals_by_currency"]["USD"]["revenue"] == acme["revenue"]
    project = store.get("projects", ACME)
    project["fixed_fee"] = 0
    store.put("projects", project)
    zero = client.post(f"{BASE}/report", headers=admin, json=PERIOD).json()
    assert next(r for r in zero["rows"] if r["project_id"] == ACME)["revenue"] == 0
    project["fixed_fee"] = 2000
    store.put("projects", project)
    by_client = client.post(f"{BASE}/report", headers=admin, json={**PERIOD, "grouping": "clients"}).json()
    acme_client = next(r for r in by_client["rows"] if r["name"] == "Acme Apps")
    assert acme_client["revenue"] == 2000
    assert by_client["totals_by_currency"]["USD"]["revenue"] == 2000


def test_filters_and_missing_cost_visibility(client, admin, store, rate_visibility):
    rate_visibility(False)
    _third_person(store)
    for bad in ({"grouping": "users"}, {"user_ids": [13100001]}, {"description": "Creative"},
                {"billable": True}, {"task_ids": [19000001]}, {"tag_ids": [18000001]},
                {"min_duration_seconds": 1}):
        assert client.post(f"{BASE}/report", headers=admin, json={**PERIOD, **bad}).status_code == 400
    member = next(m for m in store.list("workspace_users") if m["uid"] == 13100001)
    member["labor_cost"] = None
    store.put("workspace_users", member)
    project_member = next(m for m in store.list("project_users") if m["user_id"] == 13100001)
    project_member["labor_cost"] = None
    store.put("project_users", project_member)
    report = client.post(f"{BASE}/report", headers=admin, json={**PERIOD, "project_ids": [ACME]}).json()
    acme = report["rows"][0]
    assert acme["uncosted_hours"] == 15
    assert not acme["cost_complete"]
    assert acme["labor_cost"] == 20 * 20 + 2 * 60


def test_rounded_to_zero_entry_does_not_unlock_financials(client, admin, store, rate_visibility):
    rate_visibility(False)
    entry = next(e for e in store.list("time_entries") if e["user_id"] == 4100001)
    store.put("time_entries", {**entry, "id": store.next_id(), "project_id": ACME,
                               "billable": True, "duration": 1, "stop_ts": entry["start_ts"] + 1})
    ordinary = client.post(f"{BASE}/report", headers=admin, json=PERIOD).json()
    assert next(r for r in ordinary["rows"] if r["project_id"] == ACME)["revenue"] is not None
    rounded = client.post(f"{BASE}/report", headers=admin,
                          json={**PERIOD, "rounding": -1, "rounding_minutes": 5}).json()
    acme = next(r for r in rounded["rows"] if r["project_id"] == ACME)
    assert acme["revenue"] is None and acme["financials_hidden"]
