"""Runtime configuration (environment variables only; no secrets in code)."""
from __future__ import annotations

import os
from urllib.parse import urlsplit
from dataclasses import dataclass, field

from . import organization as org


def _bool(name: str, default: bool) -> bool:
    v = os.environ.get(name)
    return default if v is None else v.strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class Settings:
    # "memory" for tests/local dev, "firestore" in production.
    store: str = field(default_factory=lambda: os.environ.get("TT_STORE", "memory"))
    firestore_project: str = field(default_factory=lambda: os.environ.get("TT_FIRESTORE_PROJECT") or org.value("gcp.project", ""))
    firestore_database: str = field(default_factory=lambda: os.environ.get("TT_FIRESTORE_DATABASE") or org.value("gcp.firestoreDatabase", "(default)"))
    # Every collection Time Tracker owns starts with this prefix; nothing else is written.
    collection_prefix: str = field(default_factory=lambda: os.environ.get("TT_COLLECTION_PREFIX", "timetracker_"))
    # "api": token auth only (public service). "web": also trusts Google IAP identity (IAP-protected service).
    mode: str = field(default_factory=lambda: os.environ.get("TT_MODE", "api"))
    # Verified accounts at this email domain may sign in to the company workspace. Empty: nobody may.
    allowed_domain: str = field(default_factory=lambda: os.environ.get("TT_ALLOWED_DOMAIN") or org.value("allowedEmailDomain", ""))
    # IAP JWT audience (/projects/NUMBER/locations/REGION/services/NAME). Empty disables JWT check
    # (only for local dev where TT_DEV_USER_EMAIL is used instead).
    iap_audience: str = field(default_factory=lambda: os.environ.get("TT_IAP_AUDIENCE", ""))
    dev_user_email: str = field(default_factory=lambda: os.environ.get("TT_DEV_USER_EMAIL", ""))
    dev_auth_enabled: bool = field(default_factory=lambda: _bool("TT_DEV_AUTH_ENABLED", False))
    default_workspace_id: int = field(default_factory=lambda: int(
        os.environ.get("TT_DEFAULT_WORKSPACE_ID") or org.value("defaultWorkspaceId", 1100001)))
    default_timezone: str = field(default_factory=lambda: os.environ.get("TT_DEFAULT_TIMEZONE") or org.value("defaultTimezone", "UTC"))
    organization_name: str = field(default_factory=lambda: os.environ.get("TT_ORGANIZATION_NAME") or org.value("organizationName", ""))
    # Optional link to the organization's leave-request page, shown next to the logging reminders.
    leave_url: str = field(default_factory=lambda: os.environ.get("TT_LEAVE_URL") or org.value("leaveURL", ""))
    public_base_url: str = field(default_factory=lambda: os.environ.get("TT_PUBLIC_BASE_URL", ""))
    web_base_url: str = field(default_factory=lambda: os.environ.get("TT_WEB_BASE_URL", ""))
    web_redirect_url: str = field(default_factory=lambda: os.environ.get("TT_WEB_REDIRECT_URL", ""))
    # Optional single sign-on portal that serves the web app under a path prefix and signs each request
    # (X-TimeTracker-Actor, HMAC with this secret). See docs/organization-configuration.md.
    portal_bridge_secret: str = field(default_factory=lambda: os.environ.get("TIMETRACKER_BRIDGE_SECRET", ""))
    portal_name: str = field(default_factory=lambda: os.environ.get("TT_PORTAL_NAME") or org.value("portal.name", ""))
    portal_issuer: str = field(default_factory=lambda: os.environ.get("TT_PORTAL_ISSUER") or org.value("portal.issuer", ""))
    portal_path_prefixes: tuple = field(default_factory=lambda: tuple(
        p for p in (os.environ.get("TT_PORTAL_PATH_PREFIXES", "").split(",") if os.environ.get("TT_PORTAL_PATH_PREFIXES")
                    else org.value("portal.pathPrefixes", [])) if p))

    @property
    def web_path_prefix(self) -> str:
        if not self.portal_bridge_secret:
            return ""
        return urlsplit(self.web_base_url).path.rstrip("/")

    @property
    def shared_report_base_url(self) -> str:
        if self.portal_bridge_secret or self.mode == "api":
            return self.public_base_url or self.web_base_url
        return self.web_base_url or self.public_base_url

    # Next-working-day logging deadline for people on the team_members roster (features.leaveDeadlineReminders).
    leave_deadline_reminders: bool = field(default_factory=lambda: _bool(
        "TT_LEAVE_DEADLINE_REMINDERS", bool(org.value("features.leaveDeadlineReminders", False))))
    webhooks_enabled: bool = field(default_factory=lambda: _bool("TT_WEBHOOKS_ENABLED", True))
    # Company privacy policy: no app user (including admins) can view hourly rates.
    hide_hourly_rates: bool = field(default_factory=lambda: _bool("TT_HIDE_HOURLY_RATES", True))
    slack_signing_secret: str = field(default_factory=lambda: os.environ.get("TT_SLACK_SIGNING_SECRET", ""))
    static_dir: str = field(default_factory=lambda: os.environ.get(
        "TT_STATIC_DIR", os.path.join(os.path.dirname(__file__), "..", "..", "web")))


settings = Settings()
