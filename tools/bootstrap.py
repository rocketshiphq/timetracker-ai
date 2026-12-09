"""Create the company workspace and its first admin in a new, empty Time Tracker store.

    TT_STORE=firestore .venv/bin/python tools/bootstrap.py --admin-email you@example.com [--name "Example Co"]

The workspace id is defaultWorkspaceId from the organization configuration (or TT_DEFAULT_WORKSPACE_ID), the
workspace every verified company account joins on first sign-in. Nothing is changed when it already exists.
Teams moving from Toggl Track can instead import their history with tools/migrate.py.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.config import settings  # noqa: E402
from app.store import Store, get_store  # noqa: E402
from app.timeutil import iso, now  # noqa: E402


def bootstrap(store: Store, name: str, admin_email: str) -> dict:
    wid = settings.default_workspace_id
    if store.get("workspaces", wid):
        return {"created": False, "workspace_id": wid}
    email = admin_email.strip().casefold()
    if settings.allowed_domain and not email.endswith("@" + settings.allowed_domain.casefold()):
        raise SystemExit(f"{admin_email} is not an address at {settings.allowed_domain}")
    stamp = iso(now())
    org_id = store.next_id()
    store.put("organizations", {"id": org_id, "name": name, "at": stamp})
    store.put("workspaces", {
        "id": wid, "organization_id": org_id, "name": name, "premium": True, "business_ws": False,
        "default_currency": "USD", "default_hourly_rate": None, "only_admins_may_create_projects": False,
        "only_admins_may_create_tags": False, "only_admins_see_team_dashboard": True,
        "projects_billable_by_default": True, "projects_private_by_default": False, "projects_enforce_billable": False,
        "limit_public_project_data": False, "reports_collapse": True, "rounding": 1, "rounding_minutes": 0,
        "report_locked_at": None, "at": stamp})
    uid = store.next_id()
    store.put("users", {
        "id": uid, "email": email, "fullname": email.split("@")[0].replace(".", " ").title(),
        "timezone": settings.default_timezone, "beginning_of_week": 1, "default_workspace_id": wid,
        "active": True, "created_at": stamp, "at": stamp})
    store.put("workspace_users", {"id": store.next_id(), "wid": wid, "uid": uid, "admin": True, "active": True,
                                  "inactive": False, "group_ids": [], "at": stamp})
    return {"created": True, "workspace_id": wid, "admin_user_id": uid}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--admin-email", required=True)
    ap.add_argument("--name", default=settings.organization_name or "My workspace")
    args = ap.parse_args()
    print(bootstrap(get_store(), args.name, args.admin_email))


if __name__ == "__main__":
    main()
