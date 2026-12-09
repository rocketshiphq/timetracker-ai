"""Report controls exercise the same API used by the browser, downloads and saved reports."""
import asyncio
import csv
import io
from threading import Event

import httpx
import pytest

from app import reports
from app.seed import WID

W = f"/api/v9/workspaces/{WID}"
R = f"/reports/api/v3/workspace/{WID}"
S = f"/tt/v1/workspaces/{WID}/saved_reports"
PERIOD = {"start_date": "2026-10-01", "end_date": "2026-10-07"}


def entry(client, admin, *, uid=4100001, seconds=61, task=None):
    response = client.post(f"{W}/time_entries", headers=admin, json={
        "start": "2026-10-01T09:00:00Z", "duration": seconds, "project_id": 150000409,
        "user_id": uid, "task_id": task, "billable": True, "description": "Report control test",
    })
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("rounding,total", [(1, 900), (0, 600), (-1, 300)])
def test_weekly_rounding_project_breakdown_matches_summary_search_and_download(client, admin, rounding, total):
    first = entry(client, admin, seconds=61)
    second = entry(client, admin, uid=13100001, seconds=479)
    body = {**PERIOD, "grouping": "projects", "sub_grouping": "", "rounding": rounding, "rounding_minutes": 5}
    response = client.post(f"{R}/weekly/time_entries", headers=admin, json=body)
    assert response.status_code == 200, response.text
    weekly = response.json()
    assert len(weekly) == 1 and weekly[0]["project_id"] == 150000409
    assert weekly[0]["user_id"] is None
    assert weekly[0]["seconds"] == [total, 0, 0, 0, 0, 0, 0]
    search = client.post(f"{R}/search/time_entries", headers=admin, json=body).json()
    assert sum(te["seconds"] for row in search for te in row["time_entries"]) == total
    summary = client.post(f"{R}/summary/time_entries", headers=admin, json=body).json()
    assert sum(sub["seconds"] for group in summary["groups"] for sub in group["sub_groups"]) == total
    exported = list(csv.reader(io.StringIO(client.post(f"{R}/weekly/time_entries.csv", headers=admin, json=body).text.lstrip("\ufeff"))))
    assert exported[0][:2] == ["Project", "2026-10-01"]
    assert exported[1][0] == "Acme Apps" and exported[1][-1] == f"0:{total // 60:02d}:00"
    # Rounding changes only the report, never the underlying entries.
    assert sorted(client.get(f"{W}/time_entries/{te['id']}", headers=admin).json()["duration"] for te in (first, second)) == [61, 479]


def test_weekly_user_breakdown_decimal_export_and_default_seconds(client, admin):
    entry(client, admin, seconds=61)
    entry(client, admin, uid=13100001, seconds=479)
    body = {**PERIOD, "grouping": "projects", "sub_grouping": "users"}
    data = client.post(f"{R}/weekly/time_entries", headers=admin, json=body).json()
    assert len(data) == 2
    assert sorted(row["seconds"][0] for row in data) == [61, 479]
    export = list(csv.reader(io.StringIO(client.post(f"{R}/weekly/time_entries.csv", headers=admin, json=body).text.lstrip("\ufeff"))))
    assert export[0][:2] == ["Project", "User"]
    assert sorted(row[-1] for row in export[1:]) == ["0:01:01", "0:07:59"]
    decimal = list(csv.reader(io.StringIO(client.post(f"{R}/weekly/time_entries.csv", headers=admin, json={**body, "duration_format": "decimal"}).text.lstrip("\ufeff"))))
    assert sorted(row[-1] for row in decimal[1:]) == ["0.02", "0.13"]
    user_only = client.post(f"{R}/weekly/time_entries", headers=admin, json={**PERIOD, "grouping": "users", "sub_grouping": ""}).json()
    assert len(user_only) == 2 and all(row["project_id"] is None for row in user_only)
    invalid = client.post(f"{R}/weekly/time_entries", headers=admin, json={**PERIOD, "grouping": "tasks"})
    assert invalid.status_code == 400


