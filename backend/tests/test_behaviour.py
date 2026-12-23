"""Behaviour tests for the timer, entries, permissions, reports and extensions."""
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier

import pytest

from app import events
from app.auth import hash_token, issue_token
from app.seed import WID

W = f"/api/v9/workspaces/{WID}"


def iso(dt):
    return dt.replace(microsecond=0).isoformat()


def now():
    return datetime.now(timezone.utc)


# ----------------------------------------------------------------------------- timer
def test_start_stop_and_current(client, member):
    r = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now()), "duration": -1, "description": "Brief",
                                                               "workspace_id": WID, "created_with": "test"})
    assert r.status_code == 200, r.text
    te = r.json()
    assert te["duration"] < 0 and te["stop"] is None
    cur = client.get("/api/v9/me/time_entries/current", headers=member).json()
    assert cur["id"] == te["id"]
    stopped = client.patch(f"{W}/time_entries/{te['id']}/stop", headers=member).json()
    assert stopped["duration"] >= 0 and stopped["stop"]
    assert client.get("/api/v9/me/time_entries/current", headers=member).json() is None


def test_stop_after_sign_in_uses_original_click_and_preserves_completed_entry(client, member):
    start = now().replace(microsecond=0) - timedelta(hours=1)
    entry = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(start), "duration": -1}).json()
    path = f"{W}/time_entries/{entry['id']}/stop"
    intended = start + timedelta(minutes=50)
    stopped = client.patch(path, headers=member, params={"at": iso(intended)})
    assert stopped.status_code == 200
    assert stopped.json()["duration"] == 3000
    assert client.patch(path, headers=member, params={"at": iso(now())}).json()["stop"] == iso(intended)


def test_account_scoped_stop_rejects_a_different_actor_or_entry_owner(client, member, admin):
    entry = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now()), "duration": -1}).json()
    path = f"{W}/time_entries/{entry['id']}/stop"
    admin_id = client.get("/api/v9/me", headers=admin).json()["id"]
    assert client.patch(path, headers=admin, params={"expected_user_id": entry["user_id"]}).status_code == 409
    assert client.patch(path, headers=admin, params={"expected_user_id": admin_id}).status_code == 403
    assert client.get("/api/v9/me/time_entries/current", headers=member).json()["id"] == entry["id"]
    assert client.patch(path, headers=member, params={"expected_user_id": entry["user_id"]}).status_code == 200


def test_concurrent_stops_keep_first_committed_timestamp(client, member, store, monkeypatch):
    start = now() - timedelta(hours=1)
    entry = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(start), "duration": -1}).json()
    path = f"{W}/time_entries/{entry['id']}/stop"
    writers = Barrier(2, timeout=5)
    put_if = store.put_if

    def racing_put_if(kind, doc, condition):
        if kind == "time_entries" and doc["id"] == entry["id"]:
            writers.wait()
        return put_if(kind, doc, condition)

    monkeypatch.setattr(store, "put_if", racing_put_if)
    times = [start + timedelta(minutes=20), start + timedelta(minutes=40)]
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(lambda at: client.patch(path, headers=member, params={"at": iso(at)}), times))
    assert [reply.status_code for reply in replies] == [200, 200]
    assert replies[0].json()["stop"] == replies[1].json()["stop"]
    assert replies[0].json()["stop"] in {iso(at) for at in times}


def test_parallel_timers_can_be_seen_and_stopped_independently(client, member, admin):
    a, b = [
        client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": start, "duration": -1}).json()
        for start in ("2020-10-25T17:00:00Z", "2020-10-25T18:00:00Z")
    ]
    running_path = "/api/v9/me/time_entries/running"
    current_path = "/api/v9/me/time_entries/current"
    running = client.get(running_path, headers=member).json()
    assert [e["id"] for e in running] == [b["id"], a["id"]]
    assert all(e["duration"] < 0 and e["stop"] is None for e in running)
    assert client.get(current_path, headers=member).json() == b
    assert client.get(running_path, headers=admin).json() == []
    overlaps = client.get("/api/v9/me/time_entries", headers=member, params={
        "start_date": "2020-10-26", "end_date": "2020-10-26", "include_overlaps": True,
    }).json()
    assert [e["id"] for e in overlaps] == [b["id"], a["id"]]

    stopped = client.patch(f"{W}/time_entries/{b['id']}/stop", headers=member)
    assert stopped.status_code == 200 and stopped.json()["stop"] is not None
    assert client.get(running_path, headers=member).json() == [a]
    assert client.get(current_path, headers=member).json() == a


def test_slack_requires_timer_id_when_multiple_are_running(client, store, member, monkeypatch):
    from app import tt_api

    monkeypatch.setattr(tt_api, "_slack_verify", lambda *_: None)
    store.put("slack_links", {"id": "test-user", "user_id": 13100001})
    a, b = [
        client.post(f"{W}/time_entries", headers=member,
                    json={"project_id": 150000421, "start": "2020-10-26T09:00:00Z", "duration": -1, "description": description}).json()
        for description in ("Regular", "AI")
    ]
    path = "/tt/v1/slack/command"
    ambiguous = client.post(path, data={"user_id": "test-user", "text": "stop"}).json()
    assert f"/timer stop {a['id']}" in ambiguous["text"]
    assert f"/timer stop {b['id']}" in ambiguous["text"]
    assert store.get("time_entries", a["id"])["running"]
    assert store.get("time_entries", b["id"])["running"]
    stopped = client.post(path, data={"user_id": "test-user", "text": f"stop {a['id']}"}).json()
    assert stopped["text"].startswith("Stopped")
    assert not store.get("time_entries", a["id"])["running"]
    assert store.get("time_entries", b["id"])["running"]


def test_slack_only_starts_with_a_unique_visible_project(client, store, monkeypatch):
    from app import tt_api

    monkeypatch.setattr(tt_api, "_slack_verify", lambda *_: None)
    store.put("slack_links", {"id": "test-user", "user_id": 13100001})
    for text in ("start Writing", "start Writing @", "start Writing @Secret Pitch"):
        response = client.post("/tt/v1/slack/command", data={"user_id": "test-user", "text": text})
        assert response.raise_for_status().json()["text"].startswith("Not recorded.")
    assert store.list("time_entries", running=True, user_id=13100001) == []
    response = client.post("/tt/v1/slack/command", data={"user_id": "test-user", "text": "start Writing @Acme Apps"})
    assert response.raise_for_status().json()["text"] == "Started: Writing"
    running, = store.list("time_entries", running=True, user_id=13100001)
    assert running["project_id"] == 150000409


