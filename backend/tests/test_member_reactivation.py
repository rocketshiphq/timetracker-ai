from dataclasses import replace

import pytest

from app import auth
from app.seed import ORG, WID
from test_portal_bridge import SECRET, signed_actor

UID = 13100001
WUID = 22000001
EMAIL = "member@example.com"
MEMBERS = f"/api/v9/workspaces/{WID}/workspace_users"
REACTIVATE = f"{MEMBERS}/{WUID}"
INVITE = f"/api/v9/organizations/{ORG}/invitations"


@pytest.fixture
def imported_member(client, store):
    account = {**store.get("users", UID), "source": "toggl-import", "toggl_user_id": UID, "active": False}
    membership = {**store.get("workspace_users", WUID), "source": "toggl-import", "email": EMAIL,
                  "active": False, "inactive": False}
    store.put("users", account)
    store.put("workspace_users", membership)
    return account, membership


def test_reactivate_restores_imported_account_and_retains_history(
    imported_member, client, store, admin, india, monkeypatch,
):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    session = "/tt/v1/session"
    work_session = {"X-TimeTracker-Actor": signed_actor(session, email=EMAIL)}
    # The existing account wins over any stale invitation, including an invitation with a different role.
    stale = {"id": 900, "email": EMAIL, "status": "pending", "workspaces": [{"workspace_id": WID, "admin": True}]}
    store.put("invitations", stale)
    before_entries = store.list("time_entries", user_id=UID)
    assert before_entries
    before_users = store.list("users")
    rows = client.get(MEMBERS, headers=admin).json()
    assert next(row for row in rows if row["uid"] == UID)["account_active"] is False
    assert client.put(REACTIVATE, headers=india, json={"reactivate": True}).status_code == 403

    response = client.put(REACTIVATE, headers=admin, json={"reactivate": True, "admin": True})
    assert response.status_code == 200
    assert response.json()["uid"] == UID
    assert response.json()["admin"] is False
    assert client.get(session, headers=work_session).status_code == 200
    assert store.list("time_entries", user_id=UID) == before_entries
    assert len(store.list("users")) == len(before_users)
    account, membership = imported_member
    restored = store.get("users", UID)
    assert restored == {**account, "active": True, "at": restored["at"],
                        "first_company_signin_at": restored["first_company_signin_at"]}
    assert store.get("workspace_users", WUID) == {
        **membership, "active": True, "at": store.get("workspace_users", WUID)["at"],
    }
    assert store.get("invitations", 900) == stale
    audit, = store.list("audit_log", entity_id=WUID)
    assert audit["before"]["account_active"] is False
    assert audit["after"]["account_active"] is True


@pytest.mark.parametrize("reason", ["native", "former", "duplicate", "other_workspace", "identity_mismatch"])
def test_scoped_admin_cannot_reactivate_an_ambiguous_or_nonimported_account(
    reason, imported_member, client, store, admin,
):
    account, membership = imported_member
    if reason == "native":
        account["source"] = "native"
    elif reason == "former":
        account["former_member"] = True
    elif reason == "duplicate":
        store.put("users", {**account, "id": 555})
    elif reason == "other_workspace":
        store.put("workspace_users", {**membership, "id": 555, "wid": WID + 10})
    else:
        membership["email"] = "another@example.com"
    store.put("users", account)
    store.put("workspace_users", membership)
    assert client.put(REACTIVATE, headers=admin, json={"reactivate": True}).status_code == 409
    assert store.get("users", UID) == account
    assert store.get("workspace_users", WUID) == membership


@pytest.mark.parametrize("concurrent_change", ["new_membership", "duplicate_alias", "admin_revoked"])
def test_reactivation_rechecks_scope_and_permissions_inside_write(
    concurrent_change, imported_member, client, store, admin, monkeypatch,
):
    account, membership = imported_member
    alias = "work.alias@example.com"
    account["alt_emails"] = [alias]
    store.put("users", account)
    compare = store.compare_and_put

    def change_first(steps, **kwargs):
        if concurrent_change == "new_membership":
            store.put("workspace_users", {**membership, "id": 555, "wid": WID + 10})
        elif concurrent_change == "duplicate_alias":
            store.put("users", {**account, "id": 555, "email": alias.upper(), "alt_emails": []})
        else:
            store.put("workspace_users", {**store.get("workspace_users", 22000000), "admin": False})
        return compare(steps, **kwargs)

    monkeypatch.setattr(store, "compare_and_put", change_first)
    assert client.put(REACTIVATE, headers=admin, json={"reactivate": True}).status_code == 409
    assert store.get("users", UID) == account
    assert store.get("workspace_users", WUID) == membership