def test_task_filter_without_task_and_rounded_detailed_export(client, admin):
    with_task = entry(client, admin, seconds=61, task=19000001)
    without_task = entry(client, admin, seconds=479)
    for task_ids, expected in (([19000001], with_task["id"]), ([None], without_task["id"])):
        body = {**PERIOD, "task_ids": task_ids, "rounding": 1, "rounding_minutes": 5}
        rows = client.post(f"{R}/search/time_entries", headers=admin, json=body).json()
        assert [te["id"] for row in rows for te in row["time_entries"]] == [expected]
        export = list(csv.DictReader(io.StringIO(client.post(f"{R}/search/time_entries.csv", headers=admin, json=body).text.lstrip("\ufeff"))))
        assert len(export) == 1
        assert export[0]["Duration"] == ("0:05:00" if task_ids[0] else "0:10:00")


def test_summary_overview_combines_team_member_filters_and_counts_each_entry_once(client, admin):
    entry(client, admin, seconds=61)
    member_entry = entry(client, admin, uid=13100001, seconds=479)
    assert client.put(f"{W}/time_entries/{member_entry['id']}", headers=admin,
                      json={"tags": ["First", "Second"]}).status_code == 200
    body = {**PERIOD, "group_ids": [160001], "user_ids": [4100001, 13100001],
            "grouping": "tags", "slice_by": "users", "rounding": 1, "rounding_minutes": 5}
    response = client.post(f"{R}/summary/time_entries", headers=admin, json=body)
    assert response.status_code == 200, response.text
    data = response.json()
    assert len(data["groups"]) == 2
    for group in data["groups"]:
        for sub in group["sub_groups"]:
            assert sub["billable_seconds"] == 600
            assert sub["rates"] == []
    assert data["metrics"] == {
        "total_seconds": 600,
        "billable_seconds": 600,
        "tracked_days": 1,
        "by_day": {"2026-10-01": {"seconds": 600, "billable_seconds": 600}},
        "distribution": [{"id": 13100001, "seconds": 600}],
    }
    search = client.post(f"{R}/search/time_entries", headers=admin, json=body).json()
    assert [row["user_id"] for row in search] == [13100001]
    excluded = client.post(f"{R}/summary/time_entries", headers=admin,
                           json={**body, "user_ids": [4100001]}).json()
    assert excluded["groups"] == []
    assert excluded["metrics"]["tracked_days"] == 0


def test_year_summary_queries_only_member_history_and_summary_fields(client, store, admin, member, monkeypatch):
    own = entry(client, admin, uid=13100001)
    entry(client, admin)
    reads = []
    original_range = store.range

    def record_range(kind, field, lo, hi, **options):
        reads.append((kind, field, options))
        return original_range(kind, field, lo, hi, **options)

    monkeypatch.setattr(store, "range", record_range)
    body = {"start_date": "2026-01-01", "end_date": "2026-12-31", "slice_by": "users",
            "description": "Report control test"}
    response = client.post(f"{R}/summary/time_entries", headers=member, json=body)
    assert response.status_code == 200
    assert response.json()["metrics"]["total_seconds"] == own["duration"]
    [(kind, field, options)] = reads
    assert (kind, field) == ("time_entries", "start_ts")
    assert [key for key in options if key != "projection"] == ["user_id", "workspace_id"]
    assert options["user_id"] == own["user_id"]
    assert "at_ts" not in options["projection"]
    assert {"source", "created_with", "stop_ts", "tag_ids"} <= set(options["projection"])