def test_backdated_manual_entry_and_edit(client, member):
    start = datetime(2026, 8, 3, 9, 0, tzinfo=timezone.utc)
    te = client.post(f"{W}/time_entries", headers=member, json={
        "start": iso(start), "duration": 5400, "project_id": 150000409, "description": "Back-dated"}).json()
    assert te["stop"] == "2026-08-03T10:30:00+00:00" and te["billable"] is True  # project default
    upd = client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"stop": "2026-08-03T11:00:00Z"}).json()
    assert upd["duration"] == 7200
    moved = client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"start": "2026-08-04T09:00:00Z"}).json()
    assert moved["duration"] == 7200 and moved["stop"] == "2026-08-04T11:00:00+00:00"
    assert client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"stop": "2026-08-04T08:00:00Z"}).status_code == 400


def test_future_start_rejected_for_timer(client, member):
    r = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now() + timedelta(hours=2)), "duration": -1})
    assert r.status_code == 400


def test_delete_is_soft_and_visible_to_since_sync(client, member):
    te = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-01T09:00:00Z", "duration": 60}).json()
    since = int(time.time()) - 5
    assert client.delete(f"{W}/time_entries/{te['id']}", headers=member).status_code == 200
    changed = client.get("/api/v9/me/time_entries", params={"since": since}, headers=member).json()
    assert any(e["id"] == te["id"] and e["server_deleted_at"] for e in changed)
    assert client.get(f"{W}/time_entries/{te['id']}", headers=member).status_code == 404


def test_bulk_patch(client, member):
    ids = [client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000409, "start": f"2026-09-0{d}T09:00:00Z", "duration": 600}).json()["id"]
           for d in (2, 3)]
    r = client.patch(f"{W}/time_entries/{ids[0]},{ids[1]}", headers=member,
                     json=[{"op": "replace", "path": "/project_id", "value": 150000421},
                           {"op": "replace", "path": "/description", "value": "Bulk"}]).json()
    assert sorted(r["success"]) == sorted(ids) and not r["failure"]
    for i in ids:
        e = client.get(f"{W}/time_entries/{i}", headers=member).json()
        assert e["project_id"] == 150000421 and e["description"] == "Bulk"


def test_project_edits_can_preserve_legacy_billable_status(client, member, store):
    body = {"start": "2026-09-02T09:00:00Z", "duration": 600, "billable": False, "project_id": 150000421}
    original = client.post(f"{W}/time_entries", headers=member, json=body).json()
    store.put("time_entries", {**store.get("time_entries", original["id"]), "project_id": None})
    path = f"{W}/time_entries/{original['id']}"
    update = {"project_id": 150000409, "_keep_billable": True, "_base": {"project_id": None}}
    assert client.put(path, headers=member, json=update).json()["billable"] is False

    second = client.post(f"{W}/time_entries", headers=member, json=body).json()
    store.put("time_entries", {**store.get("time_entries", second["id"]), "project_id": None})
    batch = client.patch(f"{path},{second['id']}", headers=member, json=[
        {"op": "replace", "path": "/project_id", "value": 150000409},
        {"op": "replace", "path": "/_keep_billable", "value": True},
    ]).json()
    assert set(batch["success"]) == {original["id"], second["id"]}
    second_path = f"{W}/time_entries/{second['id']}"
    assert client.get(second_path, headers=member).json()["billable"] is False

    duplicate = f"/tt/v1/workspaces/{WID}/time_entries/{original['id']}/duplicate"
    assert client.post(duplicate, headers=member, json={}).json()["billable"] is False
    assert client.post(duplicate, headers=member, json={"billable": True}).json()["billable"] is True
    assert client.put(second_path, headers=member, json={"project_id": 150000409}).json()["billable"] is True


def test_web_project_edits_default_billable_only_on_first_assignment(client, member, store):
    project_id, other_id = 150000409, 150000421
    other = store.get("projects", other_id)
    store.put("projects", {**other, "billable": False})
    entries = f"{W}/time_entries"
    def create(**extra):
        response = client.post(entries, headers=member, json={
            "start": "2026-09-02T09:00:00Z", "duration": 600, "project_id": other_id, **extra,
        })
        assert response.status_code == 200
        entry_id = response.json()["id"]
        if "project_id" not in extra:
            store.put("time_entries", {**store.get("time_entries", entry_id), "project_id": None})
        return entry_id

    def update(entry_id, **extra):
        response = client.put(f"{entries}/{entry_id}", headers=member, json={"_billable_on_assignment": True, **extra})
        assert response.status_code == 200
        return response.json()["billable"]

    assert update(create(), project_id=project_id, _base={"project_id": None}) is True
    assert update(create(), project_id=other_id) is False
    assert update(create(billable=True), project_id=other_id) is True
    assert update(create(), project_id=project_id, billable=False, _base={"project_id": None, "billable": False}) is False

    unassigned, tracked = create(), create(project_id=other_id)
    untouched = create()
    result = client.patch(f"{entries}/{unassigned},{tracked}", headers=member, json=[
        {"op": "replace", "path": "/project_id", "value": project_id},
        {"op": "replace", "path": "/_billable_on_assignment", "value": True},
    ]).json()
    assert result == {"success": [unassigned, tracked], "failure": []}
    for entry_id, expected in ((unassigned, True), (tracked, False), (untouched, False)):
        assert client.get(f"{entries}/{entry_id}", headers=member).json()["billable"] is expected


def test_tags_by_name_created_and_returned(client, member):
    te = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-02T09:00:00Z", "duration": 60,
                                                                "tags": ["meeting", "deep work"]}).json()
    assert set(te["tags"]) == {"meeting", "deep work"} and len(te["tag_ids"]) == 2


def test_tag_dto_exposes_import_source(client, member, store):
    store.put("tags", {"id": 18000002, "workspace_id": 1100001, "name": "legacy", "source": "toggl-import"})
    tags = client.get("/api/v9/me/tags", headers=member).json()
    assert next(tag for tag in tags if tag["id"] == 18000002)["source"] == "toggl-import"
    assert next(tag for tag in tags if tag["id"] == 18000001)["source"] is None


