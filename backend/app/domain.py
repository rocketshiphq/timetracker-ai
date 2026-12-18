"""Domain rules: serialization to Toggl shapes, permissions, validation, mutations.

All writes go through this module so locking, approvals, the audit log and
webhooks apply uniformly whichever API (v9, web, Mac, Slack, import) is used.
"""
from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Any

from . import events
from .store import Store
from .timeutil import from_ts, iso, iso_at, now, parse_dt, ts


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


DEFAULT_COLORS = ["#2da608", "#06a893", "#c9806b", "#465bb3", "#990099", "#c7af14", "#566614", "#d92b2b",
                  "#525266", "#e36a00", "#bf7000", "#0b83d9", "#9e5bd9", "#d94182", "#4dc3ff"]


# ----------------------------------------------------------------------------- lookups
def workspace(store: Store, wid: int) -> dict:
    ws = store.get("workspaces", wid)
    if not ws:
        raise ApiError(404, "Workspace not found")
    return ws


def membership(store: Store, wid: int, uid: int, *, fresh: bool = False) -> dict | None:
    for m in store.list("workspace_users", wid=int(wid), uid=int(uid), fresh=fresh):
        return m
    return None


def is_admin(store: Store, wid: int, user: dict, *, fresh: bool = False) -> bool:
    if user.get("time_tracker_guest"):
        return False
    uid = user["id"]
    if fresh:
        user = store.get("users", uid, fresh=True)
        m = next(iter(store.list("workspace_users", fresh=True, uid=uid, wid=int(wid))), None)
    else:
        m = membership(store, wid, uid)
    return bool(user and user.get("active", True) and m and m.get("active", True) and not m.get("inactive")
                and (m.get("admin") or m.get("role") in ("admin", "owner")))


def require_member(store: Store, wid: int, user: dict, *, fresh: bool = False) -> dict:
    m = membership(store, wid, user["id"], fresh=fresh)
    if not user.get("active", True) or not m or not m.get("active", True) or m.get("inactive"):
        raise ApiError(403, "Incorrect username and/or password")
    return m


def require_admin(store: Store, wid: int, user: dict) -> None:
    require_member(store, wid, user)
    if not is_admin(store, wid, user):
        raise ApiError(403, "Only workspace admins can do this")


def visible_project_ids(store: Store, wid: int, user: dict) -> set[int] | None:
    """None = all projects visible (admin)."""
    require_member(store, wid, user)
    if is_admin(store, wid, user):
        return None
    member_of = {pu["project_id"] for pu in store.list("project_users", workspace_id=int(wid), user_id=user["id"])}
    return {p["id"] for p in store.list("projects", workspace_id=int(wid))
            if not p.get("is_private") or p["id"] in member_of}


def require_workspace_user(store: Store, wid: int, uid: int) -> dict:
    m = membership(store, wid, int(uid))
    if not m or not m.get("active", True) or m.get("inactive"):
        raise ApiError(400, "User is not an active workspace member")
    return m


def _canonical_references(body: dict) -> dict:
    """Toggl clients use both long and short names. Validate and store one value."""
    normalized = dict(body)
    for key, alias in (("project_id", "pid"), ("task_id", "tid"), ("client_id", "cid")):
        if key not in body and alias not in body:
            continue
        ids = set()
        for name in (key, alias):
            if name not in body:
                continue
            value = body[name]
            if value is None or value == "":
                ids.add(None)
            elif type(value) is int or isinstance(value, str) and value.isascii() and value.isdecimal():
                ids.add(int(value) or None)
            else:
                raise ApiError(400, f"Invalid {name}")
        if len(ids) != 1:
            raise ApiError(400, f"Conflicting {key} and {alias}")
        normalized[key] = ids.pop()
        normalized.pop(alias, None)
    return normalized


def validate_references(store: Store, wid: int, actor: dict, body: dict) -> None:
    """Bind supplied related IDs to this workspace before storing or using them."""
    require_member(store, wid, actor)
    pid = body.get("project_id")
    if pid:
        _validate_project(store, wid, actor, pid)
    tid = body.get("task_id")
    if tid:
        task = store.get("tasks", tid)
        if not task or task.get("workspace_id") != int(wid) or task.get("project_id") != pid or task.get("server_deleted_at"):
            raise ApiError(400, "Task not found in project")
    cid = body.get("client_id")
    if cid:
        client = store.get("clients", cid)
        if not client or client.get("wid") != int(wid):
            raise ApiError(400, "Client not found")
    for tid in body.get("tag_ids") or []:
        tag = store.get("tags", tid)
        if not tag or tag.get("workspace_id") != int(wid):
            raise ApiError(400, "Tag not found")
    for gid in body.get("group_ids") or []:
        group = store.get("groups", gid)
        if not group or group.get("workspace_id") != int(wid):
            raise ApiError(400, "Group not found")
    for uid in ([body["user_id"]] if body.get("user_id") else []) + list(body.get("user_ids") or []) + list(body.get("shared_with_user_ids") or []):
        require_workspace_user(store, wid, uid)


def visible_entries(store: Store, wid: int, actor: dict, rows: list[dict]) -> list[dict]:
    require_member(store, wid, actor)
    rows = without_import_mirrors([r for r in rows if r.get("workspace_id") == int(wid)])
    if is_admin(store, wid, actor):
        return rows
    vis = visible_project_ids(store, wid, actor)
    team = not workspace(store, wid).get("only_admins_see_team_dashboard", True)
    return [r for r in rows if r["user_id"] == actor["id"] or (team and r.get("project_id") in vis)]


def project_entries(store: Store, wid: int, actor: dict, pid: int) -> list[dict]:
    _validate_project(store, wid, actor, pid)
    return visible_entries(store, wid, actor, store.list("time_entries", project_id=pid, workspace_id=int(wid)))


# ----------------------------------------------------------------------------- serializers
def ser_user_short(u: dict) -> dict:
    return {"id": u["id"], "fullname": u.get("fullname", ""), "email": u.get("email", ""),
            "is_active": u.get("active", True), "is_admin": u.get("is_admin", False),
            "inactive": not u.get("active", True)}


