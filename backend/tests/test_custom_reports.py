"""Custom report storage, chart isolation and access control."""
import csv
import io

from app.seed import WID

BASE = f"/tt/v1/workspaces/{WID}/custom_reports"


def config(**overrides):
    value = {"name": "Growth Marketing by client: last week", "description": "Team hours by project and member",
             "team_visible": False, "charts": [
                 {"id": "total", "title": "This week total", "type": "total", "period": "this_week",
                  "grouping": "projects", "sub_grouping": "users", "filters": {}},
                 {"id": "pivot", "title": "Last week by member", "type": "pivot", "period": "custom",
                  "start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "projects",
                  "sub_grouping": "users", "filters": {"user_ids": [13100001, 12100001]}}]}
    return {**value, **overrides}


def test_custom_report_persists_charts_and_runs_independent_periods(client, admin):
    created = client.post(BASE, headers=admin, json=config())
    assert created.status_code == 200, created.text
    report = created.json()
    assert report["kind"] == "custom" and report["charts"][1]["filters"]["user_ids"] == [13100001, 12100001]
    assert report["id"] in [r["id"] for r in client.get(f"/tt/v1/workspaces/{WID}/saved_reports", headers=admin).json()]
    run = client.get(f"{BASE}/{report['id']}/run", headers=admin)
    assert run.status_code == 200, run.text
    total, pivot = run.json()["charts"]
    assert total["chart"]["period"] == "this_week"
    assert pivot["start_date"] == "2026-09-14" and pivot["end_date"] == "2026-09-20"
    assert sum(s["seconds"] for g in pivot["data"]["groups"] for s in g["sub_groups"]) == 40 * 3600
    assert all("rates" not in s for g in pivot["data"]["groups"] for s in g["sub_groups"])
    exported = client.get(f"{BASE}/{report['id']}/charts/pivot/export", headers=admin, params={"format": "csv"})
    assert exported.status_code == 200
    rows = list(csv.reader(io.StringIO(exported.text.lstrip("\ufeff"))))
    assert rows[0][-1] == "Duration (seconds)" and "rate" not in exported.text.lower()


def test_custom_report_owner_visibility_update_and_workspace_isolation(client, admin, member):
    report = client.post(BASE, headers=admin, json=config()).json()
    rid = report["id"]
    assert client.get(BASE, headers=member).json() == []
    assert client.get(f"{BASE}/{rid}", headers=member).status_code == 404
    assert client.put(f"{BASE}/{rid}", headers=member, json=config()).status_code == 404
    assert client.post(f"{BASE}/{rid}/share", headers=member, json={}).status_code == 404
    assert client.get(f"{BASE}/{rid}/charts/pivot/export", headers=member).status_code == 404
    assert client.get(f"/tt/v1/workspaces/{WID + 1}/custom_reports/{rid}", headers=admin).status_code == 403
    changed = client.put(f"{BASE}/{rid}", headers=admin, json=config(name="Shared dashboard", team_visible=True)).json()
    assert changed["name"] == "Shared dashboard"
    member_result = client.get(f"{BASE}/{rid}/run", headers=member)
    assert member_result.status_code == 200
    member_pivot = member_result.json()["charts"][1]["data"]["groups"]
    assert sum(sub["seconds"] for group in member_pivot for sub in group["sub_groups"]) == 20 * 3600
    member_export = client.get(f"{BASE}/{rid}/charts/pivot/export", headers=member, params={"format": "csv"})
    assert member_export.status_code == 200
    assert "Ira India" not in member_export.text
    assert client.delete(f"{BASE}/{rid}", headers=member).status_code == 404
    assert client.delete(f"{BASE}/{rid}", headers=admin).status_code == 200
    assert client.get(f"{BASE}/{rid}", headers=admin).status_code == 404


def test_custom_public_share_and_invalid_chart_rejection(client, admin, member):
    bad = config(charts=[{**config()["charts"][1], "sub_grouping": "projects"}])
    assert client.post(BASE, headers=admin, json=bad).status_code == 400
    report = client.post(BASE, headers=admin, json=config()).json()
    rid = report["id"]
    token = client.post(f"{BASE}/{rid}/share", headers=admin, json={}).json()["share_token"]
    shared = client.get(f"/tt/v1/shared/custom/{token}")
    assert shared.status_code == 200 and shared.json()["id"] == rid
    assert "hourly_rate" not in shared.text and '"rates"' not in shared.text
    visible = client.put(f"{BASE}/{rid}", headers=admin, json=config(team_visible=True)).json()
    assert visible["share_token"] == token
    assert client.get(f"{BASE}/{rid}", headers=admin).json()["share_token"] == token
    assert client.get(f"{BASE}/{rid}", headers=member).json()["share_token"] is None
    assert next(r for r in client.get(BASE, headers=member).json() if r["id"] == rid)["share_token"] is None
    client.post(f"{BASE}/{rid}/share", headers=admin, json={"enabled": False})
    assert client.get(f"/tt/v1/shared/custom/{token}").status_code == 404