# ----------------------------------------------------------------------------- permissions
def test_member_cannot_edit_others_or_see_private_projects(client, member, admin):
    admin_entry = client.get("/api/v9/me/time_entries", params={"start_date": "2026-09-14", "end_date": "2026-09-18"},
                             headers=admin).json()[0]
    assert client.put(f"{W}/time_entries/{admin_entry['id']}", headers=member, json={"description": "x"}).status_code == 403
    names = {p["name"] for p in client.get(f"{W}/projects", headers=member).json()}
    assert "Secret Pitch" not in names and "Acme Apps" in names
    assert "Secret Pitch" in {p["name"] for p in client.get(f"{W}/projects", headers=admin).json()}
    assert client.post(f"{W}/time_entries", headers=member, json={"start": "2026-09-02T09:00:00Z", "duration": 60,
                                                                  "project_id": 200000454}).status_code == 403


def test_member_reports_only_own_rates_hidden(client, member):
    rows = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries", headers=member,
                       json={"start_date": "2026-09-14", "end_date": "2026-09-20", "page_size": 1000}).json()
    assert rows and {r["user_id"] for r in rows} == {13100001}
    wus = client.get(f"{W}/workspace_users", headers=member).json()
    assert all(w["rate"] is None and w["labor_cost"] is None for w in wus)


def test_admin_can_create_entry_for_member(client, admin):
    te = client.post(f"{W}/time_entries", headers=admin, json={"project_id": 150000421, "start": "2026-09-03T09:00:00Z", "duration": 600,
                                                               "user_id": 13100001}).json()
    assert te["user_id"] == 13100001


def test_only_admins_create_projects(client, member, admin, store):
    assert client.post(f"{W}/projects", headers=member, json={"name": "New"}).status_code == 403
    workspace = store.get("workspaces", WID)
    store.put("workspaces", {**workspace, "only_admins_may_create_projects": False})
    session = client.get("/tt/v1/session", headers=member).json()
    assert session["workspaces"][0]["only_admins_may_create_projects"] is False
    member_project = client.post(f"{W}/projects", headers=member, json={"name": "Member Project"})
    assert member_project.status_code == 200 and member_project.json()["name"] == "Member Project"
    p = client.post(f"{W}/projects", headers=admin, json={"name": "New Client", "color": "#ff0000", "estimated_hours": 10}).json()
    assert p["name"] == "New Client" and p["estimated_seconds"] == 36000


def test_deactivated_user_locked_out(client, admin, member, store):
    wu = next(w for w in client.get(f"{W}/workspace_users", headers=admin).json() if w["uid"] == 13100001)
    client.put(f"{W}/workspace_users/{wu['id']}", headers=admin, json={"inactive": True})
    assert client.get("/api/v9/me", headers=member).status_code == 403


# ----------------------------------------------------------------------------- locking & approvals
def test_workspace_lock_blocks_backdated_edits(client, admin, member):
    client.put(W, headers=admin, json={"report_locked_at": "2026-09-01"})
    r = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-08-20T09:00:00Z", "duration": 60})
    assert r.status_code == 403 and "locked" in r.json()
    assert client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-02T09:00:00Z", "duration": 60}).status_code == 200


def test_approved_timesheet_locks_week(client, admin, member):
    sheet = client.post(f"/tt/v1/workspaces/{WID}/timesheets", headers=member, json={"start_date": "2026-09-14"}).json()
    assert sheet["status"] == "submitted" and sheet["tracked_seconds"] == 20 * 3600
    assert client.post(f"/tt/v1/workspaces/{WID}/timesheets/{sheet['id']}/approve", headers=member).status_code == 403
    client.post(f"/tt/v1/workspaces/{WID}/timesheets/{sheet['id']}/approve", headers=admin, json={"comment": "ok"})
    r = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-15T12:00:00Z", "duration": 60})
    assert r.status_code == 403
    client.post(f"/tt/v1/workspaces/{WID}/timesheets/{sheet['id']}/reject", headers=admin, json={"comment": "reopen"})
    assert client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-15T12:00:00Z", "duration": 60}).status_code == 200


# ----------------------------------------------------------------------------- reports
def test_overlapping_completed_timers_both_count_in_weekly_and_summary(client, member):
    data = {"start": "2020-10-26T09:00:00Z", "duration": -1, "description": "Parallel work", "project_id": 150000421}
    first, second = [client.post(f"{W}/time_entries", headers=member, json=data).json() for _ in range(2)]
    for entry in (first, second):
        stopped = client.patch(f"{W}/time_entries/{entry['id']}/stop", headers=member,
                               params={"at": "2020-10-26T09:30:00Z"})
        assert stopped.status_code == 200 and stopped.json()["duration"] == 1800
    reports = f"/reports/api/v3/workspace/{WID}"
    summary = client.post(reports + "/summary/time_entries", headers=member, json={
        "start_date": "2020-10-26", "end_date": "2020-11-01", "grouping": "users",
    }).json()
    assert sum(s["seconds"] for group in summary["groups"] for s in group["sub_groups"]) == 3600
    weekly = client.post(reports + "/weekly/time_entries", headers=member,
                         json={"start_date": "2020-10-26"}).json()
    assert [r["seconds"] for r in weekly] == [[3600, 0, 0, 0, 0, 0, 0]]


def test_summary_projects_users_totals(client, admin):
    res = client.post(f"/reports/api/v3/workspace/{WID}/summary/time_entries", headers=admin, json={
        "start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "projects", "sub_grouping": "users"}).json()
    totals = {(g["id"], s["id"]): s["seconds"] for g in res["groups"] for s in g["sub_groups"]}
    assert totals[(150000409, 13100001)] == 5 * 3 * 3600
    assert totals[(150000409, 12100001)] == 5 * 4 * 3600
    assert totals[(150000421, 4100001)] == 5 * 2 * 3600
    assert res["groups"][-1]["id"] is None  # "without project" last, like Toggl


def test_summary_redacts_hourly_rates(client, admin, store):
    res = client.post(f"/reports/api/v3/workspace/{WID}/summary/time_entries", headers=admin, json={
        "start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "projects", "sub_grouping": "users"}).json()
    acme = next(g for g in res["groups"] if g["id"] == 150000409)
    assert all(not s.get("rates") for s in acme["sub_groups"])
    from app import domain
    member_entry = next(e for e in store.list("time_entries") if e["project_id"] == 150000409 and e["user_id"] == 13100001)
    india_entry = next(e for e in store.list("time_entries") if e["project_id"] == 150000409 and e["user_id"] == 12100001)
    assert domain.billable_rate(store, member_entry) == 95  # project member takes precedence
    assert domain.billable_rate(store, india_entry) == 60  # workspace member fallback


def test_report_dates_use_entry_owner_timezone(client, admin):
    # Toggl semantics (verified against Toggl during migration): a report day is the entry OWNER's local day.
    # 20:00 UTC on 2026-09-30 is still 30 Sep in Madrid (requester) but 1 Oct 01:30 in Kolkata (owner).
    client.post(f"{W}/time_entries", headers=admin, json={"project_id": 150000421, "start": "2026-09-30T20:00:00Z", "duration": 600, "user_id": 12100001})
    sep = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries", headers=admin,
                      json={"start_date": "2026-09-01", "end_date": "2026-09-30", "user_ids": [12100001], "page_size": 1000}).json()
    octo = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries", headers=admin,
                       json={"start_date": "2026-10-01", "end_date": "2026-10-31", "user_ids": [12100001]}).json()
    assert all(te["start"] < "2026-10" for r in sep for te in r["time_entries"])
    assert len(octo) == 1 and octo[0]["time_entries"][0]["start"] == "2026-10-01T01:30:00+05:30"


def test_running_entries_excluded_from_reports(client, member):
    client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now() - timedelta(minutes=5)), "duration": -1})
    d = now().date().isoformat()
    rows = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries", headers=member,
                       json={"start_date": d, "end_date": d}).json()
    assert rows == []


