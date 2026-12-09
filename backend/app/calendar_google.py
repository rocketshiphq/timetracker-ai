"""Direct Google Calendar integration (OAuth 2.0 authorization-code flow, read-only scope).

Config (env / Secret Manager): TT_GOOGLE_CLIENT_ID, TT_GOOGLE_CLIENT_SECRET (a "Web application" OAuth client
in the deployment's GCP project with redirect URI <web>/tt/v1/calendar/google/callback), TT_STATE_SECRET (HMAC for the
OAuth state), TT_TOKEN_ENC_KEY (Fernet key; refresh tokens are stored encrypted). Without the client id/secret
the endpoints report configured=false and the ICS feeds keep working.

Each user connects their own calendar; events are visible only to that user.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from urllib.parse import urlencode

import requests

from .domain import ApiError
from .store import Store
from .timeutil import iso, now, parse_dt

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"
API = "https://www.googleapis.com/calendar/v3"
SCOPES = "openid email https://www.googleapis.com/auth/calendar.readonly"

_http = requests  # tests replace
_access_cache: dict = {}


def configured() -> bool:
    return bool(os.environ.get("TT_GOOGLE_CLIENT_ID") and os.environ.get("TT_GOOGLE_CLIENT_SECRET"))


def _require():
    if not configured():
        raise ApiError(503, "Google Calendar is not configured on this server yet")


def _fernet():
    from cryptography.fernet import Fernet
    key = os.environ.get("TT_TOKEN_ENC_KEY")
    if not key:
        raise ApiError(503, "Token encryption key is not configured")
    return Fernet(key.encode())


def _redirect_uri() -> str:
    base = os.environ.get("TT_GOOGLE_REDIRECT_BASE") or os.environ.get("TT_WEB_BASE_URL", "")
    return base.rstrip("/") + "/tt/v1/calendar/google/callback"


def _sign(payload: str) -> str:
    secret = (os.environ.get("TT_STATE_SECRET") or "").encode()
    if not secret:
        raise ApiError(503, "OAuth state secret is not configured")
    return hmac.new(secret, payload.encode(), hashlib.sha256).hexdigest()


def make_state(user_id: int) -> str:
    payload = f"{user_id}.{int(time.time()) + 600}.{secrets.token_hex(8)}"
    return base64.urlsafe_b64encode(f"{payload}.{_sign(payload)}".encode()).decode()


def check_state(state: str, user_id: int) -> None:
    try:
        raw = base64.urlsafe_b64decode(state.encode()).decode()
        uid, exp, nonce, sig = raw.split(".")
    except Exception:
        raise ApiError(400, "Invalid OAuth state")
    if not hmac.compare_digest(sig, _sign(f"{uid}.{exp}.{nonce}")) or int(uid) != int(user_id) or int(exp) < time.time():
        raise ApiError(400, "Invalid or expired OAuth state")


def auth_url(user: dict) -> str:
    _require()
    return AUTH_URL + "?" + urlencode({
        "client_id": os.environ["TT_GOOGLE_CLIENT_ID"], "redirect_uri": _redirect_uri(), "response_type": "code",
        "scope": SCOPES, "access_type": "offline", "prompt": "consent", "include_granted_scopes": "true",
        "login_hint": user.get("email") or "", "state": make_state(user["id"])})


def exchange(store: Store, user: dict, code: str, state: str) -> dict:
    _require()
    check_state(state, user["id"])
    r = _http.post(TOKEN_URL, data={"code": code, "client_id": os.environ["TT_GOOGLE_CLIENT_ID"],
                                    "client_secret": os.environ["TT_GOOGLE_CLIENT_SECRET"],
                                    "redirect_uri": _redirect_uri(), "grant_type": "authorization_code"}, timeout=20)
    if r.status_code != 200:
        raise ApiError(400, "Google rejected the authorization code")
    tok = r.json()
    if not tok.get("refresh_token"):
        raise ApiError(400, "Google did not return a refresh token; disconnect the app in your Google account and retry")
    email = None
    if tok.get("id_token"):
        try:
            part = tok["id_token"].split(".")[1]
            email = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))).get("email")
        except Exception:
            email = None
    doc = {"id": user["id"], "user_id": user["id"], "email": email,
           "refresh_token_enc": _fernet().encrypt(tok["refresh_token"].encode()).decode(),
           "selected_ids": ["primary"], "connected_at": iso(now())}
    store.put("calendar_connections", doc)
    _access_cache[user["id"]] = (tok["access_token"], time.time() + int(tok.get("expires_in", 3600)) - 60)
    return {"connected": True, "email": email}


def _access_token(store: Store, user_id: int) -> str:
    hit = _access_cache.get(user_id)
    if hit and hit[1] > time.time():
        return hit[0]
    conn = store.get("calendar_connections", user_id)
    if not conn:
        raise ApiError(404, "Google Calendar is not connected")
    refresh = _fernet().decrypt(conn["refresh_token_enc"].encode()).decode()
    r = _http.post(TOKEN_URL, data={"refresh_token": refresh, "client_id": os.environ["TT_GOOGLE_CLIENT_ID"],
                                    "client_secret": os.environ["TT_GOOGLE_CLIENT_SECRET"], "grant_type": "refresh_token"},
                   timeout=20)
    if r.status_code != 200:
        raise ApiError(401, "Google Calendar access was revoked; reconnect it in Settings")
    tok = r.json()
    _access_cache[user_id] = (tok["access_token"], time.time() + int(tok.get("expires_in", 3600)) - 60)
    return tok["access_token"]


def status(store: Store, user: dict) -> dict:
    conn = store.get("calendar_connections", user["id"]) if configured() else None
    out = {"configured": configured(), "connected": bool(conn), "email": (conn or {}).get("email"), "calendars": []}
    if conn:
        try:
            r = _http.get(f"{API}/users/me/calendarList", headers={"Authorization": f"Bearer {_access_token(store, user['id'])}"},
                          params={"minAccessRole": "reader"}, timeout=20)
            sel = set(conn.get("selected_ids") or [])
            for c in r.json().get("items", []):
                out["calendars"].append({"id": c["id"], "summary": c.get("summaryOverride") or c.get("summary"),
                                         "selected": c["id"] in sel or (c.get("primary") and "primary" in sel),
                                         "color": c.get("backgroundColor")})
        except ApiError as exc:
            out["error"] = exc.message
    return out


def select(store: Store, user: dict, ids: list[str]) -> dict:
    conn = store.get("calendar_connections", user["id"])
    if not conn:
        raise ApiError(404, "Google Calendar is not connected")
    conn["selected_ids"] = [str(i) for i in ids][:20]
    store.put("calendar_connections", conn)
    return {"selected_ids": conn["selected_ids"]}


def disconnect(store: Store, user: dict) -> None:
    conn = store.get("calendar_connections", user["id"])
    if not conn:
        return
    try:
        refresh = _fernet().decrypt(conn["refresh_token_enc"].encode()).decode()
        _http.post(REVOKE_URL, params={"token": refresh}, timeout=15)
    except Exception:
        pass  # deleting our copy is what matters
    store.delete("calendar_connections", user["id"])
    _access_cache.pop(user["id"], None)


def events(store: Store, user: dict, start: str, end: str) -> list[dict]:
    if not configured():
        return []
    conn = store.get("calendar_connections", user["id"])
    if not conn:
        return []
    headers = {"Authorization": f"Bearer {_access_token(store, user['id'])}"}
    out = []
    for cal in conn.get("selected_ids") or ["primary"]:
        r = _http.get(f"{API}/calendars/{requests.utils.quote(cal, safe='')}/events", headers=headers, timeout=20, params={
            "timeMin": iso(parse_dt(start)), "timeMax": iso(parse_dt(end)), "singleEvents": "true",
            "orderBy": "startTime", "maxResults": 250})
        if r.status_code != 200:
            continue
        for ev in r.json().get("items", []):
            s, e = ev.get("start", {}).get("dateTime"), ev.get("end", {}).get("dateTime")
            if not s or ev.get("status") == "cancelled":
                continue  # all-day events are not trackable time
            out.append({"id": f"g_{ev['id']}", "title": ev.get("summary") or "(no title)", "start": iso(parse_dt(s)),
                        "end": iso(parse_dt(e or s)), "location": ev.get("location") or "", "source": "google",
                        "calendar": cal, "html_link": ev.get("htmlLink")})
    return out
