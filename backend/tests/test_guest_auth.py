from dataclasses import replace

import pytest

from app import auth, guest_auth
from app.seed import ORG, WID
from app.timeutil import iso, now
from test_portal_bridge import SECRET, signed_actor

EMAIL = "freelancer@example.net"
ELIGIBLE = "/tt/v1/guest/eligible"


@pytest.fixture
def guest_bridge(client, monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))

    def request(method, path, *, email=EMAIL, scope="time-tracker-guest", subject="google-12345", **kwargs):
        signed_path, _, query = path.partition("?")
        return client.request(method, path, headers={
            "X-TimeTracker-Actor": signed_actor(signed_path, query=query, email=email, method=method,
                                               scope=scope, subject=subject),
        }, **kwargs)
    return request


def invite(client, admin, *, email=EMAIL, elevated=False):
    return client.post(f"/api/v9/organizations/{ORG}/invitations", headers=admin, json={
        "emails": [email], "workspaces": [{"workspace_id": WID, "admin": elevated}],
    })


def test_external_email_excludes_mixed_case_internal_domain(monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, allowed_domain="Company.Test"))
    assert not guest_auth.external_email("employee@COMPANY.TEST")
    assert guest_auth.external_email("contractor@EXAMPLE.NET")


def test_guest_eligibility_requires_new_explicit_invitation_and_signed_scope(client, admin, store, guest_bridge):
    assert guest_bridge("GET", ELIGIBLE).status_code == 403
    assert invite(client, admin, elevated=True).status_code == 400
    old = {"id": store.next_id(), "status": "pending", "email": EMAIL, "workspaces": [{"workspace_id": WID}]}
    store.put("invitations", old)
    assert guest_bridge("GET", ELIGIBLE).status_code == 403
    new = invite(client, admin, email=EMAIL.upper())
    assert new.status_code == 200
    invitation_id = new.json()["data"][0]["invitation_id"]
    assert store.get("invitations", invitation_id)["external_guest"] is True
    assert guest_bridge("GET", ELIGIBLE, scope=None).status_code == 403
    assert guest_bridge("GET", ELIGIBLE, subject=None).status_code == 403
    assert guest_bridge("GET", ELIGIBLE, email="other@example.net").status_code == 403
    assert client.get(ELIGIBLE, headers=admin).status_code == 403
    assert guest_bridge("GET", ELIGIBLE).json() == {"eligible": True}
    assert store.get("invitations", invitation_id)["status"] == "pending"
    assert auth.user_by_email(store, EMAIL) is None
    assert client.delete(f"/tt/v1/workspaces/{WID}/invitations/{invitation_id}", headers=admin).status_code == 200
    assert guest_bridge("GET", ELIGIBLE).status_code == 403
    assert guest_bridge("GET", "/tt/v1/bootstrap").status_code == 403


def test_guest_tracks_own_time_only_and_loses_access_on_offboarding(client, admin, store, guest_bridge):
    assert invite(client, admin).status_code == 200
    assert guest_bridge("POST", "/tt/v1/api_token", json={}).status_code == 403
    assert auth.user_by_email(store, EMAIL) is None
    boot = guest_bridge("GET", "/tt/v1/bootstrap")
    assert boot.status_code == 200
    session = boot.json()["session"]
    uid = session["user"]["id"]
    assert session["guest"] and session["workspaces"][0]["admin"] is False
    assert guest_bridge("GET", "/tt/v1/session").json()["user"]["id"] == uid
    assert guest_bridge("GET", ELIGIBLE).status_code == 200
    assert guest_bridge("GET", ELIGIBLE, subject="replacement-google-account").status_code == 403
    assert guest_bridge("GET", "/tt/v1/session", subject="replacement-google-account").status_code == 403

    start = iso(now())
    root = f"/api/v9/workspaces/{WID}/time_entries"
    theirs = client.post(root, headers=admin, json={"project_id": 150000421, "start": start}).json()
    assert guest_bridge("POST", root, json={"project_id": 150000421, "start": start, "shared_with_user_ids": [theirs["user_id"]]}).status_code == 403
    assert guest_bridge("POST", root, json={"project_id": 150000421, "start": start, "tags": ["Guest-created tag"]}).status_code == 403
    ours = guest_bridge("POST", root, json={"project_id": 150000421, "description": "Guest timer", "start": start}).json()
    assert ours["user_id"] == uid
    assert guest_bridge("PATCH", f"{root}/{theirs['id']}/stop").status_code == 403
    assert guest_bridge("PATCH", f"{root}/{ours['id']}/stop").status_code == 200
    assert [row["id"] for row in guest_bridge("GET", "/api/v9/me/time_entries").json()] == [ours["id"]]
    assert guest_bridge("GET", f"/api/v9/me/time_entries/{theirs['id']}").status_code == 404
    assert guest_bridge("POST", f"/reports/api/v3/workspace/{WID}/search/time_entries", json={}).status_code == 403
    assert guest_bridge("POST", f"/api/v9/workspaces/{WID + 1}/time_entries", json={"start": start}).status_code == 403
    membership = store.list("workspace_users", uid=uid)[0]
    store.put("workspace_users", {**membership, "active": False})
    assert guest_bridge("GET", ELIGIBLE).status_code == 403
    assert guest_bridge("GET", "/api/v9/me/time_entries").status_code == 403


