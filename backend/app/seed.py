"""Demo data for tests and local development (never used in production).

    TT_STORE=memory TT_SEED=demo uvicorn app.main:app   # tokens printed are fake demo tokens
"""
from __future__ import annotations

from datetime import datetime, timedelta

from .auth import hash_token
from .store import Store
from .timeutil import UTC, iso, now, ts

WID = 1100001
ORG = 1200001
ADMIN_TOKEN = "demo-admin-token-0000000000000000"
MEMBER_TOKEN = "demo-member-token-000000000000000"
INDIA_TOKEN = "demo-india-token-0000000000000000"


def seed(store: Store, with_entries: bool = True) -> dict:
    t = iso(now())
    store.put("organizations", {"id": ORG, "name": "Example Co", "at": t})
    store.put("workspaces", {
        "id": WID, "organization_id": ORG, "name": "Example Co", "premium": True, "business_ws": False,
        "default_currency": "USD", "default_hourly_rate": None, "only_admins_may_create_projects": True,
        "only_admins_may_create_tags": False, "only_admins_see_team_dashboard": True,
        "projects_billable_by_default": True, "projects_private_by_default": False, "projects_enforce_billable": False,
        "limit_public_project_data": False, "reports_collapse": True, "rounding": 1, "rounding_minutes": 0, "at": t,
        "report_locked_at": None})
    users = [
        {"id": 4100001, "email": "admin@example.com", "fullname": "Ada Admin", "timezone": "Europe/Madrid"},
        {"id": 13100001, "email": "member@example.com", "fullname": "Max Member", "timezone": "Europe/Madrid"},
        {"id": 12100001, "email": "india@example.com", "fullname": "Ira India", "timezone": "Asia/Kolkata"},
    ]
    for u in users:
        store.put("users", {**u, "beginning_of_week": 1, "default_workspace_id": WID, "active": True,
                            "created_at": t, "at": t})
    for i, (u, admin, rate, cost) in enumerate([(users[0], True, 120, 60), (users[1], False, 80, 30), (users[2], False, 60, 20)]):
        store.put("workspace_users", {"id": 22000000 + i, "wid": WID, "uid": u["id"], "admin": admin, "active": True,
                                      "inactive": False, "group_ids": [160001] if i else [], "rate": rate,
                                      "labor_cost": cost, "at": t})
    for tok, uid in ((ADMIN_TOKEN, 4100001), (MEMBER_TOKEN, 13100001), (INDIA_TOKEN, 12100001)):
        store.put("api_tokens", {"id": hash_token(tok), "token_hash": hash_token(tok), "user_id": uid, "label": "demo",
                                 "revoked": False, "created_at": t})
    store.put("groups", {"id": 160001, "workspace_id": WID, "name": "Creative Strategy", "user_ids": [13100001, 12100001], "at": t})
    store.put("clients", {"id": 70000001, "wid": WID, "name": "Acme Apps", "archived": False, "at": t})
    projects = [
        {"id": 150000409, "name": "Acme Apps", "client_id": 70000001, "color": "#2da608", "is_private": False, "estimated_hours": 40},
        {"id": 150000421, "name": "Internal", "client_id": None, "color": "#0b83d9", "is_private": False},
        {"id": 200000454, "name": "Secret Pitch", "client_id": None, "color": "#d92b2b", "is_private": True},
    ]
    for p in projects:
        store.put("projects", {"workspace_id": WID, "active": True, "billable": True, "template": False,
                               "currency": "USD", "created_at": t, "at": t, "server_deleted_at": None, **p})
    store.put("project_users", {"id": 90000001, "project_id": 150000409, "user_id": 13100001, "workspace_id": WID,
                                "manager": False, "rate": 95, "labor_cost": 35, "at": t})
    store.put("tags", {"id": 18000001, "workspace_id": WID, "name": "meeting", "at": t})
    store.put("tasks", {"id": 19000001, "name": "Creative brief", "project_id": 150000409, "workspace_id": WID,
                        "active": True, "estimated_seconds": 36000, "at": t})
    if with_entries:
        base = datetime(2026, 9, 14, 7, 0, tzinfo=UTC)  # Monday
        n = 0
        for day in range(5):
            for uid, pid, hours, desc in ((4100001, 150000421, 2, "Team comms"), (13100001, 150000409, 3, "Creative brief"),
                                          (13100001, None, 1, ""), (12100001, 150000409, 4, "Storyboards")):
                s = base + timedelta(days=day, hours=n % 3)
                n += 1
                store.put("time_entries", {
                    "id": 4558000000 + n, "workspace_id": WID, "user_id": uid, "project_id": pid,
                    "task_id": 19000001 if desc == "Creative brief" else None, "description": desc,
                    "billable": pid == 150000409, "tag_ids": [18000001] if desc == "Team comms" else [],
                    "start_ts": ts(s), "stop_ts": ts(s) + hours * 3600, "duration": hours * 3600, "running": False,
                    "duronly": True, "created_with": "seed", "at_ts": ts(s) + hours * 3600, "created_ts": ts(s),
                    "deleted_ts": None, "source": "toggl-import", "toggl_id": 4558000000 + n})
    return {"admin": ADMIN_TOKEN, "member": MEMBER_TOKEN, "india": INDIA_TOKEN}
