"""Allow explicitly invited external members to use the browser timer."""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from . import auth
from .api_v9 import store_dep
from .domain import ApiError
from .store import Store
from .timeutil import iso, now

router = APIRouter(prefix="/tt/v1/guest")
_REGISTRATIONS = "guest_registrations"
_ELIGIBLE = "/tt/v1/guest/eligible"


def external_email(email: str) -> bool:
    return (re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email) is not None
            and not email.casefold().endswith("@" + auth.settings.allowed_domain.casefold()))


def _workspace(invitation: dict | None, email: str) -> int | None:
    if not invitation or invitation.get("email") != email or invitation.get("external_guest") is not True:
        return None
    items = invitation.get("workspaces") or []
    if len(items) != 1 or items[0].get("admin"):
        return None
    wid = items[0].get("workspace_id")
    return wid if type(wid) is int and wid > 0 else None


def _active_membership(store: Store, uid: int, wid: int) -> dict | None:
    members = [row for row in store.list("workspace_users", fresh=True, uid=uid)
               if row.get("active", True) and not row.get("inactive")]
    if (len(members) != 1 or members[0]["wid"] != wid or members[0].get("admin")
            or members[0].get("role") in ("admin", "owner")):
        return None
    return members[0]


def _pending(store: Store, email: str) -> tuple[dict, dict | None, dict | None] | None:
    invites = [invite for invite in store.list("invitations", email=email)
               if invite.get("status") == "pending" and _workspace(invite, email)]
    if not invites:
        return None
    matches = [row for row in store.list("users", fresh=True)
               if email in [address.casefold() for address in [row.get("email") or "", *row.get("alt_emails", [])]]]
    if len(matches) > 1:
        return None
    user = next(iter(matches), None)
    if user and (user.get("email", "").casefold() != email or not user.get("active", True)):
        return None
    for invite in invites:
        wid = _workspace(invite, email)
        member = _active_membership(store, user["id"], wid) if user else None
        if not user or member:
            return invite, user, member
    return None


def _registration(store: Store, email: str) -> tuple[dict | None, dict | None]:
    record = store.get(_REGISTRATIONS, auth.hash_token(email))
    invitation = store.get("invitations", record["invitation_id"]) if record else None
    return record, invitation


def _member(store: Store, record: dict) -> dict | None:
    user = store.get("users", record["user_id"], fresh=True)
    if (not user or user.get("email", "").casefold() != record["email"] or not user.get("active", True)
            or not _active_membership(store, user["id"], record["wid"])):
        return None
    return {**user, "time_tracker_guest": True, "default_workspace_id": record["wid"]}


def _eligible(store: Store, email: str, subject: str) -> bool:
    record, invitation = _registration(store, email)
    if not record:
        return _pending(store, email) is not None
    return (record["subject"] == subject and _workspace(invitation, email) == record["wid"]
            and invitation.get("status") == "accepted" and _member(store, record) is not None)


def _identity(actor: dict | None) -> tuple[str, str]:
    if actor and actor.get("scope") == "time-tracker-guest":
        email = actor["email"].strip().casefold()
        subject = actor.get("sub")
        if external_email(email) and isinstance(subject, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", subject):
            return email, subject
    raise ApiError(403, "A current invitation for this email is required")


@router.get("/eligible")
def eligibility(request: Request, store: Store = Depends(store_dep)):
    bridge = auth.settings.mode == "web" and auth.settings.portal_bridge_secret
    actor = auth._portal_actor(request) if bridge and not request.headers.get("Authorization") else None
    email, subject = _identity(actor)
    if not _eligible(store, email, subject):
        raise ApiError(403, "A current invitation for this email is required")
    return JSONResponse({"eligible": True}, headers={"Cache-Control": "private, no-store"})


def _allow(request: Request, wid: int) -> bool:
    path, method = request.url.path, request.method
    if method == "GET" and path in {"/tt/v1/bootstrap", "/tt/v1/session", "/api/v9/me",
                                   "/api/v9/me/preferences", "/api/v9/me/favorites", "/api/v9/me/projects",
                                   "/api/v9/me/clients", "/api/v9/me/tags", "/api/v9/me/tasks",
                                   "/api/v9/me/time_entries", "/api/v9/me/time_entries/running",
                                   "/api/v9/me/time_entries/current", "/tt/v1/me/overlaps",
                                   "/tt/v1/reminders/status"}:
        return True
    if path in {"/api/v9/me/preferences", "/api/v9/me/favorites"} and method in {"POST", "PUT"}:
        return True
    if method == "DELETE" and re.fullmatch(r"/api/v9/me/favorites/\d+", path):
        return True
    if method == "GET" and re.fullmatch(r"/api/v9/me/time_entries/\d+", path):
        return True
    entries = f"/api/v9/workspaces/{wid}/time_entries"
    if method == "POST" and path in {entries, f"/api/v9/workspaces/{wid}/offline-replay/v1"}:
        return True
    if method in {"PUT", "DELETE"} and re.fullmatch(entries + r"/\d+", path):
        return True
    return method == "PATCH" and re.fullmatch(entries + r"/\d+(?:/stop)?", path) is not None


def _accept(store: Store, email: str, subject: str, candidate: tuple[dict, dict | None, dict | None]):
    invitation, existing, member = candidate
    key, wid = auth.hash_token(email), _workspace(invitation, email)
    at = iso(now())
    uid = existing["id"] if existing else store.next_id()
    mid = member["id"] if member else store.next_id()
    new_user = None if existing else {
        "id": uid, "email": email, "fullname": email.split("@")[0], "timezone": auth.settings.default_timezone,
        "beginning_of_week": 1, "active": True, "default_workspace_id": wid, "created_at": at, "at": at,
    }
    new_member = None if member else {
        "id": mid, "wid": wid, "uid": uid, "admin": False, "active": True,
        "inactive": False, "group_ids": [], "at": at,
    }
    record = {"id": key, "email": email, "subject": subject, "invitation_id": invitation["id"],
              "wid": wid, "user_id": uid}
    store.compare_and_put([
        (_REGISTRATIONS, key, None, record),
        ("invitations", invitation["id"], invitation, {**invitation, "status": "accepted"}),
        ("users", uid, existing, new_user),
        ("workspace_users", mid, member, new_member),
    ])


def guest_user(request: Request, store: Store, actor: dict, *, allow_provisioning: bool = True) -> dict:
    email, subject = _identity(actor)
    invalid = ApiError(403, "A current invitation for this email is required")
    record, invitation = _registration(store, email)
    if not record and allow_provisioning:
        candidate = _pending(store, email)
        if not candidate or not _allow(request, _workspace(candidate[0], email)):
            raise invalid
        _accept(store, email, subject, candidate)
        record, invitation = _registration(store, email)
    if (not record or record["subject"] != subject or _workspace(invitation, email) != record["wid"]
            or invitation.get("status") != "accepted" or not _allow(request, record["wid"])):
        raise invalid
    user = _member(store, record)
    if not user:
        raise invalid
    return user