def ser_me(u: dict, api_token: str | None = None) -> dict:
    return {
        "id": u["id"], "api_token": api_token, "email": u.get("email"), "fullname": u.get("fullname"),
        "timezone": u.get("timezone") or "UTC", "default_workspace_id": u.get("default_workspace_id"),
        "beginning_of_week": u.get("beginning_of_week", 1), "image_url": u.get("image_url"),
        "created_at": u.get("created_at"), "updated_at": u.get("at"), "at": u.get("at"),
        "country_id": None, "has_password": False, "openid_enabled": True, "openid_email": u.get("email"),
        "authorization_updated_at": u.get("at"), "intercom_hash": None, "oauth_providers": ["google"],
    }


def ser_workspace(ws: dict, admin: bool) -> dict:
    keys = ["id", "organization_id", "name", "premium", "business_ws", "suspended_at", "server_deleted_at",
            "default_hourly_rate", "rate_last_updated", "default_currency", "only_admins_may_create_projects",
            "only_admins_may_create_tags", "only_admins_see_team_dashboard", "projects_billable_by_default",
            "projects_private_by_default", "projects_enforce_billable", "limit_public_project_data",
            "last_modified", "reports_collapse", "rounding", "rounding_minutes", "at", "logo_url", "ical_url",
            "ical_enabled", "csv_upload", "subscription", "hide_start_end_times", "disable_timesheet_view",
            "disable_approvals", "disable_expenses", "working_hours_in_minutes"]
    out = {k: ws.get(k) for k in keys}
    out.update({"admin": admin, "role": "admin" if admin else "user", "api_token": None})
    return out


def ser_workspace_user(m: dict, u: dict | None) -> dict:
    u = u or {}
    return {
        "id": m["id"], "uid": m["uid"], "wid": m["wid"], "admin": bool(m.get("admin")),
        "organization_admin": m.get("organization_admin"), "workspace_admin": m.get("workspace_admin"),
        "active": m.get("active", True), "email": u.get("email") or m.get("email"),
        "timezone": u.get("timezone") or m.get("timezone"), "2fa_enabled": False,
        "inactive": bool(m.get("inactive")), "at": m.get("at"), "name": u.get("fullname") or m.get("name"),
        "group_ids": m.get("group_ids") or [], "rate": m.get("rate"), "rate_last_updated": m.get("rate_last_updated"),
        "labor_cost": m.get("labor_cost"), "labor_cost_last_updated": m.get("labor_cost_last_updated"),
        "invite_url": None, "invitation_code": None, "avatar_file_name": None,
        "working_hours_in_minutes": m.get("working_hours_in_minutes"),
        "role": "admin" if m.get("admin") else "user", "role_id": 2 if m.get("admin") else 5,
        "view_edit_billable_rates": bool(m.get("admin")), "view_edit_labor_costs": bool(m.get("admin")),
        "is_direct": False,
    }


def ser_project(p: dict, actual_seconds: int | None = None, client_name: str | None = None, total_count: int | None = None) -> dict:
    est = p.get("estimated_hours")
    out = {
        "id": p["id"], "workspace_id": p["workspace_id"], "client_id": p.get("client_id"), "name": p["name"],
        "is_private": bool(p.get("is_private")), "active": p.get("active", True), "at": p.get("at"),
        "created_at": p.get("created_at"), "server_deleted_at": p.get("server_deleted_at"),
        "color": p.get("color") or DEFAULT_COLORS[p["id"] % len(DEFAULT_COLORS)], "billable": p.get("billable"),
        "template": bool(p.get("template")), "auto_estimates": bool(p.get("auto_estimates")),
        "estimated_hours": est, "estimated_seconds": int(est * 3600) if est else None,
        "rate": p.get("rate"), "rate_last_updated": p.get("rate_last_updated"), "currency": p.get("currency") or "USD",
        "workspace_default_currency": "USD", "recurring": bool(p.get("recurring")), "template_id": p.get("template_id"),
        "recurring_parameters": p.get("recurring_parameters"), "fixed_fee": p.get("fixed_fee"),
        "actual_hours": (actual_seconds or 0) // 3600 if actual_seconds is not None else None,
        "actual_seconds": actual_seconds, "client_name": client_name, "can_track_time": True,
        "total_count": total_count, "start_date": p.get("start_date"),
        "status": "active" if p.get("active", True) else "archived",
        "wid": p["workspace_id"], "cid": p.get("client_id"), "pinned": bool(p.get("pinned")),
    }
    return out


def ser_client(c: dict) -> dict:
    return {"id": c["id"], "wid": c["wid"], "archived": bool(c.get("archived")), "name": c["name"],
            "at": c.get("at"), "notes": c.get("notes"), "creator_id": c.get("creator_id"), "external_reference": None}


def ser_tag(t: dict) -> dict:
    return {"id": t["id"], "workspace_id": t["workspace_id"], "name": t["name"], "at": t.get("at"),
            "deleted_at": t.get("deleted_at"), "creator_id": t.get("creator_id"), "source": t.get("source")}


def ser_task(t: dict) -> dict:
    return {"id": t["id"], "name": t["name"], "workspace_id": t["workspace_id"], "project_id": t["project_id"],
            "user_id": t.get("user_id"), "recurring": False, "active": t.get("active", True), "at": t.get("at"),
            "server_deleted_at": t.get("server_deleted_at"), "estimated_seconds": t.get("estimated_seconds"),
            "tracked_seconds": t.get("tracked_seconds", 0), "toggl_accounts_id": None}


def ser_group(g: dict) -> dict:
    return {"group_id": g["id"], "id": g["id"], "name": g["name"], "workspace_id": g["workspace_id"],
            "at": g.get("at"), "users": [{"user_id": u} for u in g.get("user_ids", [])]}


def ser_project_user(pu: dict) -> dict:
    return {"id": pu["id"], "project_id": pu["project_id"], "user_id": pu["user_id"],
            "workspace_id": pu["workspace_id"], "manager": bool(pu.get("manager")), "rate": pu.get("rate"),
            "rate_last_updated": pu.get("rate_last_updated"), "labor_cost": pu.get("labor_cost"),
            "labor_cost_last_updated": pu.get("labor_cost_last_updated"), "at": pu.get("at"), "gid": None, "group_id": None}