def test_v2_details_ms_and_paging(client, admin):
    r = client.get("/reports/api/v2/details", headers=admin, params={"workspace_id": WID, "since": "2026-09-14",
                                                                    "until": "2026-09-18", "page": 1}).json()
    assert r["total_count"] == 20 and r["per_page"] == 50 and len(r["data"]) == 20
    assert sum(d["dur"] for d in r["data"]) == r["total_grand"] == 50 * 3600 * 1000
    india = [d for d in r["data"] if d["uid"] == 12100001][0]
    assert india["start"].endswith("+05:30")  # entry owner's timezone, like Toggl v2


def test_v2_details_larger_page_is_opt_in_and_pages_keep_whole_report_totals(client, admin):
    params = {"workspace_id": WID, "since": "2026-09-14", "until": "2026-09-18"}
    full = client.get("/reports/api/v2/details", headers=admin, params=params).json()
    first = client.get("/reports/api/v2/details", headers=admin, params={**params, "per_page": 12}).json()
    last = client.get("/reports/api/v2/details", headers=admin, params={**params, "per_page": 12, "page": 2}).json()
    assert first["per_page"] == last["per_page"] == 12 and len(first["data"]) == 12
    assert first["data"] + last["data"] == full["data"]
    assert first["total_count"] == last["total_count"] == full["total_count"]
    assert first["total_grand"] == last["total_grand"] == full["total_grand"]
    capped = client.get("/reports/api/v2/details", headers=admin, params={**params, "per_page": 1001}).json()
    assert capped["per_page"] == 500


def test_weekly_report(client, admin):
    rows = client.post(f"/reports/api/v3/workspace/{WID}/weekly/time_entries", headers=admin,
                       json={"start_date": "2026-09-14"}).json()
    row = next(r for r in rows if r["user_id"] == 12100001)
    assert row["seconds"] == [4 * 3600] * 5 + [0, 0]


def test_exports_csv_xlsx_pdf(client, admin):
    body = {"start_date": "2026-09-14", "end_date": "2026-09-20"}
    csv_ = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries.csv", headers=admin, json=body)
    assert csv_.status_code == 200 and csv_.text.count("\n") == 21 and "Storyboards" in csv_.text
    x = client.post(f"/reports/api/v3/workspace/{WID}/summary/time_entries.xlsx", headers=admin, json=body)
    assert x.content[:2] == b"PK"
    p = client.post(f"/reports/api/v3/workspace/{WID}/weekly/time_entries.pdf", headers=admin, json={"start_date": "2026-09-14"})
    assert p.content[:4] == b"%PDF"


# ----------------------------------------------------------------------------- extensions
def test_saved_and_shared_report(client, admin):
    r = client.post(f"/tt/v1/workspaces/{WID}/saved_reports", headers=admin, json={
        "name": "Sept", "kind": "summary", "params": {"start_date": "2026-09-14", "end_date": "2026-09-20"}}).json()
    share = client.post(f"/tt/v1/workspaces/{WID}/saved_reports/{r['id']}/share", headers=admin, json={}).json()
    public = client.get(f"/tt/v1/shared/{share['share_token']}")
    assert public.status_code == 200 and public.json()["groups"]
    assert client.get("/tt/v1/shared/not-a-token").status_code == 404


def test_audit_log_and_webhook_signature(client, admin, monkeypatch):
    sent = []

    def fake_post(method, url, data, timeout, headers):
        sent.append((url, data, headers))
        assert method == "POST"
        return 200, b""

    import socket
    from app import outbound
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))])
    monkeypatch.setattr(outbound, "request", fake_post)
    sub = client.post(f"/webhooks/api/v1/subscriptions/{WID}", headers=admin, json={
        "url_callback": "https://example.test/hook", "event_filters": [{"entity": "time_entry", "action": "*"}],
        "secret": "s3cret"}).json()
    te = client.post(f"{W}/time_entries", headers=admin, json={"project_id": 150000421, "start": "2026-09-02T09:00:00Z", "duration": 60}).json()
    assert sent and sent[-1][2]["X-Webhook-Signature-256"] == events.sign("s3cret", sent[-1][1])
    log = client.get(f"/tt/v1/workspaces/{WID}/audit_log", headers=admin, params={"entity": "time_entry"}).json()
    assert any(e["entity_id"] == te["id"] and e["action"] == "created" for e in log)
    assert sub["secret"] == "s3cret"


def test_csv_import_roundtrip(client, admin):
    csv_text = ("User,Email,Client,Project,Task,Description,Billable,Start date,Start time,End date,End time,Duration,Tags\n"
                "Max Member,member@example.com,,Acme Apps,,Imported,Yes,2026-09-22,09:00:00,2026-09-22,10:30:00,01:30:00,meeting\n"
                "Nobody,nobody@example.com,,Acme Apps,,X,No,2026-09-22,09:00:00,2026-09-22,10:00:00,01:00:00,\n")
    r = client.post(f"/tt/v1/workspaces/{WID}/import/csv", headers=admin, content=csv_text.encode()).json()
    assert r["imported"] == 1 and r["errors"][0]["line"] == 3