def test_rejects_disabled_company_alias_and_does_not_partially_invite(imported_member, client, store, admin):
    account, _ = imported_member
    alias = "work.alias@example.com"
    store.put("users", {**account, "alt_emails": [alias]})
    invitation = {"emails": ["new@example.com", alias.upper()], "workspaces": [{"workspace_id": WID}]}
    response = client.post(INVITE, headers=admin, json=invitation)
    assert response.status_code == 409
    assert "Use Reactivate on the Members page" in response.text
    assert store.list("invitations") == []
    invitation["emails"].pop()
    assert client.post(INVITE, headers=admin, json=invitation).status_code == 200


def test_workspace_only_reactivation_keeps_normal_admin_controls(client, store, admin, member):
    membership = store.get("workspace_users", WUID)
    store.put("workspace_users", {**membership, "active": False, "inactive": True})
    assert client.get("/api/v9/me", headers=member).status_code == 403
    response = client.put(REACTIVATE, headers=admin, json={"reactivate": True})
    assert response.status_code == 200
    assert client.get("/api/v9/me", headers=member).status_code == 200


def test_company_signin_restores_history_as_regular_recorder(imported_member, client, store, monkeypatch):
    account, membership = imported_member
    alias = "work.alias@example.com"
    store.put("users", {**account, "alt_emails": [alias], "is_admin": True})
    store.put("workspace_users", {**membership, "admin": True, "role": "owner", "group_ids": [77]})
    store.put("project_users", {"id": 511, "project_id": 88, "workspace_id": WID, "user_id": UID})
    store.put("calendar_connections", {"id": UID, "user_id": UID})
    store.put("team_members", {"id": "test-inactive", "email": alias, "is_active": False})
    token = auth.issue_token(store, UID)
    history = store.list("time_entries", user_id=UID)
    roster = store.list("team_members")
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    session = "/tt/v1/session"
    headers = {"X-TimeTracker-Actor": signed_actor(session, email=alias.upper())}
    assert client.get(session, headers=headers).is_success
    stamp = store.get("users", UID)["first_company_signin_at"]
    assert client.get(session, headers=headers).is_success
    assert store.get("users", UID)["first_company_signin_at"] == stamp
    assert store.get("workspace_users", WUID)["role"] == "user"
    assert store.get("workspace_users", WUID)["group_ids"] == []
    assert store.get("users", UID)["is_admin"] is False
    assert store.get("project_users", 511) is None
    assert store.get("calendar_connections", UID) is None
    assert auth.user_by_token(store, token) is None
    assert store.list("team_members") == roster
    assert store.list("time_entries", user_id=UID) == history
    path = f"/api/v9/workspaces/{WID}/time_entries"
    response = client.post(path, headers={"X-TimeTracker-Actor": signed_actor(path, email=alias, method="POST")},
                           json={"description": "Work", "start": "2026-12-01T10:00:00Z", "duration": 60, "project_id": 150000421})
    assert response.is_success and response.json()["user_id"] == UID


def test_new_company_identity_can_record_without_invitation(client, store, monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    path = f"/api/v9/workspaces/{WID}/time_entries"
    email = "new@example.com"
    response = client.post(path, headers={"X-TimeTracker-Actor": signed_actor(path, email=email, method="POST")},
                           json={"description": "First entry", "start": "2026-12-01T10:00:00Z", "duration": 60, "project_id": 150000421})
    assert response.is_success
    user, = store.list("users", email=email)
    member, = store.list("workspace_users", uid=user["id"])
    assert response.json()["user_id"] == user["id"] and member["admin"] is False


def test_add_company_workspace_preserves_existing_other_access(client, store, monkeypatch):
    other = WID + 10
    store.put("workspace_users", {**store.get("workspace_users", WUID), "wid": other})
    token = auth.issue_token(store, UID)
    store.put("slack_links", {"id": "legitimate", "user_id": UID})
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    path = "/api/v9/me"
    assert client.get(path, headers={"X-TimeTracker-Actor": signed_actor(path)}).is_success
    assert auth.user_by_token(store, token)
    assert store.get("slack_links", "legitimate")
    assert len(store.list("workspace_users", uid=UID)) == 2