def test_summary_timings_log_only_trace_aggregates_and_row_counts(client, admin, caplog):
    entry(client, admin)
    trace = "1" * 32
    caplog.set_level("INFO", logger="app.main")
    response = client.post(f"{R}/summary/time_entries",
                           headers={**admin, "X-Cloud-Trace-Context": f"{trace}/123;o=1"},
                           json={**PERIOD, "description": "PRIVATE FILTER TEXT"})
    assert response.status_code == 200
    log, = [line for line in caplog.messages if line.startswith("summary_timing ")]
    assert f"trace={trace}" in log
    for stage in ("queue_ms", "context_ms", "selection_ms", "selected_rows", "aggregation_ms",
                  "response_ms", "status"):
        assert f'"{stage}"' in log
    assert "PRIVATE FILTER TEXT" not in log
    assert str(admin.get("Authorization", "No auth header here")) not in log


def test_summary_read_keeps_health_route_responsive(client, admin, monkeypatch):
    started, released = Event(), Event()

    def delayed_summary(*_):
        started.set()
        return {"groups": [], "released": released.wait(timeout=2)}

    monkeypatch.setattr(reports, "summary", delayed_summary)

    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=client.app), base_url="http://test") as api:
            pending = asyncio.create_task(api.post(f"{R}/summary/time_entries", headers=admin, json=PERIOD))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                assert (await api.get("/tt/health")).status_code == 200
            finally:
                released.set()
                summary = await pending
            assert summary.json()["released"]

    asyncio.run(check())


def test_report_edit_bulk_permissions_and_locked_rows(client, admin, member):
    own = entry(client, admin, uid=13100001, seconds=61)
    other = entry(client, admin, seconds=479)
    # Reports fetch the actual unrounded entry before opening the editor.
    fetched = client.get(f"{W}/time_entries/{own['id']}", headers=member).json()
    assert fetched["duration"] == 61
    assert client.get(f"{W}/time_entries/{other['id']}", headers=member).status_code == 403
    edited = client.put(f"{W}/time_entries/{own['id']}", headers=member,
                        json={"description": "Edited from report", "_base": {"description": fetched["description"]}})
    assert edited.status_code == 200 and edited.json()["duration"] == 61
    response = client.patch(f"{W}/time_entries/{own['id']},{other['id']}", headers=member,
                            json=[{"op": "replace", "path": "/billable", "value": False}]).json()
    assert response["success"] == [own["id"]] and len(response["failure"]) == 1
    assert client.get(f"{W}/time_entries/{other['id']}", headers=admin).json()["billable"] is True
    assert client.put(W, headers=admin, json={"report_locked_at": "2026-10-02"}).status_code == 200
    locked = client.patch(f"{W}/time_entries/{own['id']}", headers=member,
                          json=[{"op": "replace", "path": "/description", "value": "Must not save"}]).json()
    assert not locked["success"] and len(locked["failure"]) == 1
    assert client.get(f"{W}/time_entries/{own['id']}", headers=member).json()["description"] == "Edited from report"


def test_saved_weekly_controls_run_download_share_and_owner_only_schedule(client, admin, member):
    entry(client, admin, seconds=61, task=19000001)
    params = {**PERIOD, "grouping": "projects", "sub_grouping": "", "rounding": 1, "rounding_minutes": 5, "task_ids": [19000001]}
    saved = client.post(S, headers=admin, json={"name": "Control report", "kind": "weekly", "team_visible": True, "params": params}).json()
    assert saved["params"] == params
    assert client.get(f"{S}/{saved['id']}/run", headers=member).json() == []  # team visibility keeps requester permissions
    assert client.get(f"{S}/{saved['id']}/run", headers=admin).json()[0]["seconds"][0] == 300
    assert client.put(f"{S}/{saved['id']}/schedule", headers=member, json={"frequency": "weekly"}).status_code == 404
    assert client.post(f"{S}/{saved['id']}/share", headers=member, json={}).status_code == 404
    assert client.put(f"{S}/{saved['id']}/schedule", headers=admin, json={"frequency": "weekly", "weekday": 1}).status_code == 200
    assert client.get(S, headers=admin).json()[0]["schedule"]["frequency"] == "weekly"
    shared = client.post(f"{S}/{saved['id']}/share", headers=admin, json={"enabled": True}).json()
    assert client.get(f"/tt/v1/shared/{shared['share_token']}").json()[0]["seconds"][0] == 300
    assert client.get(f"{S}/{saved['id']}/run", headers=admin, params={"format": "csv"}).status_code == 200
    client.post(f"{S}/{saved['id']}/share", headers=admin, json={"enabled": False})
    assert client.get(f"/tt/v1/shared/{shared['share_token']}").status_code == 404