@pytest.fixture
def reminder_roster(store):
    store.put("team_members", {"id": 1, "email": "max@example.test", "toggl_email": " Member@example.com ",
                               "timezone": "Europe/Madrid", "is_active": True,
                               "employment_type": "full_time", "standup_required": False})
    store.put("team_members", {"id": 2, "email": "india@example.com",
                               "is_active": True, "employment_type": "full_time", "standup_required": False})


@pytest.mark.parametrize("overrides", [None, {"employment_type": "freelance"}, {"employment_type": "vendor"},
                                       {"employment_type": "executive"}, {"employment_type": None},
                                       {"employment_type": "unknown"}, {"is_active": False},
                                       {"email": "", "toggl_email": "member@example.com"}])
def test_exempt_reminder_keeps_hours_and_alerts(store, client, member, overrides):
    if overrides is not None:
        store.put("team_members", {"id": 1, "email": "member@example.com", "timezone": "Europe/Madrid",
                                   "is_active": True, "employment_type": "full_time", "standup_required": True, **overrides})
    store.put("alerts", {"id": 1, "workspace_id": WID, "threshold_hours": 1})
    client.post(f"{W}/time_entries", headers=member,
                json={"project_id": 150000421, "start": "2026-09-21T09:00:00Z", "duration": 1200}).raise_for_status()
    r = client.get("/tt/v1/reminders/status", headers=member, params={"date_": "2026-09-22"}).json()
    assert r["logged_seconds"] == 1200
    assert r["policy_applies"] is False and r["state"] == "ok" and r["consequence"] is None
    assert [a["alert_id"] for a in r["alerts"]] == [1]


def test_team_reminders_use_one_roster(store, client, admin, reminder_roster, monkeypatch):
    reads = []
    read = store.reminder_team_members

    def counted_read():
        reads.append(1)
        return read()

    monkeypatch.setattr(store, "reminder_team_members", counted_read)
    rows = client.get(f"/tt/v1/workspaces/{WID}/reminders/team", headers=admin).json()
    assert {r["user_id"]: r["policy_applies"] for r in rows} == {4100001: False, 13100001: True, 12100001: True}
    assert len(reads) == 1


def test_daily_reminder_leave_policy(store, tokens, reminder_roster):
    from app.tt_api import daily_reminder
    member = store.get("users", 13100001)
    india = store.get("users", 12100001)
    # Tuesday 15 Sep at 11:00 Madrid: Monday has 4h logged -> ok
    r = daily_reminder(store, member, at=datetime(2026, 9, 15, 9, 0, tzinfo=timezone.utc))
    assert r["date"] == "2026-09-14" and r["state"] == "ok" and r["deadline_label"] == "12 PM CET"
    # Monday 21 Sep: previous working day Friday 18 Sep has 4h -> ok; Tuesday 22 Sep: Monday 21 has 0h
    r = daily_reminder(store, member, at=datetime(2026, 9, 22, 8, 0, tzinfo=timezone.utc))
    assert r["date"] == "2026-09-21" and r["state"] == "due" and r["consequence"] == "full day of leave"
    # Roster timezone missing: use the full-time member's Time Tracker timezone.
    r = daily_reminder(store, india, at=datetime(2026, 9, 22, 9, 0, tzinfo=timezone.utc))  # 14:30 IST
    assert r["state"] == "overdue" and r["deadline_label"] == "2 PM IST"


def test_overlap_range_and_leave_policy_allocate_local_days(client, member, store, reminder_roster):
    from app.tt_api import daily_reminder

    user = store.get("users", 13100001)
    user["timezone"] = "Asia/Kolkata"
    store.put("users", user)
    store.put("team_members", {**store.get("team_members", 1), "timezone": user["timezone"]})
    overnight = client.post(f"{W}/time_entries", headers=member, json={
        "project_id": 150000421, "start": "2026-11-15T17:30:00Z", "duration": 4 * 3600 + 1799,
    }).json()
    ends_at_midnight = client.post(f"{W}/time_entries", headers=member, json={
        "project_id": 150000421, "start": "2026-11-15T18:00:00Z", "duration": 1800,
    }).json()
    params = {"start_date": "2026-11-16", "end_date": "2026-11-16"}
    route = "/api/v9/me/time_entries"
    assert client.get(route, headers=member, params=params).json() == []
    overlaps = client.get(route, headers=member, params={**params, "include_overlaps": True}).json()
    assert [e["id"] for e in overlaps] == [overnight["id"]]
    assert ends_at_midnight["id"] != overnight["id"]

    running = client.post(f"{W}/time_entries", headers=member, json={
        "project_id": 150000421, "start": "2026-11-16T18:15:00Z", "duration": -1,
    }).json()
    overlaps = client.get(route, headers=member, params={**params, "include_overlaps": True}).json()
    assert [e["id"] for e in overlaps] == [running["id"], overnight["id"]]
    status = daily_reminder(store, user, at=datetime(2026, 11, 16, 18, 45, tzinfo=timezone.utc))
    assert status["date"] == "2026-11-16"
    assert status["logged_seconds"] == 3 * 3600 + 1799 + 900
    assert status["state"] == "ok"
    assert status["today_hours"] == 0.25

    client.delete(f"{W}/time_entries/{running['id']}", headers=member)
    status = daily_reminder(store, user, at=datetime(2026, 11, 17, 9, tzinfo=timezone.utc))
    assert status["logged_seconds"] == 12599
    assert status["hours"] == 3.5
    assert status["state"] == "overdue" and status["consequence"] == "half day of leave"


def test_split_rejection_keeps_original_hours(client, member, store):
    te = client.post(f"{W}/time_entries", headers=member,
                     json={"project_id": 150000421, "start": "2026-09-22T09:00:00Z", "duration": 1200}).json()
    ws = store.get("workspaces", WID)
    store.put("workspaces", {**ws, "required_fields": ["description"]})
    before = store.get("time_entries", te["id"])
    response = client.post(f"/tt/v1/workspaces/{WID}/time_entries/{te['id']}/split", headers=member,
                           json={"at": "2026-09-22T09:10:00Z"})
    assert response.status_code == 400
    assert store.get("time_entries", te["id"]) == before