def test_guest_acceptance_keeps_existing_profile_and_time(client, admin, member, store, guest_bridge):
    user = auth.user_by_email(store, "member@example.com")
    store.put("users", {**user, "email": EMAIL})
    root = f"/api/v9/workspaces/{WID}/time_entries"
    existing = client.post(root, headers=member, json={"project_id": 150000421, "start": iso(now())}).json()
    assert guest_bridge("GET", ELIGIBLE).status_code == 403
    assert invite(client, admin).status_code == 200
    assert guest_bridge("GET", ELIGIBLE).status_code == 200
    assert guest_bridge("GET", "/tt/v1/session").json()["user"]["id"] == user["id"]
    assert guest_bridge("GET", "/api/v9/me/time_entries").json()[0]["id"] == existing["id"]
    assert len(store.list("users", email=EMAIL)) == 1


def test_guest_replay_requires_an_existing_invitation_registration(client, admin, store, guest_bridge):
    invitation_id = invite(client, admin).json()["data"][0]["invitation_id"]

    def path(uid, wid=WID, digit="1"):
        offline_id = "tmp-" + digit * 32
        return f"/api/v9/workspaces/{wid}/offline-replay/v1?expected_user_id={uid}&operation=create&offline_id={offline_id}"

    data = {"start": iso(now()), "description": "Guest replay", "project_id": 150000409}
    assert guest_bridge("POST", path(123), json=data).status_code == 403
    assert store.get("invitations", invitation_id)["status"] == "pending"
    assert not auth.user_by_email(store, EMAIL)

    session = guest_bridge("GET", "/tt/v1/session")
    assert session.status_code == 200
    uid = session.json()["user"]["id"]
    first = guest_bridge("POST", path(uid), json=data)
    assert first.status_code == 200, first.text
    assert first.json()["user_id"] == uid
    assert guest_bridge("POST", path(uid), json=data).json() == first.json()
    assert guest_bridge("POST", path(uid), subject="replacement-google-account", json=data).status_code == 403
    assert guest_bridge("POST", path(uid, wid=WID + 1), json=data).status_code == 403
    assert guest_bridge("POST", path(uid, digit="2"), json={**data, "tags": ["Guest-created tag"]}).status_code == 403
    assert len(store.list("offline_create_receipts")) == 1

    membership = store.list("workspace_users", uid=uid)[0]
    store.put("workspace_users", {**membership, "active": False})
    assert guest_bridge("POST", path(uid), json=data).status_code == 403


def test_guest_invitation_revocation_during_acceptance_is_atomic(client, admin, store, guest_bridge, monkeypatch):
    original = store.compare_and_put
    invitation_id = invite(client, admin).json()["data"][0]["invitation_id"]

    def revoke_first(steps):
        old = store.get("invitations", invitation_id)
        store.put("invitations", {**old, "status": "revoked"})
        return original(steps)

    with monkeypatch.context() as patch:
        patch.setattr(store, "compare_and_put", revoke_first)
        assert guest_bridge("GET", "/tt/v1/session").status_code == 403
    assert auth.user_by_email(store, EMAIL) is None
    assert not store.list("guest_registrations")
    assert invite(client, admin).status_code == 200
    assert guest_bridge("GET", "/tt/v1/session").status_code == 200