def test_saved_report_pins_are_private_workspace_scoped_and_require_visibility(client, store, admin, member, india):
    visible = client.post(S, headers=admin, json={"name": "Team report", "kind": "summary", "team_visible": True}).json()
    private = client.post(S, headers=admin, json={"name": "Private report", "kind": "summary"}).json()
    pin_url = f"{S}/{visible['id']}/pin"
    assert client.put(pin_url, headers=member).json() == {"pinned": True}
    assert client.put(pin_url, headers=member).json() == {"pinned": True}
    assert len(store.list("saved_report_pins", workspace_id=WID, user_id=13100001)) == 1
    assert {r['name']: r['pinned'] for r in client.get(S, headers=member).json()} == {"Team report": True}
    assert {r['name']: r['pinned'] for r in client.get(S, headers=admin).json()} == {"Team report": False, "Private report": False}
    token = client.post(f"{S}/{visible['id']}/share", headers=admin, json={}).json()['share_token']
    assert client.get(S, headers=admin).json()[0]['share_token'] == token
    assert client.get(S, headers=member).json()[0]['share_token'] is None
    assert client.put(f"{S}/{private['id']}/pin", headers=member).status_code == 404
    assert client.delete(f"{S}/{private['id']}/pin", headers=member).status_code == 404
    assert client.put(f"/tt/v1/workspaces/{WID + 1}/saved_reports/{visible['id']}/pin", headers=member).status_code == 403
    assert client.put(pin_url).status_code in (401, 403)
    assert client.delete(pin_url, headers=member).json() == {"pinned": False}
    assert client.delete(pin_url, headers=member).json() == {"pinned": False}
    assert client.get(S, headers=member).json()[0]['pinned'] is False
    assert client.put(pin_url, headers=india).json() == {"pinned": True}
    assert client.delete(f"{S}/{visible['id']}", headers=admin).status_code == 200
    assert store.list("saved_report_pins", saved_report_id=visible['id']) == []


def test_advanced_rules_follow_basic_filters_visibility_and_saved_exports(client, admin, member):
    own = entry(client, admin, uid=13100001, seconds=61, task=19000001)
    other = entry(client, admin, seconds=479)
    assert client.put(f"{W}/time_entries/{other['id']}", headers=admin, json={"tags": ["Other tag"]}).status_code == 200
    rules = [
        {"field": "description", "op": "contains", "value": "CONTROL"},
        {"field": "tags", "op": "is", "value": 0},
        {"field": "billable", "op": "is_not", "value": False},
    ]

    def totals(body, headers=admin):
        rows = client.post(f"{R}/search/time_entries", headers=headers, json=body).json()
        return sum(te["seconds"] for row in rows for te in row["time_entries"])

    all_body = {**PERIOD, "advanced_filters": {"match": "all", "rules": rules}}
    any_body = {**PERIOD, "advanced_filters": {"match": "any", "rules": rules}}
    assert totals(all_body) == own["duration"]
    assert totals(any_body) == own["duration"] + other["duration"]
    assert totals(any_body, member) == own["duration"]
    assert totals({**any_body, "group_ids": [160001], "user_ids": [4100001]}) == 0
    assert totals({**any_body, "group_ids": [160001], "user_ids": [4100001, 13100001]}) == own["duration"]
    summary = client.post(f"{R}/summary/time_entries", headers=admin, json={**all_body, "slice_by": "users"}).json()
    assert summary["metrics"]["total_seconds"] == own["duration"]
    assert sum(row["seconds"][0] for row in client.post(f"{R}/weekly/time_entries", headers=admin, json=all_body).json()) == own["duration"]
    saved = client.post(S, headers=admin, json={
        "name": "Rule report", "kind": "search", "team_visible": True, "params": all_body,
    }).json()
    assert saved["params"] == all_body
    rows = client.get(f"{S}/{saved['id']}/run", headers=member).json()
    assert [te["id"] for row in rows for te in row["time_entries"]] == [own["id"]]
    csv_text = client.post(f"{R}/search/time_entries.csv", headers=admin, json=all_body).text
    exported = list(csv.DictReader(io.StringIO(csv_text.lstrip("\ufeff"))))
    assert [row["Duration"] for row in exported] == ["0:01:01"]