def test_split_running_entry_and_replay(client, member):
    te = client.post(f"{W}/time_entries", headers=member, json={
        "project_id": 150000421, "start": "2026-09-22T09:00:00Z", "duration": -1, "description": "First task",
    }).json()
    route = f"/tt/v1/workspaces/{WID}/time_entries/{te['id']}/split"
    body = {"at": "2026-09-22T09:20:00Z"}
    first, second = client.post(route, headers=member, json=body).json()
    assert first["id"] == te["id"] and first["duration"] == 1200
    assert second["start"] == first["stop"] and second["duration"] < 0
    assert second["description"] == "First task"
    assert client.post(route, headers=member, json=body).status_code == 400


def test_split_duplicate_overlaps(client, member):
    te = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-22T09:00:00Z", "duration": 3600}).json()
    a, b = client.post(f"/tt/v1/workspaces/{WID}/time_entries/{te['id']}/split", headers=member,
                       json={"at": "2026-09-22T09:20:00Z"}).json()
    assert a["duration"] == 1200 and b["duration"] == 2400
    dup = client.post(f"/tt/v1/workspaces/{WID}/time_entries/{b['id']}/duplicate", headers=member, json={}).json()
    ov = client.get("/tt/v1/me/overlaps", headers=member, params={"start_date": "2026-09-22", "end_date": "2026-09-22"}).json()
    assert any({o["a"], o["b"]} == {b["id"], dup["id"]} for o in ov)


def test_profitability_and_dashboards(client, admin, member):
    prof = client.get(f"/tt/v1/workspaces/{WID}/profitability", headers=admin,
                      params={"start_date": "2026-09-14", "end_date": "2026-09-20"}).json()
    acme = next(p for p in prof if p["project_id"] == 150000409)
    assert acme["hours"] == 35 and acme["revenue"] is None
    assert acme["financials_hidden"] and "revenue_per_hour" not in acme
    assert client.get(f"/tt/v1/workspaces/{WID}/profitability", headers=member,
                      params={"start_date": "2026-09-14", "end_date": "2026-09-20"}).status_code == 403
    pd = client.get(f"/tt/v1/workspaces/{WID}/projects/150000409/dashboard", headers=admin).json()
    assert pd["estimated_hours"] == 40 and pd["tracked_hours"] == 35 and not pd["over_estimate"]
    dash = client.get(f"/tt/v1/workspaces/{WID}/dashboard", headers=member,
                      params={"start_date": "2026-09-14", "end_date": "2026-09-20"}).json()
    assert dash["total_seconds"] == 20 * 3600


def test_invitation_accepted_on_first_google_signin(client, admin, store, monkeypatch):
    client.post("/api/v9/organizations/1200001/invitations", headers=admin,
                json={"emails": ["new.hire@example.com"], "workspaces": [{"workspace_id": WID, "admin": False}]})
    from app import auth
    from app.config import settings
    monkeypatch.setattr(settings, "mode", "web", raising=False) if False else None
    object.__setattr__(settings, "mode", "web")
    object.__setattr__(settings, "dev_user_email", "new.hire@example.com")
    try:
        me = client.get("/tt/v1/session").json()
        assert me["user"]["email"] == "new.hire@example.com" and me["workspaces"][0]["id"] == WID
        object.__setattr__(settings, "dev_user_email", "outsider@gmail.com")
        assert client.get("/tt/v1/session").status_code == 403
    finally:
        object.__setattr__(settings, "mode", "api")
        object.__setattr__(settings, "dev_user_email", "")


def test_token_rotation_and_revocation(client, member, store):
    new = client.post("/tt/v1/api_token", headers=member, json={"label": "mac"}).json()["api_token"]
    import base64
    h = {"Authorization": "Basic " + base64.b64encode(f"{new}:api_token".encode()).decode()}
    assert client.get("/api/v9/me", headers=h).json()["email"] == "member@example.com"
    newer = client.post("/tt/v1/api_token", headers=h, json={"label": "mac"}).json()["api_token"]
    assert client.get("/api/v9/me", headers=h).status_code == 403
    assert store.get("api_tokens", hash_token(newer))["token_hash"] == hash_token(newer)


def test_connecting_a_second_device_keeps_the_first_token(client, member):
    import base64

    device = {"label": "mac", "revoke_existing": False}
    tokens = [client.post("/tt/v1/api_token", headers=member, json=device).json()["api_token"] for _ in range(2)]
    assert tokens[0] != tokens[1]
    for token in tokens:
        headers = {"Authorization": "Basic " + base64.b64encode(f"{token}:api_token".encode()).decode()}
        account = client.get("/api/v9/me", headers=headers)
        assert account.status_code == 200
        assert account.json()["email"] == "member@example.com"


def test_favorites(client, member):
    f = client.post("/api/v9/me/favorites", headers=member, json={"workspace_id": WID, "description": "Standup",
                                                                 "project_id": 150000421}).json()
    assert client.get("/api/v9/me/favorites", headers=member).json()[0]["id"] == f["id"]
    assert client.post("/api/v9/me/favorites", headers=member, json={"workspace_id": WID}).status_code == 400


# ----------------------------------------------------------------------------- added parity features
def test_required_fields_enforced_on_completion(client, admin, member, store):
    client.put(W, headers=admin, json={"required_fields": ["project"]})
    run = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now()), "duration": -1}).json()
    store.put("time_entries", {**store.get("time_entries", run["id"]), "project_id": None})
    assert client.patch(f"{W}/time_entries/{run['id']}/stop", headers=member).status_code == 400
    client.put(f"{W}/time_entries/{run['id']}", headers=member, json={"project_id": 150000421})
    assert client.patch(f"{W}/time_entries/{run['id']}/stop", headers=member).status_code == 200
    assert client.get("/tt/v1/session", headers=member).json()["workspaces"][0]["required_fields"] == ["project"]


@pytest.mark.parametrize("duration", [-1, 1800])
@pytest.mark.parametrize("project_fields", [{}, {"project_id": None}, {"pid": 0}])
def test_project_required_before_creating_entry(client, member, store, duration, project_fields):
    before = len(store.list("time_entries"))
    body = {"start": iso(now()), "duration": duration, **project_fields}
    response = client.post(f"{W}/time_entries", headers=member, json=body)
    assert response.status_code == 400
    assert response.json() == "Not recorded. Choose a project and try again."
    assert len(store.list("time_entries")) == before