def ser_time_entry(te: dict, tag_names: dict[int, str] | None = None, meta: dict | None = None) -> dict:
    tag_ids = te.get("tag_ids") or []
    start = from_ts(te["start_ts"])
    stop = from_ts(te["stop_ts"]) if te.get("stop_ts") is not None else None
    out = {
        "id": te["id"], "workspace_id": te["workspace_id"], "project_id": te.get("project_id"),
        "task_id": te.get("task_id"), "billable": bool(te.get("billable")), "start": iso(start), "stop": iso(stop),
        "duration": te["duration"], "description": te.get("description") or "",
        "tags": [tag_names.get(t, "") for t in tag_ids] if tag_names else [], "tag_ids": tag_ids,
        "duronly": bool(te.get("duronly", True)), "at": iso_at(from_ts(te.get("at_ts", te["start_ts"]))),
        "server_deleted_at": iso(from_ts(te["deleted_ts"])) if te.get("deleted_ts") else None,
        "user_id": te["user_id"], "uid": te["user_id"], "wid": te["workspace_id"], "pid": te.get("project_id"),
    }
    if te.get("shared_with"):
        out["shared_with"] = te["shared_with"]
    if meta is not None:
        out["source"] = te.get("source")
        out["created_with"] = "duplicate" if te.get("created_with") == "duplicate" else None
        out.update(meta)
    return out


def tag_name_map(store: Store, wid: int, *, fresh: bool = False) -> dict[int, str]:
    return {t["id"]: t["name"] for t in store.list("tags", workspace_id=int(wid), fresh=fresh)}


# ----------------------------------------------------------------------------- rates
def billable_rate(store: Store, te: dict, cache: dict | None = None) -> float | None:
    """Hourly billable rate: project member > project > workspace member > workspace default."""
    cache = cache if cache is not None else {}
    key = ("rate", te["workspace_id"], te.get("project_id"), te["user_id"])
    if key in cache:
        return cache[key]
    rate = None
    pid = te.get("project_id")
    if pid:
        for pu in store.list("project_users", workspace_id=te["workspace_id"], project_id=pid, user_id=te["user_id"]):
            rate = pu.get("rate")
        if rate is None:
            p = store.get("projects", pid)
            rate = p.get("rate") if p and p.get("workspace_id") == te["workspace_id"] else None
    if rate is None:
        m = membership(store, te["workspace_id"], te["user_id"])
        rate = m.get("rate") if m else None
    if rate is None:
        ws = store.get("workspaces", te["workspace_id"]) or {}
        rate = ws.get("default_hourly_rate")
    cache[key] = rate
    return rate


def labor_cost(store: Store, te: dict, cache: dict | None = None) -> float | None:
    """Hourly labour cost: project member > workspace member."""
    cache = cache if cache is not None else {}
    key = ("cost", te["workspace_id"], te.get("project_id"), te["user_id"])
    if key in cache:
        return cache[key]
    cost = None
    if te.get("project_id"):
        for pu in store.list("project_users", workspace_id=te["workspace_id"], project_id=te["project_id"], user_id=te["user_id"]):
            cost = pu.get("labor_cost")
    if cost is None:
        m = membership(store, te["workspace_id"], te["user_id"])
        cost = m.get("labor_cost") if m else None
    cache[key] = cost
    return cost


# ----------------------------------------------------------------------------- locking & approvals
def locked_reason(store: Store, ws: dict, user_id: int, start_ts: int) -> str | None:
    lock = ws.get("report_locked_at")
    if lock:
        lock_ts = ts(parse_dt(lock[:10]))
        if start_ts < lock_ts:
            return f"Your workspace admin has locked time entries up to {lock[:10]} (UTC time)"
    for sheet in store.list("timesheets", workspace_id=ws["id"], user_id=int(user_id), status="approved"):
        if sheet["start_ts"] <= start_ts < sheet["end_ts"]:
            return "This time entry is in an approved timesheet and is locked"
    return None


def assert_unlocked(store: Store, ws: dict, user_id: int, *start_tss: int) -> None:
    for s in start_tss:
        if s is None:
            continue
        reason = locked_reason(store, ws, user_id, s)
        if reason:
            raise ApiError(403, reason)


# ----------------------------------------------------------------------------- time entries
TE_FIELDS = ("description", "project_id", "task_id", "billable", "tag_ids", "tags", "start", "stop", "duration",
             "created_with", "duronly", "user_id", "shared_with_user_ids", "start_date")
PROJECT_REQUIRED_MESSAGE = "Not recorded. Choose a project and try again."


def running_entries(store: Store, user_id: int) -> list[dict]:
    rows = store.list("time_entries", running=True, user_id=int(user_id))  # running first: tiny result set
    wids = {m["wid"] for m in store.list("workspace_users", uid=int(user_id))
            if m.get("active", True) and not m.get("inactive")}
    return sorted(
        (te for te in rows if te["workspace_id"] in wids and not te.get("deleted_ts")),
        key=lambda te: (te["start_ts"], te["id"]), reverse=True,
    )


def running_entry(store: Store, user_id: int) -> dict | None:
    return next(iter(running_entries(store, user_id)), None)


def _resolve_tags(store: Store, wid: int, user: dict, body: dict, current: list[int],
                  *, new_tags: list[dict] | None = None) -> list[int]:
    tag_ids = list(body.get("tag_ids") if body.get("tag_ids") is not None else current)
    names = body.get("tags")
    if names:
        existing = {t["name"].lower(): t["id"] for t in store.list("tags", workspace_id=int(wid),
                                                                 fresh=new_tags is not None)}
        for name in names:
            tid = existing.get(name.lower())
            if tid is None:
                if user.get("time_tracker_guest"):
                    raise ApiError(403, "Guests can use existing tags")
                tag = create_tag(store, wid, user, {"name": name}, pending=new_tags)
                tid = tag["id"]
                existing[name.lower()] = tid
            if tid not in tag_ids:
                tag_ids.append(tid)
    return tag_ids