def test_entries_and_weekday_charts_match_source_dashboard_shapes(client, admin):
    body = config(charts=[
        {"id": "entries", "title": "All Time Entries", "type": "entries", "period": "custom",
         "start_date": "2026-09-14", "end_date": "2026-09-20", "order_dir": "desc", "filters": {}},
        {"id": "weekday", "title": "Worked Hours per Weekday", "type": "bar", "period": "custom",
         "start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "weekday", "filters": {}}])
    report = client.post(BASE, headers=admin, json=body).json()
    result = client.get(f"{BASE}/{report['id']}/run", headers=admin).json()["charts"]
    entries = result[0]["data"]
    assert len(entries) == 20
    assert entries[0]["start"] > entries[-1]["start"]
    assert entries[0]["user"] and "hourly_rate" not in str(entries[0])
    weekdays = result[1]["data"]["groups"]
    assert [g["id"] for g in weekdays] == [0, 1, 2, 3, 4]
    assert [g["sub_groups"][0]["seconds"] for g in weekdays] == [10 * 3600] * 5
    csv_response = client.get(f"{BASE}/{report['id']}/charts/entries/export", headers=admin)
    assert csv_response.status_code == 200 and "Duration (seconds)" in csv_response.text


def test_run_filters_intersect_saved_chart_filters_and_exports(client, admin):
    body = config(charts=[{"id": "project", "title": "Acme time", "type": "table", "period": "custom",
                           "start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "projects",
                           "sub_grouping": "users", "filters": {"project_ids": [150000409], "user_ids": [13100001]}}])
    report = client.post(BASE, headers=admin, json=body).json()
    url = f"{BASE}/{report['id']}/run"
    match = client.get(url, headers=admin, params={"project_ids": "150000409", "client_ids": "70000001"}).json()
    assert sum(s["seconds"] for g in match["charts"][0]["data"]["groups"] for s in g["sub_groups"]) == 15 * 3600
    outside = client.get(url, headers=admin, params={"project_ids": "150000421"}).json()
    assert outside["charts"][0]["data"]["groups"] == []
    export = client.get(f"{BASE}/{report['id']}/charts/project/export", headers=admin,
                        params={"format": "csv", "project_ids": "150000421"})
    assert export.status_code == 200 and len(list(csv.reader(io.StringIO(export.text.lstrip("\ufeff"))))) == 1
    persisted = client.get(f"{BASE}/{report['id']}", headers=admin).json()
    assert persisted["charts"][0]["filters"]["project_ids"] == [150000409]


def test_total_card_uses_distinct_tracked_days_and_billable_duration(client, admin):
    body = config(charts=[{"id": "total", "title": "Totals", "type": "total", "period": "custom",
                           "start_date": "2026-09-14", "end_date": "2026-09-20", "filters": {}}])
    report = client.post(BASE, headers=admin, json=body).json()
    item = client.get(f"{BASE}/{report['id']}/run", headers=admin).json()["charts"][0]
    assert item["stats"] == {"total_seconds": 50 * 3600, "billable_seconds": 35 * 3600,
                             "active_days": 5, "average_daily_seconds": 10 * 3600}
    assert "hourly_rate" not in str(item) and "amount" not in str(item)


def test_grouped_table_order_and_weekday_subgroup_validation(client, admin):
    base = {"title": "Project by member", "type": "table", "period": "custom", "start_date": "2026-09-14",
            "end_date": "2026-09-20", "grouping": "projects", "sub_grouping": "users", "filters": {}}
    invalid = client.post(BASE, headers=admin, json=config(charts=[{**base, "id": "bad", "sub_grouping": "weekday"}]))
    assert invalid.status_code == 400
    report = client.post(BASE, headers=admin, json=config(charts=[
        {**base, "id": "ascending", "order_by": "duration", "order_dir": "asc"},
        {**base, "id": "descending", "order_by": "duration", "order_dir": "desc"},
    ])).json()
    charts = client.get(f"{BASE}/{report['id']}/run", headers=admin).json()["charts"]
    asc, desc = [chart["data"]["groups"] for chart in charts]
    assert sum(s["seconds"] for s in asc[0]["sub_groups"]) == 5 * 3600
    assert sum(s["seconds"] for s in desc[0]["sub_groups"]) == 35 * 3600
    assert [s["seconds"] for s in desc[0]["sub_groups"]] == [20 * 3600, 15 * 3600]
    rows = list(csv.reader(io.StringIO(client.get(f"{BASE}/{report['id']}/charts/descending/export", headers=admin).text.lstrip("\ufeff"))))
    assert rows[1][:2] == ["Acme Apps", "Ira India"]
    assert rows[2][:2] == ["Acme Apps", "Max Member"]
