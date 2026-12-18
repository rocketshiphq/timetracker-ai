from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier

import pytest

from app import auth
from app.seed import WID
from test_portal_bridge import SECRET, signed_actor

OFFLINE_ID = "tmp-" + "0a" * 16
START = "2026-09-21T12:00:00Z"
DRAFT = {"start": START, "duration": 900, "description": "Offline"}
BODY = {**DRAFT, "project_id": 150000409}
RECEIPTS = "offline_create_receipts"


def replay(client, headers, uid, body=BODY, *, wid=WID, offline_id=OFFLINE_ID, operation="create"):
    return client.post(f"/api/v9/workspaces/{wid}/offline-replay/v1", headers=headers, json=body, params={
        "operation": operation, "expected_user_id": uid, "offline_id": offline_id,
    })


def test_replay_missing_project_can_retry_same_offline_id(client, admin, store):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    rejected = replay(client, admin, uid, DRAFT)
    assert rejected.status_code == 400
    assert "Choose a project" in rejected.text
    assert not store.list(RECEIPTS)
    assert not store.list("time_entries", description="Offline")
    saved = replay(client, admin, uid)
    assert saved.status_code == 200
    assert replay(client, admin, uid).json() == saved.json()
    assert len(store.list(RECEIPTS)) == 1
    assert len(store.list("time_entries", description="Offline")) == 1


def test_replay_canonicalizes_create_and_does_not_duplicate(client, admin, store):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    payload = {**DRAFT, "pid": "150000409"}
    created = replay(client, admin, uid, payload)
    assert created.status_code == 200, created.text
    entry = created.json()
    assert entry["id"] > 0
    assert entry["user_id"] == uid
    assert entry["workspace_id"] == WID
    assert entry["project_id"] == 150000409
    assert entry["duration"] == 900
    second = replay(client, admin, uid, {**BODY, "project_id": 150000409, "workspace_id": WID, "user_id": uid})
    assert second.json() == entry
    assert replay(client, admin, uid, {**payload, "description": "Different"}).status_code == 409
    assert len(store.list(RECEIPTS)) == 1
    assert len(store.list("time_entries", description="Offline")) == 1
    assert len(store.list("audit_log", entity="time_entry", action="created", entity_id=entry["id"])) == 1

    ordinary = client.post(f"/api/v9/workspaces/{WID}/time_entries", headers=admin, json=payload).json()
    assert ordinary.keys() == entry.keys()
    assert ordinary["id"] != entry["id"]


@pytest.mark.parametrize("hard_delete", [False, True])
def test_replay_keeps_receipt_when_entry_is_gone(client, admin, store, hard_delete):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    created = replay(client, admin, uid).json()
    if hard_delete:
        store.delete("time_entries", created["id"])
    else:
        response = client.delete(f"/api/v9/workspaces/{WID}/time_entries/{created['id']}", headers=admin)
        assert response.status_code == 200
    assert replay(client, admin, uid).status_code == 410
    assert len(store.list(RECEIPTS)) == 1
    assert not [entry for entry in store.list("time_entries", description="Offline") if not entry.get("deleted_ts")]


def test_replay_scopes_ids_to_account_and_workspace(client, admin, member, store):
    admin_uid = client.get("/api/v9/me", headers=admin).json()["id"]
    member_uid = client.get("/api/v9/me", headers=member).json()["id"]
    other = WID + 10
    store.put("workspaces", {"id": other})
    assert replay(client, member, admin_uid).status_code == 409
    assert replay(client, member, member_uid, wid=other).status_code == 403
    assert not store.list(RECEIPTS)

    store.put("workspace_users", {"id": store.next_id(), "wid": other, "uid": member_uid})
    other_project = {**store.get("projects", BODY["project_id"]), "id": store.next_id(), "workspace_id": other}
    store.put("projects", other_project)
    assert replay(client, member, member_uid, wid=other).status_code == 400
    responses = [replay(client, admin, admin_uid), replay(client, member, member_uid),
                 replay(client, member, member_uid, {**BODY, "project_id": other_project["id"]}, wid=other)]
    assert [response.status_code for response in responses] == [200, 200, 200]
    assert len({response.json()["id"] for response in responses}) == 3
    assert len(store.list(RECEIPTS)) == 3
    membership = store.list("workspace_users", wid=WID, uid=member_uid)[0]
    store.put("workspace_users", {**membership, "active": False})
    assert replay(client, member, member_uid).status_code == 403


def test_replay_enforces_create_only_self_and_scope_before_mutations(client, admin, store):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    assert replay(client, {}, uid).status_code == 401
    assert replay(client, admin, 0).status_code == 400
    assert replay(client, admin, uid, offline_id=OFFLINE_ID.upper()).status_code == 400
    assert replay(client, admin, uid, operation="update").status_code == 400
    assert replay(client, admin, uid, ["start", START]).status_code == 400
    assert replay(client, admin, uid, {**BODY, "user_id": uid + 1}).status_code == 403
    assert replay(client, admin, uid, {**BODY, "shared_with_user_ids": [uid + 1]}).status_code == 403
    assert replay(client, admin, uid, {**BODY, "workspace_id": WID + 1}).status_code == 400
    assert replay(client, admin, uid, {**BODY, "project_id": 9877}).status_code == 400
    assert not store.list("time_entries", description="Offline")
    assert not store.list(RECEIPTS)