def _validate_project(store: Store, wid: int, user: dict, pid: int | None) -> dict | None:
    require_member(store, wid, user)
    if not pid:
        return None
    p = store.get("projects", pid)
    if not p or p["workspace_id"] != int(wid) or p.get("server_deleted_at"):
        raise ApiError(400, "Project not found")
    if p.get("is_private") and not is_admin(store, wid, user):
        grants = store.list("project_users", user_id=user["id"], workspace_id=int(wid), project_id=pid)
        if not grants:
            raise ApiError(403, "You don't have access to this project")
    return p


def _target_user(store: Store, wid: int, actor: dict, body: dict, current_uid: int | None = None) -> int:
    uid = int(body.get("user_id") or current_uid or actor["id"])
    if uid != actor["id"] and not is_admin(store, wid, actor):
        raise ApiError(403, "Only admins can manage other people's time entries")
    require_workspace_user(store, wid, uid)
    return uid


def create_time_entry(store: Store, wid: int, actor: dict, body: dict, source: str = "api") -> dict:
    """POST /workspaces/{wid}/time_entries. Negative duration (or no stop/duration) starts a timer."""
    te, recipients = _prepare_time_entry(store, wid, actor, body, source)
    store.put("time_entries", te)
    events.emit(store, wid, actor, "created", "time_entry", None, te)
    _create_share_invitations(store, wid, actor, te, recipients)
    return te


def _prepare_time_entry(store: Store, wid: int, actor: dict, body: dict, source: str,
                        *, new_tags: list[dict] | None = None) -> tuple[dict, set[int]]:
    wid = int(wid)
    ws = workspace(store, wid)
    require_member(store, wid, actor)
    if actor.get("time_tracker_guest") and body.get("shared_with_user_ids"):
        raise ApiError(403, "Guests can record only their own time")
    if body.get("workspace_id") and int(body["workspace_id"]) != wid:
        raise ApiError(400, "workspace_id does not match the URL")
    body = _canonical_references(body)
    uid = _target_user(store, wid, actor, body)
    validate_references(store, wid, actor, body)
    if not body.get("start"):
        raise ApiError(400, "start is required")
    start = parse_dt(body["start"])
    project = _validate_project(store, wid, actor, body.get("project_id"))
    if project is None:
        raise ApiError(400, PROJECT_REQUIRED_MESSAGE)
    recipients = _share_recipients(store, wid, uid, project["id"], body.get("shared_with_user_ids") or [])
    duration = body.get("duration")
    stop = parse_dt(body["stop"]) if body.get("stop") else None
    running = (duration is not None and int(duration) < 0) or (duration is None and stop is None)
    if running:
        if start > now() + timedelta(minutes=1):
            raise ApiError(400, "Start time cannot be in the future")
        stop_ts, duration = None, -ts(start)
    else:
        if stop is None:
            stop = start + timedelta(seconds=int(duration))
        if stop < start:
            raise ApiError(400, "Stop time must not be before Start time")
        duration = int(duration) if duration is not None else ts(stop) - ts(start)
        stop_ts = ts(start) + duration
    assert_unlocked(store, ws, uid, ts(start))
    billable = body.get("billable")
    if billable is None:
        billable = bool(project.get("billable"))
    if ws.get("projects_enforce_billable") and project.get("billable"):
        billable = True
    t = now()
    te = {
        "id": store.next_id(), "workspace_id": wid, "user_id": uid,
        "project_id": project["id"], "task_id": body.get("task_id"),
        "description": (body.get("description") or "").strip(), "billable": bool(billable),
        "tag_ids": _resolve_tags(store, wid, actor, body, [], new_tags=new_tags),
        "start_ts": ts(start), "stop_ts": stop_ts,
        "duration": duration, "running": running, "duronly": bool(body.get("duronly", True)),
        "created_with": body.get("created_with") or source, "at_ts": t.timestamp(), "created_ts": t.timestamp(),
        "deleted_ts": None, "source": "timetracker", "toggl_id": None,
    }
    if not running:
        assert_required_fields(ws, te)
    return te, recipients


OFFLINE_CREATE_RECEIPTS = "offline_create_receipts"
OFFLINE_CREATE_FIELDS = (set(TE_FIELDS) | {"client_id"}) - {"user_id", "shared_with_user_ids", "start_date"}


class _ReplayCreateReads:
    """Keep the live policy reads from create validation for the atomic write."""

    def __init__(self, store: Store):
        self.store = store
        self.docs: dict[tuple[str, Any], dict | None] = {}
        self.queries: dict[tuple[str, tuple], list[dict]] = {}

    def get(self, kind, id, *, fresh=False):
        key = (kind, id)
        if key not in self.docs:
            self.docs[key] = self.store.get(kind, id, fresh=True)
        return self.docs[key]

    def list(self, kind, *, fresh=False, **filters):
        key = (kind, tuple(sorted(filters.items())))
        if key not in self.queries:
            self.queries[key] = self.store.list(kind, fresh=True, **filters)
        return self.queries[key]

    def next_id(self):
        return self.store.next_id()

    def commit(self, writes):
        reads = [(kind, id, expected, None) for (kind, id), expected in self.docs.items()]

        def by_id(rows):
            return {row["id"]: row for row in rows}

        guards = [
            (kind, dict(filters), lambda rows, expected=by_id(expected): by_id(rows) == expected)
            for (kind, filters), expected in self.queries.items()
        ]
        return self.store.compare_and_put([*reads, *writes], guards=guards)


def _replay_account(store: Store, wid: int, actor: dict) -> dict:
    account = store.get("users", actor["id"], fresh=True)
    if not account:
        raise ApiError(403, "An active Time Tracker account is required")
    require_member(store, wid, account, fresh=True)
    return account


def _replayed_entry(store: Store, key: str, fingerprint: str, wid: int, uid: int) -> dict | None:
    receipt = store.get(OFFLINE_CREATE_RECEIPTS, key)
    if receipt is None:
        return None
    if receipt["fingerprint"] != fingerprint:
        raise ApiError(409, "This offline ID was already used with a different time entry")
    entry = store.get("time_entries", receipt["entry_id"])
    if not entry or entry.get("deleted_ts") or entry["workspace_id"] != wid or entry["user_id"] != uid:
        raise ApiError(410, "The time entry recorded for this offline ID is no longer available")
    return entry