def test_legacy_entry_can_be_edited_and_split_but_assigned_project_cannot_be_removed(client, member, store):
    root = f"{W}/time_entries"
    response = client.post(root, headers=member, json={
        "start": "2026-09-02T09:00:00Z", "duration": 1800, "project_id": 150000421,
    })
    entry_id = response.raise_for_status().json()["id"]
    path = f"{root}/{entry_id}"
    assert client.put(path, headers=member, json={"pid": None}).status_code == 400
    assert client.get(path, headers=member).json()["project_id"] == 150000421
    row = store.get("time_entries", entry_id)
    store.put("time_entries", {**row, "project_id": None})
    edited = client.put(path, headers=member, json={"description": "Historical", "project_id": None})
    assert edited.raise_for_status().json()["description"] == "Historical"
    split = client.post(f"/tt/v1/workspaces/{WID}/time_entries/{entry_id}/split", headers=member,
                        json={"at": "2026-09-02T09:10:00Z"}).raise_for_status().json()
    assert sum(entry["duration"] for entry in split) == 1800
    assert all(entry["project_id"] is None for entry in split)


@pytest.mark.parametrize("required", [False, True])
def test_legacy_running_split_and_duplicate_validate_new_project_first(client, member, store, required):
    if required:
        store.put("workspaces", {**store.get("workspaces", WID), "required_fields": ["project"]})
    entry = client.post(f"{W}/time_entries", headers=member, json={
        "start": iso(now() - timedelta(minutes=45)), "duration": -1, "project_id": 150000421,
    }).raise_for_status().json()
    original = {**store.get("time_entries", entry["id"]), "project_id": None}
    store.put("time_entries", original)
    base = f"/tt/v1/workspaces/{WID}/time_entries/{entry['id']}"
    at = iso(now() - timedelta(minutes=20))
    for action in ("split", "duplicate"):
        for bad in ({}, {"project_id": 9877}, {"project_id": 200000454}):
            rejected = client.post(f"{base}/{action}", headers=member, json={"at": at, **bad})
            assert rejected.status_code == (403 if bad.get("project_id") == 200000454 else 400)
            assert store.get("time_entries", entry["id"]) == original
    duplicate = client.post(f"{base}/duplicate", headers=member, json={"project_id": 150000421})
    assert duplicate.raise_for_status().json()["project_id"] == 150000421
    assert store.get("time_entries", entry["id"]) == original
    first, second = client.post(f"{base}/split", headers=member,
                                json={"at": at, "project_id": 150000421}).raise_for_status().json()
    assert first["project_id"] == (150000421 if required else None) and first["stop"] == second["start"]
    assert second["project_id"] == 150000421 and second["duration"] < 0


def test_legacy_share_waits_for_sender_to_assign_project(client, member, india, store):
    entry = client.post(f"{W}/time_entries", headers=member, json={
        "start": "2026-09-02T09:00:00Z", "duration": 1200, "project_id": 150000421,
        "shared_with_user_ids": [12100001],
    }).raise_for_status().json()
    store.put("time_entries", {**store.get("time_entries", entry["id"]), "project_id": None})
    share = f"/tt/v1/workspaces/{WID}/time_entries/{entry['id']}/share"
    assert client.post(share, headers=member, json={"user_ids": [12100001]}).status_code == 400
    inv, = client.get("/tt/v1/me/entry_invitations", headers=india).json()
    accept = f"/tt/v1/me/entry_invitations/{inv['id']}/accept"
    unavailable = client.post(accept, headers=india)
    assert unavailable.status_code == 400 and "sender" in unavailable.text
    client.put(f"{W}/time_entries/{entry['id']}", headers=member, json={"project_id": 150000421}).raise_for_status()
    copy = client.post(accept, headers=india).raise_for_status().json()["time_entry"]
    assert copy["project_id"] == 150000421


def test_shared_entry_invitation_flow(client, member, india):
    te = client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": "2026-09-23T10:00:00Z", "duration": 1800,
                                                                "description": "Client call", "shared_with_user_ids": [12100001]}).json()
    invs = client.get("/tt/v1/me/entry_invitations", headers=india).json()
    assert len(invs) == 1 and invs[0]["time_entry"]["id"] == te["id"] and invs[0]["sender_name"] == "Max Member"
    res = client.post(f"/tt/v1/me/entry_invitations/{invs[0]['id']}/accept", headers=india).json()
    copy = res["time_entry"]
    assert copy["user_id"] == 12100001 and copy["duration"] == 1800 and copy["description"] == "Client call"
    assert client.get("/tt/v1/me/entry_invitations", headers=india).json() == []


def test_goals_progress(client, member):
    from zoneinfo import ZoneInfo
    g = client.post("/tt/v1/me/goals", headers=member, json={"name": "Deep work", "target_seconds": 60, "recurrence": "daily",
                                                            "project_ids": [150000409]}).json()
    assert g["tracked_seconds"] == 0 and not g["met"]
    midnight = datetime.now(ZoneInfo("Europe/Madrid")).replace(hour=0, minute=0, second=0, microsecond=0)
    start = max(midnight + timedelta(seconds=1), now() - timedelta(minutes=30))  # always "today" for the member
    client.post(f"{W}/time_entries", headers=member, json={"start": start.astimezone(timezone.utc).isoformat(), "duration": 60,
                                                           "project_id": 150000409})
    g2 = client.get("/tt/v1/me/goals", headers=member).json()[0]
    assert g2["tracked_seconds"] == 60 and g2["met"] and g2["progress_pct"] == 100.0


def test_sse_stream_pushes_changes(client, member):
    since = time.time() - 1
    client.post(f"{W}/time_entries", headers=member, json={"project_id": 150000421, "start": iso(now()), "duration": -1, "description": "Live"})
    with client.stream("GET", "/tt/v1/stream", params={"since": since, "max_seconds": 1}, headers=member) as r:
        body = "".join(chunk for chunk in r.iter_text())
    assert "event: time_entries" in body and '"Live"' in body


def test_scheduled_report_runs_once_per_day(client, admin):
    rep = client.post(f"/tt/v1/workspaces/{WID}/saved_reports", headers=admin, json={
        "name": "Daily", "kind": "summary", "params": {"period": "this_week"}}).json()
    client.put(f"/tt/v1/workspaces/{WID}/saved_reports/{rep['id']}/schedule", headers=admin, json={"frequency": "daily"})
    first = client.post("/tt/v1/jobs/scheduled_reports", headers=admin).json()
    again = client.post("/tt/v1/jobs/scheduled_reports", headers=admin).json()
    assert len(first["ran"]) == 1 and again["ran"] == []