@pytest.mark.parametrize("config", [
    {"match": "any", "rules": []},
    {"match": "any", "rules": [{"field": "rate", "op": "is", "value": 100}]},
    {"match": "all", "rules": [{"field": "projects", "op": "is", "value": True}]},
    {"match": "all", "rules": [{"field": "description", "op": "contains", "value": " "}]},
    {"match": "all", "rules": [{"field": "billable", "op": "is", "value": True}] * 21},
])
def test_unusable_advanced_rules_return_a_client_error(client, admin, config):
    body = {**PERIOD, "advanced_filters": config}
    assert client.post(f"{R}/search/time_entries", headers=admin, json=body).status_code == 400
    assert client.post(S, headers=admin, json={"name": "Bad rules", "kind": "search", "params": body}).status_code == 400


@pytest.mark.parametrize("stack,expected", [
    ("projects", {150000409: 900}),
    ("clients", {70000001: 900}),
    ("tasks", {19000001: 300, None: 600}),
    ("users", {4100001: 300, 13100001: 600}),
])
def test_summary_stacks_use_same_visibility_rounding_and_totals(client, admin, member, stack, expected):
    entry(client, admin, seconds=61, task=19000001)
    entry(client, admin, uid=13100001, seconds=479)
    body = {**PERIOD, "slice_by": "users", "stack_by": stack, "rounding": 1, "rounding_minutes": 5}
    for headers, total in ((admin, 900), (member, 600)):
        response = client.post(f"{R}/summary/time_entries", headers=headers, json=body)
        assert response.status_code == 200, response.text
        metrics = response.json()["metrics"]
        segments = {segment["id"]: segment["seconds"] for segment in metrics["stack_by_day"]["2026-10-01"]}
        assert sum(segments.values()) == metrics["total_seconds"] == total
        if headers is admin:
            assert segments == expected
        else:
            assert len(segments) == 1


@pytest.mark.parametrize("period", ["this_week", "this_month"])
def test_relative_weekly_run_and_share_match_timezone_and_week_preference(client, admin, member, monkeypatch, period):
    from datetime import UTC, datetime

    from app import tt_api

    # Sunday in Madrid and still Saturday on the server's UTC clock.
    monkeypatch.setattr(tt_api, "now", lambda: datetime(2026, 10, 31, 23, 30, tzinfo=UTC))
    assert client.post("/api/v9/me/preferences", headers=admin, json={"first_day_of_week": 0}).status_code == 200
    saved = client.post(S, headers=admin, json={
        "name": "Relative week", "kind": "weekly", "team_visible": True, "params": {"period": period},
    }).json()
    share = client.post(f"{S}/{saved['id']}/share", headers=admin, json={}).json()

    def dates(text):
        return next(csv.reader(io.StringIO(text.lstrip("\ufeff"))))[2:-1]

    expected = [f"2026-11-{day:02d}" for day in range(1, 8)]
    admin_run = client.get(f"{S}/{saved['id']}/run?format=csv", headers=admin)
    member_run = client.get(f"{S}/{saved['id']}/run?format=csv", headers=member)
    shared_run = client.get(f"/tt/v1/shared/{share['share_token']}?format=csv")
    assert dates(admin_run.text) == dates(shared_run.text) == expected
    assert dates(member_run.text) == ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"]
