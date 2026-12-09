"""Parallel Toggl/testing copies count once without deleting either record."""
import csv
import io
import json

import pytest

from app import domain
from app.seed import WID

W = f"/api/v9/workspaces/{WID}"
R = f"/reports/api/v3/workspace/{WID}"
PERIOD = {"start_date": "2026-11-09", "end_date": "2026-11-15"}


def mirror_pair(client, store, member):
    response = client.post(f"{W}/time_entries", headers=member, json={
        "description": "Parallel test", "project_id": 150000409, "billable": True,
        "start": "2026-11-09T09:00:00Z", "duration": 3600,
    })
    assert response.status_code == 200, response.text
    native = store.get("time_entries", response.json()["id"])
    imported = {**native, "id": 4618400254, "source": "toggl-import", "toggl_id": 4618400254}
    store.put("time_entries", imported)
    return native, imported


def test_timer_reports_exports_and_project_totals_count_an_exact_import_pair_once(client, store, member, admin):
    native, imported = mirror_pair(client, store, member)
    timer = client.get("/api/v9/me/time_entries", headers=member, params={**PERIOD, "include_import_mirrors": False})
    assert timer.status_code == 200
    assert [r["id"] for r in timer.json()] == [imported["id"]]
    assert "source" not in timer.json()[0]  # preserve the default Toggl v9 key contract
    body = {**PERIOD, "user_ids": [13100001], "grouping": "users"}
    search = client.post(f"{R}/search/time_entries", headers=admin, json=body).json()
    assert [te["id"] for row in search for te in row["time_entries"]] == [imported["id"]]
    summary = client.post(f"{R}/summary/time_entries", headers=admin, json=body).json()
    assert sum(s["seconds"] for g in summary["groups"] for s in g["sub_groups"]) == 3600
    weekly = client.post(f"{R}/weekly/time_entries", headers=admin, json=body).json()
    assert sum(sum(r["seconds"]) for r in weekly) == 3600
    dashboard = client.get(f"/tt/v1/workspaces/{WID}/dashboard", headers=admin, params=PERIOD).json()
    assert dashboard["total_seconds"] == 3600 and dashboard["entries"] == 1
    exported = list(csv.DictReader(io.StringIO(client.post(
        f"{R}/search/time_entries.csv", headers=admin, json=body).text.lstrip("\ufeff"))))
    assert len(exported) == 1 and exported[0]["Duration"] == "1:00:00"
    # Original records and explicit lookups remain available for inspection/editing.
    for row in (native, imported):
        assert store.get("time_entries", row["id"]) == row
        assert client.get(f"{W}/time_entries/{row['id']}", headers=member).status_code == 200
    project = client.get(f"{W}/projects/150000409", headers=admin).json()
    assert project["actual_seconds"] == 5 * 7 * 3600 + 3600  # seeded member + India time, plus one new hour
    projects = client.get(f"{W}/projects", headers=admin, params={"with_actual": True}).json()
    assert next(p["actual_seconds"] for p in projects if p["id"] == project["id"]) == project["actual_seconds"]


def test_browser_can_load_originals_and_incremental_sync_keeps_provenance(client, store, member):
    native, imported = mirror_pair(client, store, member)
    raw = client.get("/api/v9/me/time_entries", headers=member,
                     params={**PERIOD, "include_import_mirrors": True, "meta": True}).json()
    assert {r["id"] for r in raw} == {native["id"], imported["id"]}
    assert {r["source"] for r in raw} == {"timetracker", "toggl-import"}
    changed = client.get("/api/v9/me/time_entries", headers=member,
                         params={"since": int(native["at_ts"]) - 1, "meta": True}).json()
    assert {r["id"] for r in changed} == {native["id"], imported["id"]}
    assert all(r["server_deleted_at"] is None for r in changed)
    default = client.get("/api/v9/me/time_entries", headers=member, params=PERIOD).json()
    assert {r["id"] for r in default} == {native["id"], imported["id"]}
    assert client.get("/api/v9/me/time_entries", headers=member,
                      params={"since": 0, "include_import_mirrors": False}).status_code == 400
    stream = client.get("/tt/v1/stream", headers=member,
                        params={"since": native["at_ts"] - 1, "max_seconds": 1})
    payload = next(json.loads(line[6:]) for line in stream.text.splitlines() if line.startswith("data: "))
    assert {r["id"]: r["source"] for r in payload} == {
        native["id"]: "timetracker", imported["id"]: "toggl-import"}
    # Removing an imported copy makes the original visible again; nothing was lost.
    store.put("time_entries", {**imported, "deleted_ts": imported["at_ts"]})
    remaining = client.get("/api/v9/me/time_entries", headers=member, params={**PERIOD, "include_import_mirrors": False}).json()
    assert [r["id"] for r in remaining] == [native["id"]]


@pytest.mark.parametrize("change", [
    {"description": "Different work"}, {"project_id": 150000421}, {"task_id": 19000001},
    {"user_id": 4100001}, {"workspace_id": WID + 1}, {"tag_ids": [18000001]},
    {"billable": False}, {"start_ts": 1}, {"stop_ts": 1}, {"duration": 3599},
    {"running": True}, {"deleted_ts": 1}, {"source": "unknown"},
])
def test_near_matches_and_non_imported_records_are_never_collapsed(client, store, member, change):
    native, imported = mirror_pair(client, store, member)
    rows = [native, {**imported, **change}]
    assert domain.without_import_mirrors(rows) == rows


def test_ambiguous_same_source_duplicates_are_retained_and_collapse_is_idempotent(client, store, member):
    native, imported = mirror_pair(client, store, member)
    assert domain.without_import_mirrors([native, imported]) == [imported]
    assert domain.without_import_mirrors(domain.without_import_mirrors([native, imported])) == [imported]
    for duplicate in ({**native, "id": native["id"] + 1}, {**imported, "id": imported["id"] + 1},
                      {**native, "id": native["id"] + 1, "source": None}):
        rows = [native, imported, duplicate]
        assert domain.without_import_mirrors(rows) == rows


def test_explicit_duplicate_action_still_adds_time_beside_an_import_pair(client, store, member, admin):
    native, imported = mirror_pair(client, store, member)
    response = client.post(f"/tt/v1/workspaces/{WID}/time_entries/{imported['id']}/duplicate", headers=member, json={})
    assert response.status_code == 200, response.text
    duplicate = store.get("time_entries", response.json()["id"])
    assert duplicate["created_with"] == "duplicate"
    assert domain.without_import_mirrors([native, imported, duplicate]) == [imported, duplicate]
    rows = client.get("/api/v9/me/time_entries", headers=member,
                      params={**PERIOD, "include_import_mirrors": False, "meta": True}).json()
    assert {r["id"] for r in rows} == {imported["id"], duplicate["id"]}
    assert sum(r["duration"] for r in rows) == 7200
    assert next(r for r in rows if r["id"] == duplicate["id"])["created_with"] == "duplicate"
    dashboard = client.get(f"/tt/v1/workspaces/{WID}/dashboard", headers=admin, params=PERIOD).json()
    assert dashboard["total_seconds"] == 7200
    assert domain.ser_time_entry({**native, "created_with": {"rate": 70}}, meta={})["created_with"] is None
