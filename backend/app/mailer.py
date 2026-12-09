"""Email delivery (scheduled reports, weekly insight digests).

The Gmail API with a domain-wide-delegated service
account sending as an admin mailbox.

Safety gates (both must pass, otherwise nothing is sent and the delivery is recorded as "not_sent"):
  * TT_EMAIL_ENABLED=true
  * every recipient is in TT_EMAIL_ALLOWLIST (comma-separated) unless TT_EMAIL_ALLOWLIST=* (only after cutover).
Credentials: TT_GMAIL_SA_JSON (service-account JSON, from Secret Manager) and TT_MAIL_FROM (delegated mailbox;
defaults to mailFrom in the organization configuration).
"""
from __future__ import annotations

import base64
import json
import os
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

from . import organization
from .timeutil import iso, now

_sender = None  # tests replace with a callable(raw_message_dict) -> message id


def _allowed(recipients: list[str]) -> tuple[bool, str]:
    if os.environ.get("TT_EMAIL_ENABLED", "").lower() not in ("1", "true", "yes"):
        return False, "email disabled (TT_EMAIL_ENABLED is not true)"
    allow = os.environ.get("TT_EMAIL_ALLOWLIST", "").strip()
    if allow == "*":
        return True, ""
    allowed = {a.strip().lower() for a in allow.split(",") if a.strip()}
    blocked = [r for r in recipients if r.lower() not in allowed]
    if blocked:
        return False, f"recipients not in TT_EMAIL_ALLOWLIST: {len(blocked)}"
    return True, ""


def _from_address() -> str:
    return os.environ.get("TT_MAIL_FROM") or organization.value("mailFrom", "")


def build_message(to: list[str], subject: str, text: str, html: str | None = None,
                  attachments: list[tuple[str, bytes, str]] | None = None) -> dict:
    msg = MIMEMultipart("mixed")
    msg["To"] = ", ".join(to)
    msg["From"] = _from_address()
    msg["Subject"] = subject
    alt = MIMEMultipart("alternative")
    alt.attach(MIMEText(text, "plain", "utf-8"))
    if html:
        alt.attach(MIMEText(html, "html", "utf-8"))
    msg.attach(alt)
    for name, data, mime in attachments or []:
        part = MIMEApplication(data, _subtype=mime.split("/")[-1])
        part.add_header("Content-Disposition", "attachment", filename=name)
        msg.attach(part)
    return {"raw": base64.urlsafe_b64encode(msg.as_bytes()).decode()}


def _gmail_send(raw: dict) -> str:
    from google.oauth2 import service_account
    from googleapiclient.discovery import build
    info = json.loads(os.environ["TT_GMAIL_SA_JSON"])
    creds = service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/gmail.send"]).with_subject(_from_address())
    gmail = build("gmail", "v1", credentials=creds, cache_discovery=False)
    return gmail.users().messages().send(userId="me", body=raw).execute()["id"]


def send(store, kind: str, to: list[str], subject: str, text: str, html: str | None = None,
         attachments: list[tuple[str, bytes, str]] | None = None, ref: dict | None = None) -> dict:
    """Send (if allowed) and always record the delivery attempt in timetracker_email_deliveries."""
    to = [t.strip() for t in to if t and t.strip()]
    ok, reason = _allowed(to) if to else (False, "no recipients")
    record = {"id": store.next_id(), "kind": kind, "to_count": len(to), "subject": subject, "at": iso(now()),
              "status": "not_sent", "reason": reason, "ref": ref or {}}
    if ok:
        raw = build_message(to, subject, text, html, attachments)
        try:
            record["message_id"] = (_sender or _gmail_send)(raw)
            record["status"], record["reason"] = "sent", ""
        except Exception as exc:  # recorded, never raised into the caller's request
            record["status"], record["reason"] = "error", str(exc)[:300]
    store.put("email_deliveries", record)
    return record