def test_review_fixes_groups_rounding_tags_csv(client, admin):
    g = client.post(f"{W}/groups", headers=admin, json={"name": "Design", "users": [4100001]}).json()
    wu = {w["uid"]: w for w in client.get(f"{W}/workspace_users", headers=admin).json()}
    assert g["id"] in wu[4100001]["group_ids"]
    client.put(f"{W}/groups/{g['id']}", headers=admin, json={"users": []})
    wu = {w["uid"]: w for w in client.get(f"{W}/workspace_users", headers=admin).json()}
    assert g["id"] not in wu[4100001]["group_ids"]
    client.post(f"{W}/time_entries", headers=admin, json={"project_id": 150000421, "start": "2026-09-21T09:00:00Z", "duration": 400})
    rows = client.post(f"/reports/api/v3/workspace/{WID}/search/time_entries", headers=admin, json={
        "start_date": "2026-09-21", "end_date": "2026-09-21", "rounding": 0, "rounding_minutes": 15}).json()
    assert rows[0]["time_entries"][0]["seconds"] == 0  # 6m40s rounds to nearest 15 min = 0
    client.post(f"{W}/time_entries", headers=admin, json={"project_id": 150000421, "start": "2026-09-22T09:00:00Z", "duration": 600, "tags": ["a", "b"]})
    res = client.post(f"/reports/api/v3/workspace/{WID}/summary/time_entries", headers=admin, json={
        "start_date": "2026-09-22", "end_date": "2026-09-22", "grouping": "tags"}).json()
    assert len(res["groups"]) == 2 and all(sum(s["seconds"] for s in gr["sub_groups"]) == 600 for gr in res["groups"])
    bad = "User,Email,Client,Project,Task,Description,Billable,Start date,Start time,End date,End time,Duration,Tags\nA,admin@example.com,,,,x,No,2026-13-40,09:00:00,,,01:00:00,\n"
    err = client.post(f"/tt/v1/workspaces/{WID}/import/csv", headers=admin, content=bad.encode()).json()["errors"][0]["error"]
    assert err.startswith("invalid date")


def test_invitation_list_and_revoke(client, admin, member):
    client.post("/api/v9/organizations/1200001/invitations", headers=admin,
                json={"emails": ["x@example.com"], "workspaces": [{"workspace_id": WID, "admin": False}]})
    invs = client.get(f"/tt/v1/workspaces/{WID}/invitations", headers=admin).json()
    assert [i["email"] for i in invs] == ["x@example.com"]
    assert client.get(f"/tt/v1/workspaces/{WID}/invitations", headers=member).status_code == 403
    client.delete(f"/tt/v1/workspaces/{WID}/invitations/{invs[0]['id']}", headers=admin)
    assert client.get(f"/tt/v1/workspaces/{WID}/invitations", headers=admin).json() == []


def test_iap_jwt_identity(client, monkeypatch):
    """Web mode trusts only a verified IAP assertion (audience checked) from the company domain."""
    from google.oauth2 import id_token
    from app.config import settings
    seen = {}

    def fake_verify(token, request, audience, certs_url):
        seen.update(audience=audience, certs=certs_url)
        if token != "good":
            raise ValueError("bad signature")
        return {"email": seen["email"]}

    monkeypatch.setattr(id_token, "verify_token", fake_verify)
    object.__setattr__(settings, "mode", "web")
    object.__setattr__(settings, "iap_audience", "/projects/1/locations/us-central1/services/timetracker-web")
    try:
        seen["email"] = "member@example.com"
        r = client.get("/tt/v1/session", headers={"x-goog-iap-jwt-assertion": "good"})
        assert r.status_code == 200 and r.json()["user"]["email"] == "member@example.com"
        assert seen["audience"].endswith("/timetracker-web") and "iap" in seen["certs"]
        assert client.get("/tt/v1/session", headers={"x-goog-iap-jwt-assertion": "forged"}).status_code == 403
        seen["email"] = "someone@gmail.com"
        assert client.get("/tt/v1/session", headers={"x-goog-iap-jwt-assertion": "good"}).status_code == 403
        assert client.get("/tt/v1/session").status_code == 403  # no assertion, no token
    finally:
        object.__setattr__(settings, "mode", "api")
        object.__setattr__(settings, "iap_audience", "")


def test_per_field_offline_merge(client, member):
    te = client.post(f"{W}/time_entries", headers=member, json={"start": "2026-09-24T09:00:00Z", "duration": 3600,
                                                                "description": "Draft", "project_id": 150000409}).json()
    base = {k: te[k] for k in ("description", "project_id", "start", "stop", "duration", "tag_ids", "billable")}
    # Device A (online) renames the entry.
    client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"description": "Final copy"})
    # Device B was offline, only changed the project, and replays its whole form with the old base.
    r = client.put(f"{W}/time_entries/{te['id']}", headers=member, json={
        **base, "project_id": 150000421, "_base": base})
    out = r.json()
    assert out["description"] == "Final copy" and out["project_id"] == 150000421  # both edits survive
    assert r.headers["X-TT-Merge-Applied"] == "project_id" and r.headers["X-TT-Merge-Kept-Server"] == "description"
    # Same field changed on both sides: the later write wins.
    r2 = client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"description": "Offline title",
                                                                         "_base": {"description": "Draft"}}).json()
    assert r2["description"] == "Offline title"
    # Without _base the response stays Toggl-identical (no merge headers).
    r3 = client.put(f"{W}/time_entries/{te['id']}", headers=member, json={"billable": False})
    assert "X-TT-Merge-Applied" not in r3.headers


def test_web_shell_versions_css_and_relative_script_imports(client):
    import re

    shell = client.get('/app/track')
    assert shell.status_code == 200
    assert shell.headers['cache-control'] == 'no-cache'
    version = re.search(r'/static/([a-f0-9]{16})/js/app\.js', shell.text).group(1)
    for file in ['js/app.js', 'js/timerbar.js', 'css/tracker.css']:
        release = client.get(f'/static/{version}/{file}')
        assert release.status_code == 200
        assert release.content == client.get(f'/static/{file}').content
    for prefix in (f"/static/{version}", "/static"):
        path = f"{prefix}/fonts/open-sans-400-700-latin.woff2"
        font = client.get(path)
        assert font.status_code == 200 and font.content.startswith(b"wOF2")
        assert font.headers["content-type"] == "font/woff2"
        assert client.head(path).headers["content-type"] == "font/woff2"
    assert f'/static/{version}/css/tracker.css' in shell.text
    assert client.get(f'/sw.js?assets={version}').headers['cache-control'] == 'no-cache'
