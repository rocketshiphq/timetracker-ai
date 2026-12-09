"""One-time desktop credential grants approved in the signed-in browser (behind the sign-in portal)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from . import auth
from .api_v9 import store_dep
from .domain import ApiError, require_member
from .store import Store
from .timeutil import now

router = APIRouter(prefix="/tt/v1/desktop")
_GRANTS = "desktop_grants"
_PERSONAL_GRANTS = "personal_grants"
_GRANT_SECONDS = 180
_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")
_VERIFIER = re.compile(r"[A-Za-z0-9._~-]{43,128}")


def _matches(pattern: re.Pattern, value: object) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _private(payload: dict) -> JSONResponse:
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


async def _payload(request: Request) -> dict:
    if request.headers.get("Content-Type", "").split(";", 1)[0].lower() != "application/json":
        raise ApiError(400, "Invalid desktop sign-in request")
    try:
        body = await request.json()
    except ValueError:
        raise ApiError(400, "Invalid desktop sign-in request") from None
    if not isinstance(body, dict):
        raise ApiError(400, "Invalid desktop sign-in request")
    return body


@router.post("/authorize")
async def authorize(request: Request, store: Store = Depends(store_dep)):
    user = auth.portal_user(request, store)
    body = await _payload(request)
    if type(body.get("user_id")) is not int or body["user_id"] != user["id"]:
        raise ApiError(403, "The work account changed. Start sign-in again from the app.")
    platform = body.get("platform")
    challenge = body.get("challenge")
    if platform not in ("mac", "windows", *auth.LAUNCHER_PLATFORMS) or not _matches(_CHALLENGE, challenge):
        raise ApiError(400, "Invalid desktop sign-in request")
    code = secrets.token_urlsafe(32)
    grant = {
        "id": auth.hash_token(code), "user_id": user["id"], "platform": platform,
        "challenge": challenge, "expires_at": now().timestamp() + _GRANT_SECONDS,
    }
    collection = _GRANTS
    store.put(collection, grant)
    return _private({"code": code})


@router.post("/exchange")
async def exchange(request: Request, store: Store = Depends(store_dep)):
    return await _exchange(request, store, launcher=False)




async def _exchange(request: Request, store: Store, *, launcher: bool):
    if auth.settings.mode != "api":
        raise ApiError(404, "Not found")
    body = await _payload(request)
    code, verifier = body.get("code"), body.get("verifier")
    if not _matches(_CHALLENGE, code) or not _matches(_VERIFIER, verifier):
        raise ApiError(400, "Invalid desktop sign-in request")
    code_hash = auth.hash_token(code)
    collection = _PERSONAL_GRANTS if launcher else _GRANTS
    grant = store.get(collection, code_hash)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
    invalid = ApiError(403, "Desktop sign-in expired or invalid. Start again from the app.")
    platforms = auth.LAUNCHER_PLATFORMS if launcher else ("mac", "windows")
    if (not grant or grant.get("used") or grant.get("platform") not in platforms
            or not hmac.compare_digest(grant["challenge"], challenge)):
        raise invalid
    user = auth.active_user(store, store.get("users", grant["user_id"]))
    if not user or not store.put_if(
        collection, {**grant, "used": True},
        lambda current: current == grant and current["expires_at"] > now().timestamp(),
    ):
        raise invalid
    issue = lambda: auth.issue_token(store, user["id"], grant["platform"])  # noqa: E731
    token = issue()
    store.delete(collection, code_hash)
    return _private({"api_token": token})