def replay_time_entry_create(store: Store, wid: int, actor: dict, body: dict, offline_id: str) -> dict:
    reads = _ReplayCreateReads(store)
    account = _replay_account(reads, wid, actor)
    uid = account["id"]
    if body.get("user_id") is not None and str(body["user_id"]) != str(uid):
        raise ApiError(403, "Offline replay can only create your own time entries")
    if body.get("shared_with_user_ids") not in (None, []):
        raise ApiError(403, "Offline replay cannot share time entries")
    if body.get("workspace_id") is not None and str(body["workspace_id"]) != str(wid):
        raise ApiError(400, "workspace_id does not match the URL")

    canonical = _canonical_references(body)
    fields = {k: v for k, v in canonical.items() if k in OFFLINE_CREATE_FIELDS}
    try:
        fingerprint = hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(",", ":"), allow_nan=False)
                                     .encode()).hexdigest()
    except ValueError as exc:
        raise ApiError(400, "Invalid time entry payload") from exc
    key = f"{wid}:{uid}:{offline_id}"
    existing = _replayed_entry(store, key, fingerprint, wid, uid)
    if existing is not None:
        return existing

    new_tags: list[dict] = []
    current_actor = {**account, "time_tracker_guest": actor.get("time_tracker_guest", False)}
    try:
        te, _ = _prepare_time_entry(reads, wid, current_actor, canonical, "api", new_tags=new_tags)
    except (AttributeError, TypeError, ValueError, OverflowError) as exc:
        raise ApiError(400, "Invalid time entry payload") from exc
    receipt = {"id": key, "entry_id": te["id"], "fingerprint": fingerprint}
    created = [*(("tag", tag) for tag in new_tags), ("time_entry", te)]
    audit = [events.audit_record(store.next_id(), wid, current_actor, "created", kind, None, row)
             for kind, row in created]
    if not reads.commit([
        (OFFLINE_CREATE_RECEIPTS, key, None, receipt),
        ("time_entries", te["id"], None, te),
        *(("tags", tag["id"], None, tag) for tag in new_tags),
        *(("audit_log", row["id"], None, row) for row in audit),
    ]):
        _replay_account(store, wid, actor)
        existing = _replayed_entry(store, key, fingerprint, wid, uid)
        if existing is None:
            raise ApiError(503, "Workspace access changed during offline replay. Try again.")
        return existing

    for kind, row in created:
        events.dispatch_webhooks(store, wid, current_actor, "created", kind, row)
    return te


REQUIRED_FIELD_LABELS = {"project": "Project", "description": "Description", "tags": "Tags", "task": "Task"}


def assert_required_fields(ws: dict, te: dict) -> None:
    """Workspace time entry constraints (Toggl 'required fields'), checked when an entry is completed."""
    missing = []
    for f in ws.get("required_fields") or []:
        if f == "project" and not te.get("project_id"):
            missing.append(f)
        elif f == "description" and not (te.get("description") or "").strip():
            missing.append(f)
        elif f == "tags" and not te.get("tag_ids"):
            missing.append(f)
        elif f == "task" and not te.get("task_id"):
            missing.append(f)
    if missing:
        raise ApiError(400, "Fill out the required fields: " + ", ".join(REQUIRED_FIELD_LABELS.get(m, m) for m in missing))


def share_entry(store: Store, wid: int, actor: dict, te: dict, user_ids: list) -> list[dict]:
    """Share a time entry with teammates: each gets a pending invitation to add a copy to their own time."""
    te = get_entry(store, wid, actor, te["id"])
    if not te.get("project_id"):
        raise ApiError(400, "Assign a project to this entry before sharing it.")
    recipients = _share_recipients(store, wid, te["user_id"], te.get("project_id"), user_ids)
    return _create_share_invitations(store, wid, actor, te, recipients)


def _share_recipients(store, wid, owner_id, project_id, user_ids):
    recipients = {int(u) for u in user_ids if int(u) != owner_id}
    for uid in recipients:
        require_workspace_user(store, wid, uid)
        if project_id:
            _validate_project(store, wid, {"id": uid}, project_id)
    return recipients


def _create_share_invitations(store, wid, actor, te, recipients):
    out = []
    for uid in recipients:
        inv = {"id": store.next_id(), "workspace_id": int(wid), "time_entry_id": te["id"], "sender_id": actor["id"],
               "user_id": uid, "status": "pending", "at": iso(now())}
        store.put("entry_invitations", inv)
        out.append(inv)
    if out:
        te["shared_with"] = [{"user_id": i["user_id"], "status": "pending"} for i in out]
        store.put("time_entries", te)
    return out


def visible_invitation_entry(store: Store, actor: dict, inv: dict) -> dict | None:
    """Check the entry's current project before showing or copying it to the invitee."""
    src = store.get("time_entries", inv["time_entry_id"])
    if not src or src.get("deleted_ts") or src.get("workspace_id") != inv["workspace_id"]:
        return None
    try:
        _validate_project(store, inv["workspace_id"], actor, src.get("project_id"))
    except ApiError:
        return None
    return src


def respond_entry_invitation(store: Store, actor: dict, inv_id: int, accept: bool) -> dict:
    inv = store.get("entry_invitations", inv_id)
    if not inv or inv["user_id"] != actor["id"] or inv["status"] != "pending":
        raise ApiError(404, "Invitation not found")
    require_member(store, inv["workspace_id"], actor)
    src = visible_invitation_entry(store, actor, inv)
    result = None
    if accept:
        if not src:
            raise ApiError(404, "Time entry not found")
        if not src.get("project_id"):
            raise ApiError(400, "Not recorded. Ask the sender to assign a project, then accept again.")
        body = {"start": iso(from_ts(src["start_ts"])), "description": src.get("description"),
                "project_id": src.get("project_id"), "task_id": src.get("task_id"), "billable": src.get("billable"),
                "tag_ids": src.get("tag_ids"), "created_with": "shared"}
        if src.get("running"):
            body["duration"] = -1
        else:
            body["duration"] = src["duration"]
        result = create_time_entry(store, inv["workspace_id"], actor, body)
    inv["status"] = "accepted" if accept else "declined"
    store.put("entry_invitations", inv)
    if src:
        src["shared_with"] = [{**x, "status": inv["status"]} if x["user_id"] == actor["id"] else x for x in src.get("shared_with") or []]
        store.put("time_entries", src)
    return {"invitation": inv, "time_entry": result}