def test_concurrent_replay_commits_one_entry_and_one_new_tag(client, admin, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    barrier = Barrier(2)
    original = store.compare_and_put

    def converge(steps, **kwargs):
        if any(kind == RECEIPTS for kind, *_ in steps):
            barrier.wait(timeout=5)
        return original(steps, **kwargs)

    monkeypatch.setattr(store, "compare_and_put", converge)
    payload = {**BODY, "tags": ["Offline tag"]}
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = list(pool.map(lambda _: replay(client, admin, uid, payload), range(2)))
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    assert first.json()["tags"] == ["Offline tag"]
    assert len(store.list("tags", name="Offline tag")) == 1
    assert len(store.list("time_entries", description="Offline")) == len(store.list(RECEIPTS)) == 1


def test_replay_rejects_membership_revoked_before_commit(client, admin, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    membership = store.list("workspace_users", wid=WID, uid=uid)[0]
    original = store.compare_and_put

    def revoke(steps, **kwargs):
        store.put("workspace_users", {**membership, "active": False})
        return original(steps, **kwargs)

    monkeypatch.setattr(store, "compare_and_put", revoke)
    assert replay(client, admin, uid, {**BODY, "tags": ["Unwritten"]}).status_code == 403
    assert not store.list("time_entries", description="Offline")
    assert not store.list("tags", name="Unwritten")
    assert not store.list(RECEIPTS)


def test_replay_does_not_reactivate_company_membership(client, member, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=member).json()["id"]
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    membership = store.list("workspace_users", wid=WID, uid=uid)[0]
    store.put("workspace_users", {**membership, "active": False})
    path = f"/api/v9/workspaces/{WID}/offline-replay/v1"
    query = f"operation=create&expected_user_id={uid}&offline_id={OFFLINE_ID}"
    headers = {"X-TimeTracker-Actor": signed_actor(path, method="POST", query=query)}
    assert client.post(f"{path}?{query}", headers=headers, json=BODY).status_code == 403
    assert store.get("workspace_users", membership["id"])["active"] is False
    assert not store.list(RECEIPTS)


def test_replay_does_not_use_a_cached_admin_role(client, admin, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    old_member = store.list("workspace_users", wid=WID, uid=uid)[0]
    store.put("workspace_users", {**old_member, "admin": False, "role": "user"})
    original = store.list

    def stale_membership(kind, *, fresh=False, **filters):
        if kind == "workspace_users" and filters == {"wid": WID, "uid": uid} and not fresh:
            return [old_member]
        return original(kind, fresh=fresh, **filters)

    monkeypatch.setattr(store, "list", stale_membership)
    assert replay(client, admin, uid, {**BODY, "project_id": 200000454}).status_code == 403
    assert not store.list("time_entries", description="Offline")
    assert not store.list(RECEIPTS)


def test_replay_rechecks_project_membership_at_commit(client, member, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=member).json()["id"]
    project_id = 200000454
    project_membership = {"id": store.next_id(), "workspace_id": WID, "user_id": uid, "project_id": project_id}
    store.put("project_users", project_membership)
    original = store.compare_and_put

    def revoke(steps, **kwargs):
        store.delete("project_users", project_membership["id"])
        return original(steps, **kwargs)

    monkeypatch.setattr(store, "compare_and_put", revoke)
    payload = {**BODY, "project_id": project_id}
    assert replay(client, member, uid, payload).status_code == 503
    assert replay(client, member, uid, payload).status_code == 403
    assert not store.list("time_entries", description="Offline")
    assert not store.list(RECEIPTS)


def test_replay_retries_a_failed_audited_transaction(client, admin, store, monkeypatch):
    uid = client.get("/api/v9/me", headers=admin).json()["id"]
    original = store.compare_and_put

    def fail_audit_transaction(steps, **kwargs):
        if any(kind == "audit_log" for kind, *_ in steps):
            raise RuntimeError("Simulated storage error committing audit log")
        return original(steps, **kwargs)

    payload = {**BODY, "tags": ["Audited offline tag"]}
    with monkeypatch.context() as patch:
        patch.setattr(store, "compare_and_put", fail_audit_transaction)
        with pytest.raises(RuntimeError, match="Simulated storage error"):
            replay(client, admin, uid, payload)
    assert not store.list(RECEIPTS)
    assert not store.list("time_entries", description="Offline")
    assert not store.list("tags", name="Audited offline tag")

    created = replay(client, admin, uid, payload)
    assert created.status_code == 200
    assert replay(client, admin, uid, payload).json() == created.json()
    entry = created.json()
    assert len(store.list("audit_log", entity="time_entry", action="created", entity_id=entry["id"])) == 1
    assert len(store.list("audit_log", entity="tag", action="created", entity_id=entry["tag_ids"][0])) == 1
