"""Audit log and webhooks. Every domain mutation calls emit()."""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import threading
import uuid

from .timeutil import iso, now

log = logging.getLogger("timetracker.events")

# Fields never copied into the audit log or webhook payloads.
_PRIVATE = {"token_hash", "secret"}

_sync_delivery = False  # tests flip this to deliver inline


def _clean(doc):
    if doc is None:
        return None
    from .privacy import redact
    return redact({k: v for k, v in doc.items() if k not in _PRIVATE})


def emit(store, wid: int, actor: dict | None, action: str, entity: str, before: dict | None, after: dict | None) -> None:
    store.put("audit_log", audit_record(store.next_id(), wid, actor, action, entity, before, after))
    dispatch_webhooks(store, wid, actor, action, entity, after or before)


def audit_record(event_id: int, wid: int, actor: dict | None, action: str,
                 entity: str, before: dict | None, after: dict | None) -> dict:
    entity_id = (after or before or {}).get("id")
    t = now()
    return {
        "id": event_id, "workspace_id": int(wid), "user_id": (actor or {}).get("id"),
        "user_email": (actor or {}).get("email"), "action": action, "entity": entity, "entity_id": entity_id,
        "before": _clean(before), "after": _clean(after), "at": iso(t), "at_ts": t.timestamp(),
    }


def dispatch_webhooks(store, wid, actor, action, entity, payload):
    try:
        _dispatch_webhooks(store, wid, actor, action, entity, payload)
    except Exception:  # webhooks must never break a write
        log.exception("webhook dispatch failed")


def _matches(filters: list[dict], entity: str, action: str) -> bool:
    for f in filters or []:
        if f.get("entity") in ("*", entity) and f.get("action") in ("*", action):
            return True
    return False


def sign(secret: str, body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def _dispatch_webhooks(store, wid, actor, action, entity, payload):
    from .config import settings
    if not settings.webhooks_enabled:
        return
    subs = [s for s in store.list("webhooks", workspace_id=int(wid)) if s.get("enabled") and s.get("validated", True)]
    for sub in subs:
        if not _matches(sub.get("event_filters"), entity, action):
            continue
        body = {
            "event_id": uuid.uuid4().int >> 80, "created_at": iso(now()), "creator_id": (actor or {}).get("id"),
            "metadata": {"action": action, "model": entity, "workspace_id": str(wid),
                         "event_user_id": str((actor or {}).get("id"))},
            "payload": _clean(payload), "subscription_id": sub["id"], "timestamp": iso(now()),
            "url_callback": sub["url_callback"],
        }
        if _sync_delivery:
            deliver(store, sub, body)
        else:
            threading.Thread(target=deliver, args=(store, sub, body), daemon=True).start()


def deliver(store, sub: dict, body: dict) -> int | None:
    from . import outbound
    raw = json.dumps(body, default=str).encode()
    status, error = None, None
    try:
        status, _ = outbound.request("POST", sub["url_callback"], data=raw, timeout=10, headers={
            "Content-Type": "application/json", "User-Agent": "TimeTracker-Webhooks/1",
            "X-Webhook-Signature-256": sign(sub.get("secret") or "", raw)})
    except Exception as exc:
        error = str(exc)[:300]
    store.put("webhook_deliveries", {"id": store.next_id(), "subscription_id": sub["id"],
                                     "workspace_id": sub["workspace_id"], "status": status, "error": error,
                                     "event": body.get("metadata"), "at": iso(now())})
    return status