def get_entry(store: Store, wid: int, actor: dict, te_id: int) -> dict:
    require_member(store, wid, actor)
    te = store.get("time_entries", te_id)
    if not te or te["workspace_id"] != int(wid) or te.get("deleted_ts"):
        raise ApiError(404, "Time entry not found")
    if te["user_id"] != actor["id"] and not is_admin(store, wid, actor):
        raise ApiError(403, "Not your time entry")
    return te


MERGE_FIELDS = ("description", "project_id", "task_id", "billable", "tag_ids", "tags", "start", "stop", "duration", "user_id")


def _norm(field: str, v):
    if v is None:
        return None
    if field in ("start", "stop"):
        try:
            return ts(parse_dt(v))
        except ValueError:
            return v
    if field in ("tag_ids", "tags"):
        return sorted(v or [])
    if field == "description":
        return (v or "").strip()
    return v


def merge_against_base(te_view: dict, body: dict) -> tuple[dict, list[str], list[str]]:
    """Per-field merge for offline edits (the role of Toggl's per-property current/backup state).

    `body["_base"]` holds the values the client last saw from the server. A field the client did not change
    (body value == base value) is dropped, so a concurrent edit of that field on another device survives.
    Fields the client changed are applied (last writer wins only when both sides changed the same field).
    Returns (effective body, applied fields, fields kept from the server)."""
    base = body.get("_base")
    clean = {k: v for k, v in body.items() if k != "_base"}
    if not isinstance(base, dict):
        return clean, [k for k in clean if k in MERGE_FIELDS], []
    applied, kept = [], []
    for f in list(clean):
        if f not in MERGE_FIELDS or f not in base:
            continue
        if _norm(f, clean[f]) == _norm(f, base[f]):
            clean.pop(f)
            if _norm(f, te_view.get(f)) != _norm(f, base[f]):
                kept.append(f)  # changed on the server meanwhile; client did not touch it
        else:
            applied.append(f)
    return clean, applied, kept


def update_time_entry(store: Store, wid: int, actor: dict, te_id: int, body: dict) -> dict:
    wid = int(wid)
    ws = workspace(store, wid)
    te = get_entry(store, wid, actor, te_id)
    body = _canonical_references(body)
    apply_project_default = body.get("_billable_on_assignment") is True
    explicit_billable = "billable" in body
    if "_base" in body:
        body, applied, kept = merge_against_base(ser_time_entry(te, tag_name_map(store, wid)), body)
        te["_merge"] = {"applied": applied, "kept_server": kept}
    before = dict(te)
    before.pop("_merge", None)
    assert_unlocked(store, ws, te["user_id"], te["start_ts"])
    if te.get("project_id") and "project_id" in body and body["project_id"] is None:
        raise ApiError(400, PROJECT_REQUIRED_MESSAGE)
    validate_references(store, wid, actor, {**te, **body})
    if "user_id" in body and body["user_id"] and int(body["user_id"]) != te["user_id"]:
        te["user_id"] = _target_user(store, wid, actor, body, te["user_id"])
    if "description" in body:
        te["description"] = (body.get("description") or "").strip()
    if "project_id" in body:
        pid = body["project_id"]
        p = _validate_project(store, wid, actor, pid)
        if apply_project_default:
            if p is not None and not te.get("project_id") and not te.get("billable") and not explicit_billable:
                te["billable"] = bool(p.get("billable"))
        elif "billable" not in body and p is not None and body.get("_keep_billable") is not True:
            te["billable"] = bool(p.get("billable")) or te.get("billable", False)
        te["project_id"] = p["id"] if p else None
    if "task_id" in body:
        te["task_id"] = body["task_id"]
    if "billable" in body:
        te["billable"] = bool(body["billable"])
    if "tag_ids" in body or "tags" in body:
        te["tag_ids"] = _resolve_tags(store, wid, actor, {**body, "tag_ids": body.get("tag_ids", [])} if "tag_ids" in body
                                      else body, [] if body.get("tag_action") != "add" else te.get("tag_ids", []))
    start_ts = te["start_ts"]
    if body.get("start"):
        start_ts = ts(parse_dt(body["start"]))
    if te.get("running"):
        if body.get("stop") or (body.get("duration") is not None and int(body["duration"]) >= 0):
            stop_ts = ts(parse_dt(body["stop"])) if body.get("stop") else start_ts + int(body["duration"])
            te.update(running=False, stop_ts=stop_ts, duration=stop_ts - start_ts)
        else:
            te["duration"] = -start_ts
            if from_ts(start_ts) > now() + timedelta(minutes=1):
                raise ApiError(400, "Start time cannot be in the future")
    else:
        stop_ts = te["stop_ts"]
        if body.get("stop"):
            stop_ts = ts(parse_dt(body["stop"]))
            duration = stop_ts - start_ts
        elif body.get("duration") is not None and int(body["duration"]) >= 0:
            duration = int(body["duration"])
            stop_ts = start_ts + duration
        else:  # moving start keeps duration (Toggl behaviour)
            duration = te["duration"]
            stop_ts = start_ts + duration
        if duration < 0:
            raise ApiError(400, "Stop time must not be before Start time")
        te.update(stop_ts=stop_ts, duration=duration)
    te["start_ts"] = start_ts
    assert_unlocked(store, ws, te["user_id"], start_ts)
    te["at_ts"] = now().timestamp()
    merge_info = te.pop("_merge", None)
    store.put("time_entries", te)
    if merge_info is not None:
        te["_merge"] = merge_info
    events.emit(store, wid, actor, "updated", "time_entry", before, te)
    return te


