"""Authentication.

* API clients (scripts, Mac app, extension): HTTP Basic ``<api_token>:api_token``,
  exactly like Toggl, so existing consumers only change base URL and token.
  Tokens are per user; only their SHA-256 is stored.
* Web service (TT_MODE=web) sits behind Google Identity-Aware Proxy restricted
  to the company domain. The signed IAP JWT is verified and mapped to the user
  by email. Local development requires TT_DEV_AUTH_ENABLED and TT_DEV_USER_EMAIL.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import secrets

from fastapi import Request

from .config import settings
from .domain import ApiError, is_admin, require_member
from .store import Store
from .timeutil import iso, now


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


REPORT_TOKEN_PREFIX = "tt-report-"
PERSONAL_TOKEN_PREFIX = "tt-personal-"
PERSONAL_TOKEN_SECONDS = 30 * 24 * 60 * 60
PERSONAL_TOKENS = "personal_tokens"
# Desktop launcher sign-in platforms; the open-source edition has none.
LAUNCHER_PLATFORMS: tuple[str, ...] = ()


def issue_token(store: Store, user_id: int, label: str = "default", *, reporting_workspace: int | None = None) -> str:
    """Create a new API token for a user. Returns the plaintext once; stores only the hash."""
    token = secrets.token_hex(16)
    record = {"id": hash_token(token), "token_hash": hash_token(token), "user_id": int(user_id),
              "label": label, "created_at": iso(now()), "revoked": False}
    if reporting_workspace is None:
        store.put("api_tokens", record)
    else:
        token = REPORT_TOKEN_PREFIX + token
        record.update(id=hash_token(token), token_hash=hash_token(token), reporting_workspace=reporting_workspace)
        store.put("reporting_tokens", record)
    return token


def revoke_tokens(store: Store, user_id: int, label: str | None = None) -> int:
    n = 0
    collections = ("api_tokens", PERSONAL_TOKENS) if label is None or label in LAUNCHER_PLATFORMS else ("api_tokens",)
    for collection in collections:
        for t in store.list(collection, user_id=int(user_id)):
            if not t.get("revoked") and (label is None or t.get("label") == label):
                t["revoked"] = True
                store.put(collection, t)
                n += 1
    return n




def active_user(store: Store, user: dict | None) -> dict | None:
    """Authentication needs a globally enabled account and an active membership."""
    if not user or not user.get("active", True):
        return None
    wids = [m["wid"] for m in store.list("workspace_users", uid=user["id"])
            if m.get("active", True) and not m.get("inactive")]
    if not wids:
        return None
    if user.get("default_workspace_id") not in wids:
        return {**user, "default_workspace_id": min(wids)}
    return user


def _reporting_request(request: Request | None, workspace: int) -> bool:
    if request is None:
        return False
    path = request.url.path
    if request.method == "GET":
        if path == "/reports/api/v2/details":
            return (request.query_params.get("workspace_id") or str(settings.default_workspace_id)) == str(workspace)
        return path in {
            f"/api/v9/workspaces/{workspace}/{resource}"
            for resource in ("users", "workspace_users", "projects", "clients", "tags", "groups")
        }
    return request.method == "POST" and path in {
        f"/reports/api/v3/workspace/{workspace}/{report}/time_entries"
        for report in ("summary", "search", "weekly")
    }


def user_by_token(store: Store, token: str, request: Request | None = None) -> dict | None:
    if token.startswith(PERSONAL_TOKEN_PREFIX):
        return None
    reporting = token.startswith(REPORT_TOKEN_PREFIX)
    rec = store.get("reporting_tokens" if reporting else "api_tokens", hash_token(token))
    if not rec or rec.get("revoked"):
        return None
    if reporting and not _reporting_request(request, rec["reporting_workspace"]):
        return None
    return active_user(store, store.get("users", rec["user_id"]))


def user_emails(user: dict) -> set[str]:
    return {a.strip().casefold() for a in (user.get("email") or "", *(user.get("alt_emails") or []))}


def user_by_email(store: Store, email: str) -> dict | None:
    email = (email or "").strip().casefold()
    return next((u for u in store.list("users") if email in user_emails(u)), None)


def _company_signin(store: Store, email: str, *, allow_provisioning: bool = True) -> dict:
    """A verified company identity may record time in the company workspace."""
    email = email.strip().casefold()
    wid = settings.default_workspace_id
    for attempt in range(3):
        fresh = not allow_provisioning or attempt > 0
        matches = [u for u in store.list("users", fresh=fresh) if email in user_emails(u)]
        if len(matches) > 1:
            raise ApiError(409, "Multiple Time Tracker profiles match this account. Ask an admin to link them.")
        account = matches[0] if matches else None
        if not allow_provisioning and account is None:
            raise ApiError(403, "An active Time Tracker account is required")
        uid = account["id"] if account else store.next_id()
        memberships = store.list("workspace_users", uid=uid, fresh=fresh)
        targets = [m for m in memberships if m["wid"] == wid]
        if len(targets) > 1:
            raise ApiError(409, "Multiple workspace memberships match this account. Ask an admin to link them.")
        member = targets[0] if targets else None
        enabled = account and account.get("active", True)
        has_access = enabled and member and member.get("active", True) and not member.get("inactive")
        if has_access and (not allow_provisioning or account.get("first_company_signin_at")):
            return account if account.get("default_workspace_id") in {m["wid"] for m in memberships
                if m.get("active", True) and not m.get("inactive")} else {**account, "default_workspace_id": wid}
        if not allow_provisioning:
            raise ApiError(403, "An active Time Tracker account is required")

        if not store.get("workspaces", wid):
            raise ApiError(503, "Company workspace is temporarily unavailable")
        stamp = iso(now())
        user = dict(account) if account else {
            "id": uid, "email": email, "fullname": email.split("@")[0].replace(".", " ").title(),
            "timezone": settings.default_timezone, "beginning_of_week": 1, "created_at": stamp,
        }
        if not user.get("first_company_signin_at"):
            user["first_company_signin_at"] = stamp
        user.update(active=True, at=stamp)
        active_wids = {m["wid"] for m in memberships if m.get("active", True) and not m.get("inactive")}
        if not enabled or user.get("default_workspace_id") not in active_wids:
            user["default_workspace_id"] = wid
        if not enabled:
            user["is_admin"] = False
        steps = [("users", uid, account, user)]
        guards = [
            ("users", {}, lambda rows: [u for u in rows if email in user_emails(u)] == matches),
            ("workspace_users", {"uid": uid}, lambda rows: sorted(rows, key=lambda m: m["id"])
             == sorted(memberships, key=lambda m: m["id"])),
        ]
        deletes = []
        # An explicit invitation can set the initial roles of a new user. A stale
        # invite must never reinstate privileges on a returning, disabled account.
        invitations = [i for i in store.list("invitations", email=email, fresh=True)
                       if i.get("status") == "pending" and not i.get("external_guest")]
        initial_workspaces = {wid: False}
        if account is None:
            for invitation in invitations:
                for grant in invitation.get("workspaces") or []:
                    initial_workspaces[int(grant["workspace_id"])] = bool(grant.get("admin"))
                steps.append(("invitations", invitation["id"], invitation, {**invitation, "status": "accepted"}))
        if not has_access:
            for granted_wid, admin in initial_workspaces.items():
                previous = member if granted_wid == wid else None
                membership = {**(previous or {}), "id": previous["id"] if previous else store.next_id(),
                              "uid": uid, "wid": granted_wid, "active": True, "inactive": False,
                              "admin": admin, "role": "admin" if admin else "user", "group_ids": [],
                              "organization_admin": False, "workspace_admin": admin, "at": stamp}
                steps.append(("workspace_users", membership["id"], previous, membership))
        if account and not has_access:
            _retire_old_access(store, uid, wid, steps, guards, deletes, dormant=not enabled or not active_wids)
            if not enabled:
                connection = store.get("calendar_connections", uid, fresh=True)
                steps.append(("calendar_connections", uid, connection, None))
                if connection:
                    deletes.append(("calendar_connections", uid))
                prefs = store.get("preferences", uid, fresh=True)
                if prefs and prefs.get("values", {}).get("calendar_ics_urls"):
                    steps.append(("preferences", uid, prefs, {**prefs, "values": {**prefs["values"], "calendar_ics_urls": []}}))
                for m in memberships:
                    if m["wid"] != wid and m.get("active", True) and not m.get("inactive"):
                        steps.append(("workspace_users", m["id"], m, {**m, "active": False, "inactive": True}))
        if store.compare_and_put(steps, guards=guards, deletes=deletes):
            from . import events
            for kind, _, previous, created in steps:
                if kind == "workspace_users" and previous is None:
                    events.emit(store, created["wid"], user, "created", "workspace_user", None, {"id": uid, "email": email})
            return user
    raise ApiError(409, "Your workspace access changed during sign-in. Please refresh and try again.")


def _retire_old_access(store, uid, wid, steps, guards, deletes, *, dormant):
    """Automatic admission grants regular membership, without reviving old credentials or project ACLs."""
    for kind in ("api_tokens", "personal_tokens", "reporting_tokens", "desktop_grants", "personal_grants",
                 "slack_links", "project_users"):
        filters = {"user_id": uid}
        if kind == "project_users":
            filters["workspace_id"] = wid
        elif not dormant:
            scope = {"personal_grants": "personal_workspace", "personal_tokens": "personal_workspace",
                     "reporting_tokens": "reporting_workspace"}.get(kind)
            if not scope:
                continue  # These credentials still provide legitimate access in another workspace.
            filters[scope] = wid
        records = store.list(kind, fresh=True, **filters)
        guards.append((kind, filters, lambda rows, expected=records:
                       sorted(rows, key=lambda r: r["id"]) == sorted(expected, key=lambda r: r["id"])))
        for record in records:
            if kind in ("slack_links", "project_users"):
                deletes.append((kind, record["id"]))
            else:
                disabled = "used" if kind.endswith("_grants") else "revoked"
                if not record.get(disabled):
                    steps.append((kind, record["id"], record, {**record, disabled: True}))


def _basic_token(request: Request) -> str | None:
    h = request.headers.get("authorization") or ""
    if h.lower().startswith("basic "):
        try:
            raw = base64.b64decode(h[6:].strip()).decode()
        except Exception:
            return None
        user, _, pw = raw.partition(":")
        # Toggl accepts "<token>:api_token"; also accept "api_token:<token>" defensively.
        if pw == "api_token":
            return user
        if user == "api_token":
            return pw
        return None
    if h.lower().startswith("bearer "):
        return h[7:].strip()
    return None




def _portal_actor(request: Request) -> dict | None:
    header = request.headers.get("x-timetracker-actor", "")
    if len(header) > 8192 or not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", header):
        return None
    payload, signature = header.split(".")
    digest = hmac.digest(settings.portal_bridge_secret.encode(), payload.encode(), "sha256")
    expected = base64.urlsafe_b64encode(digest).decode().rstrip("=")
    if not hmac.compare_digest(signature, expected):
        return None
    try:
        actor = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        query = request.scope.get("query_string", b"").decode("ascii")
    except (ValueError, UnicodeError):
        return None
    if not isinstance(actor, dict) or type(actor.get("iat")) is not int or type(actor.get("exp")) is not int:
        return None
    iat, exp = actor["iat"], actor["exp"]
    now_seconds = int(time.time())
    if not (iat - 5 <= now_seconds < exp and 0 < exp - iat <= 45):
        return None
    if not settings.portal_issuer or (
        actor.get("iss"), actor.get("aud"), actor.get("method"), actor.get("path"), actor.get("query")
    ) != (settings.portal_issuer, "timetracker-web", request.method, request.url.path, query):
        return None
    email = actor.get("email")
    return actor if isinstance(email, str) and email else None


def _iap_email(request: Request) -> str | None:
    if settings.mode != "web":
        return None
    assertion = request.headers.get("x-goog-iap-jwt-assertion")
    if assertion and settings.iap_audience:
        from google.auth.transport import requests as greq
        from google.oauth2 import id_token
        try:
            claims = id_token.verify_token(assertion, greq.Request(), audience=settings.iap_audience,
                                           certs_url="https://www.gstatic.com/iap/verify/public_key")
        except Exception:
            return None
        return claims.get("email")
    if settings.dev_auth_enabled and settings.dev_user_email:
        return settings.dev_user_email
    return None


def portal_user(request: Request, store: Store) -> dict:
    """Require a signed browser session, even when a personal token is present."""
    if (settings.mode != "web" or not settings.portal_bridge_secret
            or request.headers.get("authorization") or not _portal_actor(request)):
        raise ApiError(403, f"A {settings.portal_name or 'portal'} work session is required")
    return current_user(request, store)


def current_user(request: Request, store: Store, *, allow_provisioning: bool = True) -> dict:
    invalid = ApiError(403 if allow_provisioning else 401, "Incorrect username and/or password")
    token = _basic_token(request)
    if token:
        u = user_by_token(store, token, request)
        if u:
            return u
        raise invalid
    bridge = settings.mode == "web" and settings.portal_bridge_secret
    actor = _portal_actor(request) if bridge else None
    if actor and actor.get("scope") == "time-tracker-guest":
        from .guest_auth import guest_user
        return guest_user(request, store, actor, allow_provisioning=allow_provisioning)
    email = actor["email"] if actor else (None if bridge else _iap_email(request))
    if email:
        if not re.fullmatch(r"[^@\s]+@" + re.escape(settings.allowed_domain), email.strip(), re.IGNORECASE):
            raise ApiError(403, "Only company accounts can use Time Tracker")
        return _company_signin(store, email, allow_provisioning=allow_provisioning)
    raise invalid
