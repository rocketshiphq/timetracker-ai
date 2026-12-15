"""Toggl Track API v9-compatible routes (the subset existing integrations use, plus full timer CRUD)."""
from __future__ import annotations

import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from google.api_core.exceptions import DeadlineExceeded, FailedPrecondition

from . import domain, events
from . import auth
from .auth import current_user
from .domain import ApiError
from .store import Store, get_store
from .timeutil import day_bounds, iso, now, parse_dt, ts

router = APIRouter(prefix="/api/v9")


def store_dep() -> Store:
    return get_store()


def user_dep(request: Request, store: Store = Depends(store_dep)) -> dict:
    user = current_user(request, store)
    if "wid" in request.path_params:
        domain.require_member(store, int(request.path_params["wid"]), user)
    return user


async def body_of(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        return {}
    from .privacy import editable_body
    return editable_body(data) if isinstance(data, (dict, list)) else {}


# ----------------------------------------------------------------------------- me
@router.get("/me")
def me(with_related_data: bool = False, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    out = domain.ser_me(user)
    if with_related_data:
        wids = [m["wid"] for m in store.list("workspace_users", uid=user["id"]) if m.get("active", True) and not m.get("inactive")]
        out["workspaces"] = [domain.ser_workspace(store.get("workspaces", w), domain.is_admin(store, w, user)) for w in wids]
        out["projects"] = my_projects(store=store, user=user)
        out["clients"] = my_clients(store=store, user=user)
        out["tags"] = my_tags(store=store, user=user)
        out["time_entries"] = [domain.ser_time_entry(te) for te in _recent(store, user)]
    return out


@router.put("/me")
async def update_me(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    if "default_workspace_id" in body:
        domain.require_member(store, int(body["default_workspace_id"]), user)
    before = dict(user)
    for k in ("fullname", "timezone", "beginning_of_week", "default_workspace_id", "image_url"):
        if k in body:
            user[k] = body[k]
    user["at"] = iso(now())
    store.put("users", user)
    events.emit(store, user.get("default_workspace_id") or 0, user, "updated", "user", before, user)
    return domain.ser_me(user)


def _recent(store: Store, user: dict, days: int = 9, include_import_mirrors: bool = True) -> list[dict]:
    hi = ts(now()) + 86400
    return sorted(domain.user_entries(store, user["id"], hi - (days + 1) * 86400, hi,
                                     include_import_mirrors=include_import_mirrors), key=lambda t: -t["start_ts"])


@router.get("/me/time_entries")
def my_time_entries(start_date: str | None = None, end_date: str | None = None, since: int | None = None,
                    before: str | None = None, meta: bool = False, include_sharing: bool = False,
                    include_import_mirrors: bool = True, include_overlaps: bool = False,
                    store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if since is not None:  # incremental sync: everything changed since, including deletions
        if not include_import_mirrors:
            raise ApiError(400, "Incremental sync requires include_import_mirrors=true")
        rows = store.range("time_entries", "at_ts", float(since), float("inf"), user_id=user["id"])
    elif start_date or end_date:
        if not (start_date and end_date):
            raise ApiError(400, "start_date and end_date must both be set")
        lo = ts(parse_dt(start_date))
        hi = ts(parse_dt(end_date))
        if len(end_date) == 10:  # a bare end date is inclusive of that day in the user's zone
            lo, hi = day_bounds(start_date, end_date, user.get("timezone"))
        rows = domain.user_entries(store, user["id"], lo, hi, include_import_mirrors=include_import_mirrors,
                                   include_overlaps=include_overlaps)
    elif before:
        hi = ts(parse_dt(before))
        rows = domain.user_entries(store, user["id"], hi - 90 * 86400, hi, include_import_mirrors=include_import_mirrors)
    else:
        rows = _recent(store, user, include_import_mirrors=include_import_mirrors)
    wids = set(_member_wids(store, user))
    rows = [r for r in rows if r["workspace_id"] in wids]
    rows.sort(key=lambda t: -t["start_ts"])
    tag_names: dict = {}
    for wid in {r["workspace_id"] for r in rows}:
        tag_names.update(domain.tag_name_map(store, wid))
    out = []
    for r in rows:
        m = None
        if meta:
            p = store.get("projects", r["project_id"]) if r.get("project_id") else None
            if p and p.get("workspace_id") != r["workspace_id"]:
                p = None
            c = store.get("clients", p["client_id"]) if p and p.get("client_id") else None
            if c and c.get("wid") != r["workspace_id"]:
                c = None
            m = {"project_name": p["name"] if p else None, "project_color": p.get("color") if p else None,
                 "project_active": p.get("active") if p else None, "client_name": c["name"] if c else None,
                 "client_id": c["id"] if c else None}
        out.append(domain.ser_time_entry(r, tag_names, m))
    return out


@router.get("/me/time_entries/current")
def current_entry(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    te = domain.running_entry(store, user["id"])
    return domain.ser_time_entry(te, domain.tag_name_map(store, te["workspace_id"])) if te else None


@router.get("/me/time_entries/running")
def running_entries(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    entries = domain.running_entries(store, user["id"])
    tag_names = {wid: domain.tag_name_map(store, wid) for wid in {te["workspace_id"] for te in entries}}
    return [domain.ser_time_entry(te, tag_names[te["workspace_id"]]) for te in entries]


@router.get("/me/time_entries/{te_id}")
def my_entry(te_id: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    te = store.get("time_entries", te_id)
    if not te or te["user_id"] != user["id"] or te.get("deleted_ts"):
        raise ApiError(404, "Time entry not found")
    domain.require_member(store, te["workspace_id"], user)
    return domain.ser_time_entry(te, domain.tag_name_map(store, te["workspace_id"]))


@router.get("/me/workspaces")
def my_workspaces(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    out = []
    for m in store.list("workspace_users", uid=user["id"]):
        ws = store.get("workspaces", m["wid"])
        if ws and m.get("active", True) and not m.get("inactive"):
            out.append(domain.ser_workspace(ws, domain.is_admin(store, ws["id"], user)))
    return out


@router.get("/me/organizations")
def my_organizations(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    orgs = {}
    for m in store.list("workspace_users", uid=user["id"]):
        ws = store.get("workspaces", m["wid"])
        if ws and m.get("active", True) and not m.get("inactive"):
            org = store.get("organizations", ws["organization_id"])
            if org:
                orgs[org["id"]] = {**org, "admin": domain.is_admin(store, ws["id"], user)}
    return list(orgs.values())


def _member_wids(store: Store, user: dict) -> list[int]:
    return [m["wid"] for m in store.list("workspace_users", uid=user["id"]) if m.get("active", True) and not m.get("inactive")]


@router.get("/me/projects")
def my_projects(include_archived: bool = True, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    out = []
    for wid in _member_wids(store, user):
        vis = domain.visible_project_ids(store, wid, user)
        clients = {c["id"]: c["name"] for c in store.list("clients", wid=wid)}
        for p in store.list("projects", workspace_id=wid):
            if p.get("server_deleted_at") or (vis is not None and p["id"] not in vis):
                continue
            if not include_archived and not p.get("active", True):
                continue
            entry = domain.ser_project(p, client_name=clients.get(p.get("client_id")))
            if user.get("time_tracker_guest"):
                entry = {k: entry[k] for k in ("id", "workspace_id", "client_id", "client_name", "name",
                                                "color", "active", "billable", "can_track_time")}
            out.append(entry)
    return sorted(out, key=lambda p: p["name"].lower())


@router.get("/me/clients")
def my_clients(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if user.get("time_tracker_guest"):
        return []
    return [domain.ser_client(c) for wid in _member_wids(store, user) for c in store.list("clients", wid=wid)]


@router.get("/me/tags")
def my_tags(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    tags = [domain.ser_tag(t) for wid in _member_wids(store, user) for t in store.list("tags", workspace_id=wid)]
    if user.get("time_tracker_guest"):
        return [{k: tag[k] for k in ("id", "name", "workspace_id", "deleted_at")} for tag in tags]
    return tags


@router.get("/me/tasks")
def my_tasks(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    out = []
    for wid in _member_wids(store, user):
        vis = domain.visible_project_ids(store, wid, user)
        out.extend(domain.ser_task(t) for t in store.list("tasks", workspace_id=wid)
                   if t.get("active", True) and (vis is None or t["project_id"] in vis))
    if user.get("time_tracker_guest"):
        return [{k: task[k] for k in ("id", "name", "active", "project_id", "workspace_id")} for task in out]
    return out


@router.get("/me/preferences")
def my_preferences(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return (store.get("preferences", user["id"]) or {}).get("values", {})


@router.post("/me/preferences")
async def set_preferences(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    if "calendar_ics_urls" in body:
        from .outbound import validate_url
        urls = body["calendar_ics_urls"]
        if not isinstance(urls, list) or len(urls) > 5:
            raise ApiError(400, "calendar_ics_urls must be a list of at most five HTTPS URLs")
        try:
            for url in urls:
                validate_url(url)
        except ValueError as exc:
            raise ApiError(400, str(exc))
    doc = store.get("preferences", user["id"]) or {"id": user["id"], "values": {}}
    doc["values"].update(body)
    store.put("preferences", doc)
    return doc["values"]


# ----------------------------------------------------------------------------- favorites
@router.get("/me/favorites")
def favorites(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    wids = set(_member_wids(store, user))
    return sorted([f for f in store.list("favorites", user_id=user["id"]) if f["workspace_id"] in wids], key=lambda f: f.get("rank", 0))


@router.post("/me/favorites")
async def add_favorite(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    if not body.get("description") and not body.get("project_id"):
        raise ApiError(400, "Your Favorite must contain either a description or a project")
    fav = {"id": store.next_id(), "user_id": user["id"], "workspace_id": int(body.get("workspace_id") or user.get("default_workspace_id")),
           "description": body.get("description") or "", "project_id": body.get("project_id"), "task_id": body.get("task_id"),
           "tag_ids": body.get("tag_ids") or [], "billable": bool(body.get("billable")),
           "rank": int(body.get("rank") or len(store.list("favorites", user_id=user["id"])) + 1)}
    domain.validate_references(store, fav["workspace_id"], user, fav)
    store.put("favorites", fav)
    return fav


@router.put("/me/favorites")
async def update_favorite(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    fav = store.get("favorites", body.get("favorite_id") or body.get("id"))
    if not fav or fav["user_id"] != user["id"]:
        raise ApiError(404, "Favorite not found")
    for k in ("description", "project_id", "task_id", "tag_ids", "billable", "rank"):
        if k in body:
            fav[k] = body[k]
    domain.validate_references(store, fav["workspace_id"], user, fav)
    store.put("favorites", fav)
    return fav


@router.delete("/me/favorites/{fid}")
def delete_favorite(fid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    fav = store.get("favorites", fid)
    if not fav or fav["user_id"] != user["id"]:
        raise ApiError(404, "Favorite not found")
    domain.require_member(store, fav["workspace_id"], user)
    store.delete("favorites", fid)
    return None


# ----------------------------------------------------------------------------- time entries
def _ser(store, te):
    return domain.ser_time_entry(te, domain.tag_name_map(store, te["workspace_id"]))


@router.post("/workspaces/{wid}/time_entries")
async def create_entry(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return _ser(store, domain.create_time_entry(store, wid, user, await body_of(request)))


@router.post("/workspaces/{wid}/offline-replay/v1")
async def offline_replay_create(wid: int, request: Request, expected_user_id: str = "", operation: str = "",
                                offline_id: str = "", store: Store = Depends(store_dep)):
    user = current_user(request, store, allow_provisioning=False)
    if not (re.fullmatch(r"[0-9]{1,20}", expected_user_id) and int(expected_user_id) > 0):
        raise ApiError(400, "A positive expected_user_id is required")
    if int(expected_user_id) != user["id"]:
        raise ApiError(409, "The offline entry belongs to a different signed-in account")
    if operation != "create" or not re.fullmatch(r"tmp-[a-f0-9]{32}", offline_id):
        raise ApiError(400, "Offline replay requires a create operation and a valid offline_id")
    body = await body_of(request)
    if not isinstance(body, dict):
        raise ApiError(400, "Expected a time entry object")
    entry = domain.replay_time_entry_create(store, wid, user, body, offline_id)
    return domain.ser_time_entry(entry, domain.tag_name_map(store, wid, fresh=True))


@router.get("/workspaces/{wid}/time_entries/{te_id}")
def get_entry(wid: int, te_id: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return _ser(store, domain.get_entry(store, wid, user, te_id))


@router.put("/workspaces/{wid}/time_entries/{te_id}")
async def put_entry(wid: int, te_id: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    te = domain.update_time_entry(store, wid, user, te_id, await body_of(request))
    merge = te.pop("_merge", None)
    out = _ser(store, te)
    if merge is None:
        return out  # Toggl-identical response
    return JSONResponse(out, headers={"X-TT-Merge-Applied": ",".join(merge["applied"]),
                                      "X-TT-Merge-Kept-Server": ",".join(merge["kept_server"])})


@router.patch("/workspaces/{wid}/time_entries/{te_id}/stop")
def stop_entry(request: Request, wid: int, te_id: int, at: datetime | None = None, expected_user_id: int | None = None,
               store: Store = Depends(store_dep)):
    user = current_user(request, store)
    if expected_user_id is not None and expected_user_id != user["id"]:
        raise ApiError(409, "The timer belongs to a different signed-in account")
    if at is not None:
        if at.tzinfo is None:
            raise ApiError(400, "Stop time must include a timezone")
        at = min(at.astimezone(timezone.utc), now())
    return _ser(store, domain.stop_time_entry(store, wid, user, te_id, at=at, owner_id=expected_user_id))


@router.patch("/workspaces/{wid}/time_entries/{ids}")
async def patch_entries(wid: int, ids: str, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    ops = await body_of(request)
    if not isinstance(ops, list):
        raise ApiError(400, "Expected a JSON patch array")
    return domain.bulk_patch_time_entries(store, wid, user, [int(x) for x in ids.split(",") if x], ops)


@router.delete("/workspaces/{wid}/time_entries/{te_id}")
def delete_entry(wid: int, te_id: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.delete_time_entry(store, wid, user, te_id)
    return None


# ----------------------------------------------------------------------------- workspaces & members
@router.get("/workspaces/{wid}")
def get_workspace(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    return domain.ser_workspace(domain.workspace(store, wid), domain.is_admin(store, wid, user))


WS_EDITABLE = ("name", "default_hourly_rate", "default_currency", "only_admins_may_create_projects",
               "only_admins_may_create_tags", "only_admins_see_team_dashboard", "projects_billable_by_default",
               "projects_private_by_default", "projects_enforce_billable", "limit_public_project_data", "rounding",
               "rounding_minutes", "report_locked_at", "working_hours_in_minutes", "disable_approvals",
               "required_fields")


@router.put("/workspaces/{wid}")
async def put_workspace(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    ws = domain.simple_update(store, "workspaces", wid, user, wid, body, WS_EDITABLE, entity="workspace")
    return domain.ser_workspace(ws, True)


@router.get("/workspaces/{wid}/users")
def ws_users(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    out = []
    for m in store.list("workspace_users", wid=wid):
        u = store.get("users", m["uid"]) or {}
        out.append({"id": m["uid"], "fullname": u.get("fullname") or m.get("name"), "email": u.get("email") or m.get("email"),
                    "is_active": bool(m.get("active", True)) and not m.get("inactive"), "is_admin": bool(m.get("admin")),
                    "inactive": bool(m.get("inactive"))})
    return out


@router.get("/workspaces/{wid}/workspace_users")
def ws_workspace_users(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    admin = domain.is_admin(store, wid, user)
    out = []
    for m in store.list("workspace_users", wid=wid):
        account = store.get("users", m["uid"])
        row = domain.ser_workspace_user(m, account)
        if admin and account and account.get("active") is False:
            row["account_active"] = False
        if not admin:
            row.update(rate=None, labor_cost=None)
        out.append(row)
    return out


@router.put("/workspaces/{wid}/workspace_users/{wuid}")
async def put_workspace_user(wid: int, wuid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    if body.get("reactivate") is True:
        return reactivate_workspace_user(store, wid, user, wuid)
    if "role" in body:
        body["admin"] = body["role"] == "admin"
    if "inactive" in body:
        body["active"] = not body["inactive"]
    elif "active" in body:
        body["inactive"] = not body["active"]
    m = domain.simple_update(store, "workspace_users", wid, user, wuid, body,
                             ("admin", "active", "inactive", "rate", "labor_cost", "group_ids", "working_hours_in_minutes"),
                             entity="workspace_user")
    return domain.ser_workspace_user(m, store.get("users", m["uid"]))


def reactivate_workspace_user(store: Store, wid: int, actor: dict, wuid: int) -> dict:
    domain.require_admin(store, wid, actor)
    member = store.get("workspace_users", wuid, fresh=True)
    if not member or member["wid"] != wid:
        raise ApiError(404, "Not found")
    uid = member["uid"]
    account = store.get("users", uid, fresh=True)
    if not account:
        raise ApiError(409, "This member has no Time Tracker account")
    account_disabled = not account.get("active", True)
    guards = []
    if account_disabled:
        email = (account.get("email") or "").strip().casefold()
        company_domain = "@" + auth.settings.allowed_domain.casefold()
        signin_emails = {address for address in auth.user_emails(account) if address.endswith(company_domain)}
        if (account.get("source") != "toggl-import" or member.get("source") != "toggl-import"
                or account.get("toggl_user_id") != uid or account.get("former_member")
                or account.get("default_workspace_id") != wid
                or email not in signin_emails
                or (member.get("email") or "").strip().casefold() != email):
            raise ApiError(409, "This account needs an organization administrator to restore access")
        guards = [
            ("workspace_users", {"uid": uid}, lambda rows: rows == [member]),
            ("users", {}, lambda rows: all(u["id"] == uid or not signin_emails.intersection(auth.user_emails(u))
                                         for u in rows)),
        ]
    elif member.get("active", True) and not member.get("inactive"):
        return domain.ser_workspace_user(member, account)

    # Recheck the actor and membership scope as part of the same write.
    acting_account = store.get("users", actor["id"], fresh=True)
    acting_membership = store.list("workspace_users", uid=actor["id"], wid=wid, fresh=True)
    if (not acting_account or not acting_account.get("active", True) or len(acting_membership) != 1
            or not acting_membership[0].get("active", True) or acting_membership[0].get("inactive")
            or not (acting_membership[0].get("admin") or acting_membership[0].get("role") in ("admin", "owner"))):
        raise ApiError(403, "Only workspace admins can do this")
    stamp = iso(now())
    updated_account = {**account, "active": True, "at": stamp} if account_disabled else account
    updated_member = {**member, "active": True, "inactive": False, "at": stamp}
    if not store.compare_and_put([
            ("users", actor["id"], acting_account, None),
            ("workspace_users", acting_membership[0]["id"], acting_membership[0], None),
            ("users", uid, account, updated_account if account_disabled else None),
            ("workspace_users", wuid, member, updated_member),
    ], guards=guards):
        raise ApiError(409, "This member’s access changed or the account needs an organization administrator. "
                            "Refresh the Members page before trying again.")
    before = {**member, "account_active": False} if account_disabled else member
    after = {**updated_member, "account_active": True} if account_disabled else updated_member
    events.emit(store, wid, actor, "updated", "workspace_user", before, after)
    return domain.ser_workspace_user(updated_member, updated_account)


# ----------------------------------------------------------------------------- projects
_PROJECT_TOTAL_FIELDS = (
    "id", "workspace_id", "user_id", "project_id", "task_id", "description", "billable", "tag_ids",
    "start_ts", "stop_ts", "duration", "running", "deleted_ts", "source", "created_with",
)


def _actual_seconds(store: Store, wid: int, user: dict, project_ids: set[int]) -> dict[int, int]:
    if not project_ids:
        return {}
    # The project page has already applied project visibility. In a restricted
    # workspace, members can see only their own entries on those projects.
    own_only = (not domain.is_admin(store, wid, user)
                and domain.workspace(store, wid).get("only_admins_see_team_dashboard", True))

    def collect(rows, *, collapse=True):
        totals: dict[int, int] = {}
        eligible = [r for r in rows if r.get("project_id") in project_ids and not r.get("deleted_ts") and not r.get("running")]
        for row in (domain.without_import_mirrors(eligible) if collapse else eligible):
            pid = row["project_id"]
            totals[pid] = totals.get(pid, 0) + row["duration"]
        return totals

    try:
        return store.project_totals(wid, user["id"] if own_only else None, 0, ts(now()) + 86400,
                                    project_ids, _PROJECT_TOTAL_FIELDS, collect)
    except DeadlineExceeded as exc:
        raise ApiError(504, "Tracked hours took too long to load") from exc
    except FailedPrecondition as exc:
        if "index" not in str(exc).lower():
            raise
        raise ApiError(503, "Tracked hours are temporarily unavailable") from exc


@router.get("/workspaces/{wid}/projects")
def ws_projects(wid: int, active: str = "true", per_page: int = 151, page: int = 1, name: str | None = None,
                client_ids: str | None = None, with_actual: bool = False,
                store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    vis = domain.visible_project_ids(store, wid, user)
    clients = {c["id"]: c["name"] for c in store.list("clients", wid=wid)}
    rows = [p for p in store.list("projects", workspace_id=wid) if not p.get("server_deleted_at")]
    if active in ("true", "false"):
        want = active == "true"
        rows = [p for p in rows if bool(p.get("active", True)) == want]
    if vis is not None:
        rows = [p for p in rows if p["id"] in vis]
    if name:
        rows = [p for p in rows if name.lower() in p["name"].lower()]
    if client_ids:
        cset = {int(x) for x in client_ids.split(",") if x}
        rows = [p for p in rows if p.get("client_id") in cset]
    rows.sort(key=lambda p: p["name"].lower())  # Toggl pages alphabetically
    per_page = max(1, min(per_page, 200 if per_page != 500 else 500))
    chunk = rows[(page - 1) * per_page: page * per_page]
    actual = _actual_seconds(store, wid, user, {p["id"] for p in chunk}) if with_actual else {}
    return [domain.ser_project(p, actual.get(p["id"], 0) if with_actual else None, clients.get(p.get("client_id")), len(rows)) for p in chunk]


@router.get("/workspaces/{wid}/projects/{pid}")
def ws_project(wid: int, pid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    p = store.get("projects", pid)
    vis = domain.visible_project_ids(store, wid, user)
    if not p or p["workspace_id"] != wid or (vis is not None and pid not in vis):
        raise ApiError(404, "Project not found")
    actual = sum(te["duration"] for te in domain.project_entries(store, wid, user, pid)
                 if not te.get("deleted_ts") and not te.get("running"))
    return domain.ser_project(p, actual)


@router.post("/workspaces/{wid}/projects")
async def create_project(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return domain.ser_project(domain.create_project(store, wid, user, await body_of(request)))


@router.put("/workspaces/{wid}/projects/{pid}")
async def update_project(wid: int, pid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return domain.ser_project(domain.update_project(store, wid, user, pid, await body_of(request)))


@router.delete("/workspaces/{wid}/projects/{pid}")
def delete_project(wid: int, pid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.delete_project(store, wid, user, pid)
    return None


# ----------------------------------------------------------------------------- project users (members, rates)
@router.get("/workspaces/{wid}/project_users")
def project_users(wid: int, project_ids: str | None = None, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    vis = domain.visible_project_ids(store, wid, user)
    rows = [r for r in store.list("project_users", workspace_id=wid) if vis is None or r["project_id"] in vis]
    if project_ids:
        ids = {int(x) for x in project_ids.split(",") if x}
        rows = [r for r in rows if r["project_id"] in ids]
    admin = domain.is_admin(store, wid, user)
    return [domain.ser_project_user(r) if admin else {**domain.ser_project_user(r), "rate": None, "labor_cost": None} for r in rows]


@router.post("/workspaces/{wid}/project_users")
async def add_project_user(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    domain.require_admin(store, wid, user)
    domain.validate_references(store, wid, user, b)
    for pu in store.list("project_users", workspace_id=wid, project_id=int(b["project_id"]), user_id=int(b["user_id"])):
        raise ApiError(400, "User is already a project member")
    return domain.ser_project_user(domain.simple_create(store, "project_users", wid, user, {
        "project_id": int(b["project_id"]), "user_id": int(b["user_id"]), "workspace_id": wid,
        "manager": bool(b.get("manager")), "rate": b.get("rate"), "labor_cost": b.get("labor_cost")},
        admin_only=True, entity="project_user"))


@router.put("/workspaces/{wid}/project_users/{puid}")
async def put_project_user(wid: int, puid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    return domain.ser_project_user(domain.simple_update(store, "project_users", wid, user, puid, b,
                                                        ("manager", "rate", "labor_cost"), entity="project_user"))


@router.delete("/workspaces/{wid}/project_users/{puid}")
def del_project_user(wid: int, puid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "project_users", wid, user, puid, entity="project_user")
    return None


# ----------------------------------------------------------------------------- clients / tags / tasks / groups
@router.get("/workspaces/{wid}/clients")
def ws_clients(wid: int, status: str = "active", store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    rows = store.list("clients", wid=wid)
    if status == "active":
        rows = [c for c in rows if not c.get("archived")]
    elif status == "archived":
        rows = [c for c in rows if c.get("archived")]
    return [domain.ser_client(c) for c in sorted(rows, key=lambda c: c["name"].lower())]


@router.post("/workspaces/{wid}/clients")
async def add_client(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if not (b.get("name") or "").strip():
        raise ApiError(400, "Client name must not be empty")
    return domain.ser_client(domain.simple_create(store, "clients", wid, user, {
        "wid": wid, "name": b["name"].strip(), "notes": b.get("notes"), "archived": False}, entity="client"))


@router.put("/workspaces/{wid}/clients/{cid}")
async def put_client(wid: int, cid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return domain.ser_client(domain.simple_update(store, "clients", wid, user, cid, await body_of(request),
                                                  ("name", "notes", "archived"), entity="client"))


@router.post("/workspaces/{wid}/clients/{cid}/archive")
def archive_client(wid: int, cid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_update(store, "clients", wid, user, cid, {"archived": True}, ("archived",), entity="client")
    archived = []
    for p in store.list("projects", workspace_id=wid, client_id=cid):
        domain.update_project(store, wid, user, p["id"], {"active": False})
        archived.append(p["id"])
    return archived


@router.delete("/workspaces/{wid}/clients/{cid}")
def del_client(wid: int, cid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "clients", wid, user, cid, entity="client")
    return None


@router.get("/workspaces/{wid}/tags")
def ws_tags(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    return [domain.ser_tag(t) for t in sorted(store.list("tags", workspace_id=wid), key=lambda t: t["name"].lower())]


@router.post("/workspaces/{wid}/tags")
async def add_tag(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return domain.ser_tag(domain.create_tag(store, wid, user, await body_of(request)))


@router.put("/workspaces/{wid}/tags/{tid}")
async def put_tag(wid: int, tid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return domain.ser_tag(domain.simple_update(store, "tags", wid, user, tid, await body_of(request), ("name",), entity="tag"))


@router.delete("/workspaces/{wid}/tags/{tid}")
def del_tag(wid: int, tid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "tags", wid, user, tid, entity="tag")
    for te in store.list("time_entries", workspace_id=wid):
        if tid in (te.get("tag_ids") or []):
            te["tag_ids"] = [t for t in te["tag_ids"] if t != tid]
            store.put("time_entries", te)
    return None


@router.get("/workspaces/{wid}/projects/{pid}/tasks")
def project_tasks(wid: int, pid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain._validate_project(store, wid, user, pid)
    return [domain.ser_task(t) for t in store.list("tasks", workspace_id=wid, project_id=pid)]


@router.get("/workspaces/{wid}/tasks")
def ws_tasks(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    vis = domain.visible_project_ids(store, wid, user)
    return {"data": [domain.ser_task(t) for t in store.list("tasks", workspace_id=wid) if vis is None or t["project_id"] in vis]}


@router.post("/workspaces/{wid}/projects/{pid}/tasks")
async def add_task(wid: int, pid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if not (b.get("name") or "").strip():
        raise ApiError(400, "Task name must not be empty")
    return domain.ser_task(domain.simple_create(store, "tasks", wid, user, {
        "name": b["name"].strip(), "project_id": pid, "workspace_id": wid, "user_id": b.get("user_id"),
        "estimated_seconds": b.get("estimated_seconds"), "active": b.get("active", True)}, entity="task"))


@router.put("/workspaces/{wid}/projects/{pid}/tasks/{tid}")
async def put_task(wid: int, pid: int, tid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain._validate_project(store, wid, user, pid)
    task = store.get("tasks", tid)
    if not task or task.get("workspace_id") != wid or task.get("project_id") != pid:
        raise ApiError(404, "Task not found")
    return domain.ser_task(domain.simple_update(store, "tasks", wid, user, tid, await body_of(request),
                                                ("name", "active", "estimated_seconds", "user_id"), admin_only=False, entity="task"))


@router.delete("/workspaces/{wid}/projects/{pid}/tasks/{tid}")
def del_task(wid: int, pid: int, tid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain._validate_project(store, wid, user, pid)
    task = store.get("tasks", tid)
    if not task or task.get("workspace_id") != wid or task.get("project_id") != pid:
        raise ApiError(404, "Task not found")
    domain.simple_delete(store, "tasks", wid, user, tid, entity="task")
    return None


@router.get("/workspaces/{wid}/groups")
def ws_groups(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    return [domain.ser_group(g) for g in store.list("groups", workspace_id=wid)]


@router.post("/workspaces/{wid}/groups")
async def add_group(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    g = domain.simple_create(store, "groups", wid, user, {
        "workspace_id": wid, "name": b["name"], "user_ids": [int(u) for u in b.get("users") or b.get("user_ids") or []]},
        admin_only=True, entity="group")
    _sync_group_membership(store, wid, g["id"], g["user_ids"])
    return domain.ser_group(g)


@router.put("/workspaces/{wid}/groups/{gid}")
async def put_group(wid: int, gid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if "users" in b:
        b["user_ids"] = [int(u) for u in b["users"]]
    g = domain.simple_update(store, "groups", wid, user, gid, b, ("name", "user_ids"), entity="group")
    _sync_group_membership(store, wid, gid, g.get("user_ids") or [])
    return domain.ser_group(g)


@router.delete("/workspaces/{wid}/groups/{gid}")
def del_group(wid: int, gid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "groups", wid, user, gid, entity="group")
    _sync_group_membership(store, wid, gid, [])
    return None


def _sync_group_membership(store: Store, wid: int, gid: int, user_ids: list[int]) -> None:
    """Keep workspace_users.group_ids (what Toggl returns per member) in step with the group."""
    want = set(user_ids)
    for m in store.list("workspace_users", wid=int(wid)):
        has = gid in (m.get("group_ids") or [])
        if (m["uid"] in want) != has:
            ids = [g for g in (m.get("group_ids") or []) if g != gid]
            if m["uid"] in want:
                ids.append(gid)
            m["group_ids"] = ids
            store.put("workspace_users", m)


# ----------------------------------------------------------------------------- organizations & invitations
@router.get("/organizations/{org_id}")
def organization(org_id: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    linked = any((store.get("workspaces", wid) or {}).get("organization_id") == org_id for wid in _member_wids(store, user))
    org = store.get("organizations", org_id) if linked else None
    if not org:
        raise ApiError(404, "Organization not found")
    return org


@router.post("/organizations/{org_id}/invitations")
async def invite(org_id: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Records invitations. No email is sent: the invitee signs in with Google and is admitted by email."""
    b = await body_of(request)
    organization(org_id, store, user)
    workspaces = b.get("workspaces") or []
    if not workspaces:
        raise ApiError(400, "At least one workspace is required")
    for w in workspaces:
        domain.require_admin(store, int(w["workspace_id"]), user)
        if domain.workspace(store, int(w["workspace_id"])).get("organization_id") != org_id:
            raise ApiError(400, "Workspace does not belong to organization")
    from .guest_auth import external_email
    emails = [email.strip().casefold() for email in b.get("emails") or []]
    guests = [email for email in emails if external_email(email)]
    if guests and (len(workspaces) != 1 or workspaces[0].get("admin")):
        raise ApiError(400, "Invite external guests as members of one workspace")
    invited_wids = {int(w["workspace_id"]) for w in workspaces}
    company_domain = "@" + auth.settings.allowed_domain.casefold()
    company_emails = [email for email in emails if email.endswith(company_domain)]
    accounts = store.list("users", fresh=True) if company_emails else []
    for email in company_emails:
        for existing in (u for u in accounts if email in auth.user_emails(u)):
            memberships = store.list("workspace_users", uid=existing["id"], fresh=True)
            local = [m for m in memberships if m["wid"] in invited_wids]
            if any(not existing.get("active", True) or not m.get("active", True) or m.get("inactive") for m in local):
                raise ApiError(409, f"{email} already has a disabled account. Use Reactivate on the Members page.")
            if (not existing.get("active", True)
                    or not any(m.get("active", True) and not m.get("inactive") for m in memberships)):
                raise ApiError(409, f"{email} cannot accept an invitation. Ask an organization administrator to restore access.")
    out = []
    for email in emails:
        guest = email in guests
        invitation_workspaces = ([{"workspace_id": int(workspaces[0]["workspace_id"]), "admin": False}]
                                 if guest else workspaces)
        inv = {"id": store.next_id(), "organization_id": org_id, "email": email, "external_guest": guest,
               "workspaces": invitation_workspaces, "code": secrets.token_urlsafe(12), "status": "pending",
               "inviter_id": user["id"], "at": iso(now())}
        store.put("invitations", inv)
        for w in workspaces:
            events.emit(store, int(w["workspace_id"]), user, "created", "invitation", None, inv)
        out.append({"email": inv["email"], "invitation_id": inv["id"], "invite_url": inv["code"]})
    return {"data": out, "messages": []}


# ----------------------------------------------------------------------------- webhooks (Toggl webhooks API v1 paths)
webhooks = APIRouter(prefix="/webhooks/api/v1")


def _validate_callback(url):
    from .outbound import validate_url
    try:
        validate_url(url)
    except ValueError as exc:
        raise ApiError(400, str(exc))


@webhooks.get("/subscriptions/{wid}")
def list_subs(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_admin(store, wid, user)
    return [{k: v for k, v in s.items() if k != "secret"} for s in store.list("webhooks", workspace_id=wid)]


@webhooks.post("/subscriptions/{wid}")
async def create_sub(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    domain.require_admin(store, wid, user)
    _validate_callback(b.get("url_callback"))
    sub = domain.simple_create(store, "webhooks", wid, user, {
        "workspace_id": wid, "user_id": user["id"], "url_callback": b["url_callback"],
        "event_filters": b.get("event_filters") or [{"entity": "*", "action": "*"}], "enabled": bool(b.get("enabled", True)),
        "description": b.get("description") or "", "secret": b.get("secret") or secrets.token_hex(16), "validated": True},
        admin_only=True, entity="webhook")
    return {k: v for k, v in sub.items() if k != "secret"} | {"secret": sub["secret"]}


@webhooks.put("/subscriptions/{wid}/{sid}")
async def update_sub(wid: int, sid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    domain.require_admin(store, wid, user)
    if "url_callback" in b:
        _validate_callback(b["url_callback"])
    sub = domain.simple_update(store, "webhooks", wid, user, sid, b,
                               ("url_callback", "event_filters", "enabled", "description", "secret"), entity="webhook")
    return {k: v for k, v in sub.items() if k != "secret"}


@webhooks.delete("/subscriptions/{wid}/{sid}")
def delete_sub(wid: int, sid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "webhooks", wid, user, sid, entity="webhook")
    return None


@webhooks.post("/ping/{wid}/{sid}")
def ping_sub(wid: int, sid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_admin(store, wid, user)
    sub = store.get("webhooks", sid)
    if not sub or sub.get("workspace_id") != wid:
        raise ApiError(404, "Subscription not found")
    status = events.deliver(store, sub, {"payload": "ping", "subscription_id": sid, "created_at": iso(now())})
    return {"status": status}


@webhooks.get("/event_filters")
def event_filters():
    return {e: ["created", "updated", "deleted"] for e in
            ("time_entry", "project", "client", "tag", "task", "workspace_user", "project_user", "group", "workspace")}