def stop_time_entry(store: Store, wid: int, actor: dict, te_id: int, at: datetime | None = None, emit: bool = True,
                    owner_id: int | None = None) -> dict:
    stop = at or now()
    while True:
        before = get_entry(store, wid, actor, te_id)
        if owner_id is not None and before["user_id"] != owner_id:
            raise ApiError(403, "Not your time entry")
        if not before.get("running"):
            return before
        stop_ts = max(ts(stop), before["start_ts"])
        te = {**before, "running": False, "stop_ts": stop_ts,
              "duration": stop_ts - before["start_ts"], "at_ts": now().timestamp()}
        assert_required_fields(workspace(store, int(wid)), te)
        if store.put_if("time_entries", te, lambda current: current == before):
            if emit:
                events.emit(store, int(wid), actor, "updated", "time_entry", before, te)
            return te


def delete_time_entry(store: Store, wid: int, actor: dict, te_id: int) -> None:
    ws = workspace(store, int(wid))
    te = get_entry(store, wid, actor, te_id)
    assert_unlocked(store, ws, te["user_id"], te["start_ts"])
    before = dict(te)
    t = now().timestamp()
    te.update(deleted_ts=t, at_ts=t, running=False)  # soft delete keeps sync ("since") and audit intact
    if te.get("source") == "toggl-import":
        te["deleted_from_source"] = False
    store.put("time_entries", te)
    events.emit(store, int(wid), actor, "deleted", "time_entry", before, None)


def bulk_patch_time_entries(store: Store, wid: int, actor: dict, ids: list[int], ops: list[dict]) -> dict:
    """PATCH /workspaces/{wid}/time_entries/{ids}: JSON-patch style ops (Toggl v9)."""
    success, failure = [], []
    for te_id in ids:
        try:
            te = get_entry(store, wid, actor, te_id)
            body: dict[str, Any] = {}
            for op in ops:
                path = op.get("path", "").strip("/")
                if op.get("op") in ("replace", "add") and path in ("tag_ids", "tags") and op.get("op") == "add":
                    body[path] = list(set((te.get("tag_ids") or []) + list(op.get("value") or []))) if path == "tag_ids" else op["value"]
                elif op.get("op") == "remove" and path == "tag_ids":
                    body["tag_ids"] = [t for t in te.get("tag_ids", []) if t not in (op.get("value") or [])]
                elif op.get("op") in ("replace", "add"):
                    body[path] = op.get("value")
                else:
                    raise ApiError(400, f"unsupported op {op}")
            update_time_entry(store, wid, actor, te_id, body)
            success.append(te_id)
        except ApiError as e:
            failure.append({"id": te_id, "message": e.message})
    return {"success": success, "failure": failure}


def without_import_mirrors(rows: list[dict]) -> list[dict]:
    """Count an unambiguous, exact Toggl/native pair once; preserve stored originals.

    Same-source duplicates, running/deleted entries and near matches are not paired.
    Repeated application is safe, including through nested visibility/report helpers.
    """
    groups = defaultdict(list)
    for row in rows:
        if row.get("running") or row.get("deleted_ts") or row.get("created_with") == "duplicate":
            continue
        if any(row.get(k) is None for k in ("id", "workspace_id", "user_id", "start_ts", "stop_ts", "duration")):
            continue
        if row["duration"] < 0:
            continue
        key = (row["workspace_id"], row["user_id"], row.get("project_id"), row.get("task_id"),
               row.get("description") or "", bool(row.get("billable")), tuple(sorted(row.get("tag_ids") or [])),
               row["start_ts"], row["stop_ts"], row["duration"])
        groups[key].append(row)
    hidden = set()
    for group in groups.values():
        if len(group) == 2 and {r.get("source") for r in group} == {"toggl-import", "timetracker"}:
            native = next(r for r in group if r["source"] == "timetracker")
            if group[0]["id"] != group[1]["id"]:
                hidden.add(native["id"])
    return [r for r in rows if r.get("id") not in hidden]


def user_entries(store: Store, user_id: int, start_ts: int, end_ts: int, include_deleted: bool = False,
                 include_import_mirrors: bool = False, include_overlaps: bool = False) -> list[dict]:
    rows = store.range("time_entries", "start_ts", start_ts, end_ts, user_id=int(user_id))
    if include_overlaps:
        rows.extend(store.carry_in_entries(int(user_id), start_ts))
        rows.extend(te for te in running_entries(store, user_id) if te["start_ts"] < start_ts)
    wids = {m["wid"] for m in store.list("workspace_users", uid=int(user_id))
            if m.get("active", True) and not m.get("inactive")}
    rows = [r for r in rows if r["workspace_id"] in wids and (include_deleted or not r.get("deleted_ts"))]
    return rows if include_import_mirrors else without_import_mirrors(rows)


def workspace_entries(store: Store, wid: int, start_ts: int, end_ts: int, *, user_id: int | None = None,
                      projection: tuple[str, ...] | None = None) -> list[dict]:
    scope = {"workspace_id": int(wid)} if user_id is None else {"user_id": user_id, "workspace_id": int(wid)}
    rows = store.range("time_entries", "start_ts", start_ts, end_ts, projection=projection, **scope)
    return [r for r in rows if not r.get("deleted_ts")]


def entry_seconds(te: dict, at_ts: int | None = None) -> int:
    if te.get("running"):
        return max(0, (at_ts or ts(now())) - te["start_ts"])
    return int(te["duration"])


# ----------------------------------------------------------------------------- organisation objects
def _touch(doc: dict) -> dict:
    doc["at"] = iso(now())
    return doc


def create_project(store: Store, wid: int, actor: dict, body: dict) -> dict:
    ws = workspace(store, wid)
    require_member(store, wid, actor)
    if ws.get("only_admins_may_create_projects") and not is_admin(store, wid, actor):
        raise ApiError(403, "Only admins may create projects in this workspace")
    body = _canonical_references(body)
    validate_references(store, wid, actor, body)
    if body.get("template_id"):
        _validate_project(store, wid, actor, int(body["template_id"]))
    name = (body.get("name") or "").strip()
    if not name:
        raise ApiError(400, "Project name must not be empty")
    if any(p["name"].lower() == name.lower() and not p.get("server_deleted_at") and p.get("client_id") == body.get("client_id")
           for p in store.list("projects", workspace_id=int(wid))):
        raise ApiError(400, "Name has already been taken")
    p = _touch({
        "id": store.next_id(), "workspace_id": int(wid), "client_id": body.get("client_id"), "name": name,
        "is_private": bool(body.get("is_private", ws.get("projects_private_by_default", False))),
        "active": bool(body.get("active", True)), "color": body.get("color"),
        "billable": bool(body.get("billable", ws.get("projects_billable_by_default", True))),
        "template": bool(body.get("template", False)), "template_id": body.get("template_id"),
        "estimated_hours": body.get("estimated_hours"), "auto_estimates": bool(body.get("auto_estimates", False)),
        "rate": body.get("rate"), "fixed_fee": body.get("fixed_fee"), "currency": body.get("currency") or ws.get("default_currency", "USD"),
        "start_date": body.get("start_date") or date.today().isoformat(), "end_date": body.get("end_date"),
        "created_at": iso(now()), "server_deleted_at": None, "creator_id": actor["id"],
    })
    if p["template_id"]:  # copy members and tasks from a template project
        for pu in store.list("project_users", workspace_id=int(wid), project_id=int(p["template_id"])):
            store.put("project_users", {**pu, "id": store.next_id(), "project_id": p["id"]})
        for t in store.list("tasks", workspace_id=int(wid), project_id=int(p["template_id"])):
            store.put("tasks", {**t, "id": store.next_id(), "project_id": p["id"]})
    store.put("projects", p)
    if p["is_private"]:  # creator becomes a manager so they can still see it
        store.put("project_users", _touch({"id": store.next_id(), "project_id": p["id"], "user_id": actor["id"],
                                           "workspace_id": int(wid), "manager": True}))
    events.emit(store, int(wid), actor, "created", "project", None, p)
    return p


def update_project(store: Store, wid: int, actor: dict, pid: int, body: dict) -> dict:
    require_member(store, wid, actor)
    body = _canonical_references(body)
    validate_references(store, wid, actor, body)
    p = store.get("projects", pid)
    if not p or p["workspace_id"] != int(wid):
        raise ApiError(404, "Project not found")
    managers = {pu["user_id"] for pu in store.list("project_users", workspace_id=int(wid), project_id=pid) if pu.get("manager")}
    if not is_admin(store, wid, actor) and actor["id"] not in managers:
        raise ApiError(403, "Only admins and project managers can edit projects")
    before = dict(p)
    for k in ("name", "client_id", "is_private", "active", "color", "billable", "template", "estimated_hours",
              "auto_estimates", "rate", "fixed_fee", "currency", "start_date", "end_date", "pinned", "labor_cost"):
        if k in body:
            p[k] = body[k]
    _touch(p)
    store.put("projects", p)
    events.emit(store, int(wid), actor, "updated", "project", before, p)
    return p


def delete_project(store: Store, wid: int, actor: dict, pid: int) -> None:
    require_admin(store, wid, actor)
    p = store.get("projects", pid)
    if not p or p["workspace_id"] != int(wid):
        raise ApiError(404, "Project not found")
    before = dict(p)
    p["server_deleted_at"] = iso(now())
    p["active"] = False
    store.put("projects", p)
    events.emit(store, int(wid), actor, "deleted", "project", before, None)


def simple_create(store: Store, kind: str, wid: int, actor: dict, doc: dict, admin_only: bool = False, entity: str | None = None) -> dict:
    require_member(store, wid, actor)
    if admin_only:
        require_admin(store, wid, actor)
    validate_references(store, wid, actor, doc)
    doc = _touch({"id": store.next_id(), **doc, "creator_id": actor["id"]})
    store.put(kind, doc)
    events.emit(store, int(wid), actor, "created", entity or kind.rstrip("s"), None, doc)
    return doc


def simple_update(store: Store, kind: str, wid: int, actor: dict, id: int, body: dict, allowed: tuple, admin_only=True,
                  entity: str | None = None) -> dict:
    require_member(store, wid, actor)
    doc = store.get(kind, id)
    if not doc or _doc_wid(kind, doc) != int(wid):
        raise ApiError(404, "Not found")
    if admin_only:
        require_admin(store, wid, actor)
    validate_references(store, wid, actor, {**doc, **{k: body[k] for k in allowed if k in body}})
    before = dict(doc)
    for k in allowed:
        if k in body:
            doc[k] = body[k]
    _touch(doc)
    store.put(kind, doc)
    events.emit(store, int(wid), actor, "updated", entity or kind.rstrip("s"), before, doc)
    return doc


def _doc_wid(kind: str, doc: dict) -> int:
    if kind == "workspaces":
        return int(doc["id"])
    return int(doc.get("workspace_id") or doc.get("wid") or 0)


def simple_delete(store: Store, kind: str, wid: int, actor: dict, id: int, admin_only=True, entity: str | None = None) -> None:
    require_member(store, wid, actor)
    doc = store.get(kind, id)
    if not doc or _doc_wid(kind, doc) != int(wid):
        raise ApiError(404, "Not found")
    if admin_only:
        require_admin(store, wid, actor)
    store.delete(kind, id)
    events.emit(store, int(wid), actor, "deleted", entity or kind.rstrip("s"), doc, None)


def create_tag(store: Store, wid: int, actor: dict, body: dict, *, pending: list[dict] | None = None) -> dict:
    require_member(store, wid, actor)
    ws = workspace(store, wid)
    if ws.get("only_admins_may_create_tags") and not is_admin(store, wid, actor):
        raise ApiError(403, "Only admins may create tags")
    name = (body.get("name") or "").strip()
    if not name:
        raise ApiError(400, "Tag name must not be empty")
    for t in [*store.list("tags", workspace_id=int(wid), fresh=pending is not None), *(pending or [])]:
        if t["name"].lower() == name.lower():
            return t
    doc = {"workspace_id": int(wid), "name": name, "deleted_at": None}
    if pending is None:
        return simple_create(store, "tags", wid, actor, doc, entity="tag")
    tag = _touch({"id": store.next_id(), **doc, "creator_id": actor["id"]})
    pending.append(tag)
    return tag
