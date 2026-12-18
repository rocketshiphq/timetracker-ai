"""Time Tracker extensions beyond the Toggl-compatible surface (prefix /tt/v1).

Covers features Toggl offers in its own UI rather than its public API:
session/token management, reminders (leave policy), tracking alerts, approvals,
audit log, CSV import, saved and shared reports, dashboards, profitability,
project dashboards, calendar events (ICS), Slack slash command, team activity,
split/duplicate and overlap detection.
"""
from __future__ import annotations

import csv
import hashlib
import hmac
import io
import logging
import secrets
import time
from collections import defaultdict
from datetime import date, datetime, timedelta

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response

from . import api_v9, auth, domain, events, profitability as profitability_data, reports
from .api_v9 import body_of, store_dep, user_dep
from .config import settings
from .domain import ApiError
from .store import Store
from .timeutil import UTC, day_bounds, from_ts, iso, local_date, now, parse_dt, ts, zone

_log = logging.getLogger(__name__)

router = APIRouter(prefix="/tt/v1")


# ----------------------------------------------------------------------------- session & tokens
@router.get("/session")
def session(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    wss = []
    for m in store.list("workspace_users", uid=user["id"]):
        ws = store.get("workspaces", m["wid"])
        if ws and m.get("active", True) and not m.get("inactive"):
            wss.append({"id": ws["id"], "name": ws["name"], "admin": domain.is_admin(store, ws["id"], user),
                        "organization_id": ws.get("organization_id"),
                        "report_locked_at": ws.get("report_locked_at"),
                        "only_admins_may_create_projects": ws.get("only_admins_may_create_projects", True) is True,
                        "only_admins_see_team_dashboard": ws.get("only_admins_see_team_dashboard", True),
                        "required_fields": ws.get("required_fields") or []})
    has_token = any(not t.get("revoked") for t in store.list("api_tokens", user_id=user["id"]))
    return {"user": domain.ser_me(user), "workspaces": wss, "has_api_token": has_token,
            "guest": user.get("time_tracker_guest") is True,
            "api_base_url": settings.public_base_url, "web_base_url": settings.web_base_url}


@router.get("/bootstrap")
def bootstrap(response: Response, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Return the authenticated web shell's initial data in one round trip."""
    response.headers["Cache-Control"] = "private, no-store"
    return {
        "session": session(store, user),
        "prefs": api_v9.my_preferences(store, user),
        "meta": {
            "projects": api_v9.my_projects(True, store, user),
            "clients": api_v9.my_clients(store, user),
            "tags": api_v9.my_tags(store, user),
            "tasks": api_v9.my_tasks(store, user),
            "favorites": api_v9.favorites(store, user),
        },
    }


@router.post("/api_token")
async def rotate_token(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Issue a new personal API token (shown once). label=mac|extension|scripts|default."""
    body = await body_of(request)
    label = (body.get("label") or "default")[:40]
    if body.get("revoke_existing", True):
        auth.revoke_tokens(store, user["id"], label)
    token = auth.issue_token(store, user["id"], label)
    events.emit(store, user.get("default_workspace_id") or 0, user, "created", "api_token", None, {"id": label, "label": label})
    return {"api_token": token, "label": label,
            "mac_connect_url": f"timetracker://connect?token={token}&base={settings.public_base_url}"}


@router.get("/api_tokens")
def list_tokens(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return [{"label": t.get("label"), "created_at": t.get("created_at"), "revoked": t.get("revoked", False)}
            for collection in ("api_tokens", auth.PERSONAL_TOKENS)
            for t in store.list(collection, user_id=user["id"])]


# ----------------------------------------------------------------------------- reminders (leave policy)
def _reminder_roster(store: Store) -> dict[str, str]:
    roster = {}
    if not settings.leave_deadline_reminders:
        return roster
    for member in store.reminder_team_members():
        email = (member.get("email") or "").strip().lower()
        tzname = (member.get("timezone") or "").strip()
        if member.get("is_active") and member.get("employment_type") == "full_time" and email:
            roster[email] = tzname
            alias = (member.get("toggl_email") or "").strip().lower()
            if alias:
                roster[alias] = tzname
    return roster


def _prev_working_day(d: date) -> date:
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def _next_working_day(d: date) -> date:
    d += timedelta(days=1)
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d


def _reminder_day_seconds(store: Store, user_id: int, day: date, tzname: str, at_ts: int, wid: int | None) -> int:
    lo, hi = day_bounds(day.isoformat(), day.isoformat(), tzname)
    total = 0
    for entry in domain.user_entries(store, user_id, lo, hi, include_overlaps=True):
        if wid is not None and entry["workspace_id"] != wid:
            continue
        start = entry["start_ts"]
        stop = at_ts if entry.get("running") else entry.get("stop_ts")
        if stop is None:
            stop = start + (entry.get("duration") or 0)
        total += max(0, min(stop, hi) - max(start, lo))
    return total


def daily_reminder(store: Store, user: dict, today: date | None = None, at: datetime | None = None,
                   wid: int | None = None, *, roster: dict[str, str] | None = None) -> dict:
    """Leave policy: each working day must be logged by 12:00 CET (Europe) / 14:00 IST (India)
    on the next working day. Under 3.5h counts as a half day, 0h as a full day."""
    tzname = user.get("timezone") or "UTC"
    at = at or now()
    today = today or at.astimezone(zone(tzname)).date()
    prefs = (store.get("preferences", user["id"]) or {}).get("values", {})
    leave = set(prefs.get("leave_dates") or [])
    if roster is None:
        roster = _reminder_roster(store)
    email = (user.get("email") or "").strip().lower()
    policy_applies = email in roster
    deadline_timezone = roster.get(email) or tzname
    india = deadline_timezone.lower().startswith("asia/")
    deadline_zone, deadline_hour = ("Asia/Kolkata", 14) if india else ("Europe/Berlin", 12)
    target = _prev_working_day(today)
    secs = _reminder_day_seconds(store, user["id"], target, tzname, ts(at), wid)
    due = _next_working_day(target)
    deadline = datetime.combine(due, datetime.min.time(), zone(deadline_zone)).replace(hour=deadline_hour)
    hours = round(secs / 3600, 2)
    if not policy_applies:
        state = "ok"
    elif target.isoformat() in leave:
        state = "on_leave"
    elif secs >= 3.5 * 3600:
        state = "ok"
    elif at < deadline:
        state = "due"
    else:
        state = "overdue"
    today_secs = _reminder_day_seconds(store, user["id"], today, tzname, ts(at), wid)
    return {"policy_applies": policy_applies, "date": target.isoformat(), "hours": hours, "logged_seconds": secs, "state": state, "deadline": iso(deadline),
            "deadline_label": "2 PM IST" if india else "12 PM CET", "half_day_threshold_hours": 3.5,
            "consequence": None if state in ("ok", "on_leave") else ("half day of leave" if secs > 0 else "full day of leave"),
            "today_hours": round(today_secs / 3600, 2), "alerts": _alert_status(store, user, at, wid),
            "current_event": _current_event(store, user, at) if wid is None else None}


def _current_event(store: Store, user: dict, at: datetime) -> dict | None:
    """Smart reminder: the calendar event happening now (from the user's ICS feeds), if not being tracked."""
    prefs = (store.get("preferences", user["id"]) or {}).get("values", {})
    if not prefs.get("calendar_ics_urls") or domain.running_entry(store, user["id"]):
        return None
    try:
        events_now = _calendar_events_for(store, user, at - timedelta(minutes=1), at + timedelta(minutes=1))
    except Exception:  # an unreachable feed must not break reminders
        return None
    return events_now[0] if events_now else None


def _alert_status(store: Store, user: dict, at: datetime, wid: int | None = None) -> list[dict]:
    out = []
    tzname = user.get("timezone") or "UTC"
    for m in store.list("workspace_users", uid=user["id"]):
        if not m.get("active", True) or m.get("inactive") or (wid is not None and m["wid"] != wid):
            continue
        for a in store.list("alerts", workspace_id=m["wid"]):
            if a.get("user_ids") and user["id"] not in a["user_ids"]:
                continue
            if a.get("group_ids") and not set(a["group_ids"]) & set(m.get("group_ids") or []):
                continue
            d = at.astimezone(zone(tzname)).date()
            start = d - timedelta(days=d.weekday()) if a.get("frequency") == 7 else d
            lo, hi = day_bounds(start.isoformat(), d.isoformat(), tzname)
            secs = sum(domain.entry_seconds(e) for e in domain.user_entries(store, user["id"], lo, hi) if e["workspace_id"] == m["wid"])
            out.append({"alert_id": a["id"], "threshold_hours": a["threshold_hours"], "frequency": a.get("frequency", 1),
                        "tracked_hours": round(secs / 3600, 2), "met": secs >= a["threshold_hours"] * 3600})
    return out


@router.get("/reminders/status")
def reminder_status(date_: str | None = None, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return daily_reminder(store, user, date.fromisoformat(date_) if date_ else None)


@router.get("/workspaces/{wid}/reminders/team")
def team_reminders(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_admin(store, wid, user)
    roster = _reminder_roster(store) if wid == settings.default_workspace_id else {}
    out = []
    for m in store.list("workspace_users", wid=wid):
        u = store.get("users", m["uid"])
        if u and m.get("active", True) and not m.get("inactive"):
            out.append({"user_id": u["id"], "name": u.get("fullname"), **daily_reminder(store, u, wid=wid, roster=roster)})
    return out


@router.get("/workspaces/{wid}/alerts")
def list_alerts(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    return store.list("alerts", workspace_id=wid)


@router.post("/workspaces/{wid}/alerts")
async def create_alert(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    freq = int(b.get("frequency") or 1)
    hours = float(b.get("threshold_hours") or 0)
    if freq not in (1, 7) or hours <= 0 or hours > (24 if freq == 1 else 168):
        raise ApiError(400, "threshold_hours must be >0 and at most 24 (day) or 168 (week)")
    return domain.simple_create(store, "alerts", wid, user, {
        "workspace_id": wid, "threshold_hours": hours, "frequency": freq, "user_ids": b.get("user_ids") or [],
        "group_ids": b.get("group_ids") or [], "channels": ["in_app"]}, admin_only=True, entity="alert")


@router.delete("/workspaces/{wid}/alerts/{aid}")
def delete_alert(wid: int, aid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.simple_delete(store, "alerts", wid, user, aid, entity="alert")
    return None


# ----------------------------------------------------------------------------- approvals / timesheets
def _week_bounds(store: Store, user: dict, start_date: str) -> tuple[date, date, int, int]:
    s = date.fromisoformat(start_date[:10])
    e = s + timedelta(days=6)
    lo, hi = day_bounds(s.isoformat(), e.isoformat(), user.get("timezone"))
    return s, e, lo, hi


@router.get("/workspaces/{wid}/timesheets")
def list_timesheets(wid: int, user_id: int | None = None, status: str | None = None,
                    store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    rows = store.list("timesheets", workspace_id=wid)
    if not domain.is_admin(store, wid, user):
        rows = [r for r in rows if r["user_id"] == user["id"]]
    if user_id:
        rows = [r for r in rows if r["user_id"] == user_id]
    if status:
        rows = [r for r in rows if r["status"] == status]
    return sorted(rows, key=lambda r: (r["start_date"], r["user_id"]), reverse=True)


@router.post("/workspaces/{wid}/timesheets")
async def submit_timesheet(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    domain.require_member(store, wid, user)
    uid = domain._target_user(store, wid, user, b)
    domain.require_workspace_user(store, wid, uid)
    owner = store.get("users", uid)
    if owner["id"] != user["id"]:
        domain.require_admin(store, wid, user)
    s, e, lo, hi = _week_bounds(store, owner, b["start_date"])
    for r in store.list("timesheets", workspace_id=wid, user_id=owner["id"], start_date=s.isoformat()):
        if r["status"] in ("submitted", "approved"):
            raise ApiError(400, f"Timesheet is already {r['status']}")
    secs = sum(domain.entry_seconds(x) for x in domain.user_entries(store, owner["id"], lo, hi) if x["workspace_id"] == wid)
    return domain.simple_create(store, "timesheets", wid, user, {
        "workspace_id": wid, "user_id": owner["id"], "start_date": s.isoformat(), "end_date": e.isoformat(),
        "start_ts": lo, "end_ts": hi, "status": "submitted", "tracked_seconds": secs, "approver_id": None,
        "comment": b.get("comment") or "", "submitted_at": iso(now())}, entity="timesheet")


async def _review(wid, tsid, request, store, user, status):
    domain.require_admin(store, wid, user)
    b = await body_of(request)
    sheet = store.get("timesheets", tsid)
    if not sheet or sheet["workspace_id"] != wid:
        raise ApiError(404, "Timesheet not found")
    return domain.simple_update(store, "timesheets", wid, user, tsid,
                                {"status": status, "approver_id": user["id"], "review_comment": b.get("comment") or "",
                                 "reviewed_at": iso(now())}, ("status", "approver_id", "review_comment", "reviewed_at"),
                                entity="timesheet")


@router.post("/workspaces/{wid}/timesheets/{tsid}/approve")
async def approve(wid: int, tsid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return await _review(wid, tsid, request, store, user, "approved")


@router.post("/workspaces/{wid}/timesheets/{tsid}/reject")
async def reject(wid: int, tsid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return await _review(wid, tsid, request, store, user, "rejected")


# ----------------------------------------------------------------------------- audit log
@router.get("/workspaces/{wid}/audit_log")
def audit_log(wid: int, entity: str | None = None, entity_id: int | None = None, user_id: int | None = None,
              limit: int = 200, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_admin(store, wid, user)
    since = time.time() - 365 * 86400
    rows = store.range("audit_log", "at_ts", since, float("inf"), workspace_id=wid)
    if entity:
        rows = [r for r in rows if r["entity"] == entity]
    if entity_id:
        rows = [r for r in rows if r["entity_id"] == entity_id]
    if user_id:
        rows = [r for r in rows if r["user_id"] == user_id]
    return sorted(rows, key=lambda r: -r["at_ts"])[:max(1, min(limit, 2000))]


# ----------------------------------------------------------------------------- CSV import
@router.post("/workspaces/{wid}/import/csv")
async def import_csv(wid: int, request: Request, dry_run: bool = False, store: Store = Depends(store_dep),
                     user: dict = Depends(user_dep)):
    """Import a Toggl-style detailed CSV (User, Email, Client, Project, Task, Description, Billable,
    Start date, Start time, End date, End time, Duration, Tags). Admins may import for others."""
    domain.require_member(store, wid, user)
    raw = (await request.body()).decode("utf-8-sig")
    admin = domain.is_admin(store, wid, user)
    projects = {p["name"].lower(): p for p in store.list("projects", workspace_id=wid)}
    created, errors = [], []
    for n, row in enumerate(csv.DictReader(io.StringIO(raw)), start=2):
        try:
            email = (row.get("Email") or user["email"]).strip().lower()
            owner = auth.user_by_email(store, email) if email != user["email"].lower() else user
            if not owner:
                raise ApiError(400, f"unknown user {email}")
            if owner["id"] != user["id"] and not admin:
                raise ApiError(403, "only admins can import other people's time")
            tz = zone(owner.get("timezone"))
            start = datetime.fromisoformat(f"{row['Start date']}T{row['Start time']}").replace(tzinfo=tz)
            if row.get("End date") and row.get("End time"):
                stop = datetime.fromisoformat(f"{row['End date']}T{row['End time']}").replace(tzinfo=tz)
            else:
                h, m, s = (int(x) for x in row["Duration"].split(":"))
                stop = start + timedelta(hours=h, minutes=m, seconds=s)
            pname = (row.get("Project") or "").strip()
            if not pname:
                raise ApiError(400, domain.PROJECT_REQUIRED_MESSAGE)
            p = projects.get(pname.lower())
            if not p and not dry_run:
                p = domain.create_project(store, wid, user, {"name": pname})
                projects[pname.lower()] = p
            pid = p["id"] if p else None
            body = {"start": start.isoformat(), "stop": stop.isoformat(), "description": row.get("Description") or "",
                    "project_id": pid, "billable": (row.get("Billable") or "").lower() in ("yes", "true", "1"),
                    "tags": [t.strip() for t in (row.get("Tags") or "").split(",") if t.strip()],
                    "user_id": owner["id"], "created_with": "csv-import"}
            if not dry_run:
                created.append(domain.create_time_entry(store, wid, user, body, source="csv-import")["id"])
            else:
                created.append(None)
        except ApiError as exc:
            errors.append({"line": n, "error": exc.message})
        except KeyError as exc:
            errors.append({"line": n, "error": f"missing column {exc.args[0]}"})
        except ValueError:
            errors.append({"line": n, "error": "invalid date, time or duration (expected YYYY-MM-DD, HH:MM:SS, H:MM:SS)"})
    return {"imported": len(created), "ids": [c for c in created if c], "errors": errors, "dry_run": dry_run}


# ----------------------------------------------------------------------------- saved & shared reports
REPORT_KINDS = {"search", "summary", "weekly"}


def _run_report(store, wid, owner, kind, params, fmt):
    if kind == "search":
        rows, headers = reports.search(store, wid, owner, {**params, "page_size": 1000})
        data = rows
    elif kind == "summary":
        data, headers = reports.summary(store, wid, owner, params), {}
    else:
        data, headers = reports.weekly(store, wid, owner, params), {}
    if fmt == "json":
        return JSONResponse(data, headers=headers)
    head, rows = reports.table(store, wid, owner, kind, params)
    return export_response(head, rows, fmt, f"{kind}-report", f"{params.get('start_date')} - {params.get('end_date')}")


def export_response(head, rows, fmt, name, subtitle=""):
    if fmt == "csv":
        return Response(reports.to_csv(head, rows), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{name}.csv"'})
    if fmt == "xlsx":
        return Response(reports.to_xlsx(head, rows, name),
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"'})
    if fmt == "pdf":
        return Response(reports.to_pdf(head, rows, name.replace("-", " ").title(), subtitle), media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{name}.pdf"'})
    raise ApiError(400, "format must be json, csv, xlsx or pdf")


def _resolve_dates(store: Store, user: dict, kind: str, params: dict) -> dict:
    """Saved reports may store a relative period instead of fixed dates."""
    period = params.get("period")
    if not period:
        return params
    today = now().astimezone(zone(user.get("timezone") or "UTC")).date()
    prefs = (store.get("preferences", user["id"]) or {}).get("values") or {}
    first_day = prefs.get("first_day_of_week", 1)
    if type(first_day) is not int or not 0 <= first_day <= 6:
        first_day = 1

    def week_start(day):
        return day - timedelta(days=(day.isoweekday() - first_day) % 7)

    if period in ("this_week", "last_week"):
        s = week_start(today) - timedelta(days=7 if period == "last_week" else 0)
        e = s + timedelta(days=6)
    elif period == "this_month":
        s = today.replace(day=1); e = (s + timedelta(days=32)).replace(day=1) - timedelta(days=1)
    elif period == "last_month":
        e = today.replace(day=1) - timedelta(days=1); s = e.replace(day=1)
    elif period == "this_year":
        s, e = today.replace(month=1, day=1), today.replace(month=12, day=31)
    else:
        raise ApiError(400, "unknown period")
    if kind == "weekly":
        s = week_start(s)
        e = s + timedelta(days=6)
    return {**params, "start_date": s.isoformat(), "end_date": e.isoformat()}


@router.get("/workspaces/{wid}/saved_reports")
def list_saved(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    pins = {p["saved_report_id"] for p in store.list("saved_report_pins", workspace_id=wid, user_id=user["id"])}
    return [{**r, "share_token": r.get("share_token") if r["user_id"] == user["id"] else None,
             "pinned": r["id"] in pins} for r in store.list("saved_reports", workspace_id=wid)
            if r["user_id"] == user["id"] or r.get("team_visible")]


@router.post("/workspaces/{wid}/saved_reports")
async def save_report(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if b.get("kind") not in REPORT_KINDS:
        raise ApiError(400, "kind must be search, summary or weekly")
    params = b.get("params") or {}
    if isinstance(params, dict) and "advanced_filters" in params:
        reports.validate_advanced_filters(params["advanced_filters"])
    return domain.simple_create(store, "saved_reports", wid, user, {
        "workspace_id": wid, "user_id": user["id"], "name": b.get("name") or "Saved report", "kind": b["kind"],
        "params": params, "team_visible": bool(b.get("team_visible")), "share_token": None},
        entity="saved_report")


@router.delete("/workspaces/{wid}/saved_reports/{rid}")
def delete_saved(wid: int, rid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    r = store.get("saved_reports", rid)
    if not r or r["user_id"] != user["id"]:
        raise ApiError(404, "Report not found")
    domain.simple_delete(store, "saved_reports", wid, user, rid, admin_only=False, entity="saved_report")
    for pin in store.list("saved_report_pins", workspace_id=wid, saved_report_id=rid):
        store.delete("saved_report_pins", pin["id"])
    return None


def _visible_saved_report(store: Store, wid: int, rid: int, user: dict) -> dict:
    domain.require_member(store, wid, user)
    report = store.get("saved_reports", rid)
    if not report or report["workspace_id"] != wid or (report["user_id"] != user["id"] and not report.get("team_visible")):
        raise ApiError(404, "Report not found")
    return report


@router.put("/workspaces/{wid}/saved_reports/{rid}/pin")
def pin_saved(wid: int, rid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    _visible_saved_report(store, wid, rid, user)
    pins = store.list("saved_report_pins", workspace_id=wid, user_id=user["id"])
    if not any(p["saved_report_id"] == rid for p in pins):
        store.put("saved_report_pins", {"id": store.next_id(), "workspace_id": wid,
                                        "user_id": user["id"], "saved_report_id": rid})
    return {"pinned": True}


@router.delete("/workspaces/{wid}/saved_reports/{rid}/pin")
def unpin_saved(wid: int, rid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    _visible_saved_report(store, wid, rid, user)
    for pin in store.list("saved_report_pins", workspace_id=wid, user_id=user["id"], saved_report_id=rid):
        store.delete("saved_report_pins", pin["id"])
    return {"pinned": False}


@router.get("/workspaces/{wid}/saved_reports/{rid}/run")
def run_saved(wid: int, rid: int, format: str = "json", store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    r = store.get("saved_reports", rid)
    if not r or r["workspace_id"] != wid or (r["user_id"] != user["id"] and not r.get("team_visible")):
        raise ApiError(404, "Report not found")
    return _run_report(store, wid, user, r["kind"], _resolve_dates(store, user, r["kind"], r["params"]), format)


@router.post("/workspaces/{wid}/saved_reports/{rid}/share")
async def share_saved(wid: int, rid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    r = store.get("saved_reports", rid)
    if not r or r["user_id"] != user["id"]:
        raise ApiError(404, "Report not found")
    token = secrets.token_urlsafe(18) if b.get("enabled", True) else None
    r = domain.simple_update(store, "saved_reports", wid, user, rid, {"share_token": token}, ("share_token",),
                             admin_only=False, entity="saved_report")
    return {"share_token": token, "url": f"{settings.shared_report_base_url}/tt/v1/shared/{token}" if token else None}


shared = APIRouter(prefix="/tt/v1/shared")


@shared.get("/{token}")
def shared_report(token: str, format: str = "json", store: Store = Depends(store_dep)):
    """Public, read-only view of a shared report, run with the owner's permissions."""
    for r in store.list("saved_reports"):
        if r.get("share_token") and hmac.compare_digest(r["share_token"], token):
            owner = store.get("users", r["user_id"])
            return _run_report(store, r["workspace_id"], owner, r["kind"], _resolve_dates(store, owner, r["kind"], r["params"]), format)
    raise ApiError(404, "Shared report not found")


@router.post("/workspaces/{wid}/reports/{kind}/export")
async def export_report(wid: int, kind: str, request: Request, format: str = "csv",
                        store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if kind not in REPORT_KINDS:
        raise ApiError(404, "Unknown report")
    return _run_report(store, wid, user, kind, _resolve_dates(store, user, kind, await body_of(request)), format)


# ----------------------------------------------------------------------------- dashboards & profitability
def _period_entries(store, wid, user, start_date, end_date, extra=None):
    ctx = reports.Ctx(store, wid, user)
    return ctx, reports.select(ctx, {"start_date": start_date, "end_date": end_date, **(extra or {})})


def _visible_running_timers(store, wid, user, members):
    timers = [te for te in store.list("time_entries", running=True, workspace_id=wid)
              if te["user_id"] in members and not te.get("deleted_ts")]
    return sorted(domain.visible_entries(store, wid, user, timers),
                  key=lambda te: (te["start_ts"], te["id"]), reverse=True)


@router.get("/workspaces/{wid}/dashboard")
def dashboard(wid: int, start_date: str, end_date: str, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    ctx, rows = _period_entries(store, wid, user, start_date, end_date)
    by_day, by_project, by_user = defaultdict(int), defaultdict(int), defaultdict(int)
    billable = 0
    billable_by_day = defaultdict(int)
    for r in rows:
        by_day[local_date(r["start_ts"], ctx.tz).isoformat()] += r["duration"]
        by_project[r.get("project_id")] += r["duration"]
        by_user[r["user_id"]] += r["duration"]
        billable += r["duration"] if r.get("billable") else 0
        if r.get("billable"):
            billable_by_day[local_date(r["start_ts"], ctx.tz).isoformat()] += r["duration"]
    members = {m["uid"]: m for m in store.list("workspace_users", wid=int(wid))
               if m.get("active", True) and not m.get("inactive")}
    running = []
    if ctx.admin or not ctx.ws.get("only_admins_see_team_dashboard", True):
        for te in _visible_running_timers(store, wid, user, members):
            running.append({"id": te["id"], "user_id": te["user_id"], "name": ctx.username(te["user_id"]),
                            "description": te.get("description"), "project_id": te.get("project_id"),
                            "start": iso(from_ts(te["start_ts"]))})
    return {
        "total_seconds": sum(by_day.values()), "billable_seconds": billable, "entries": len(rows),
        "by_day": [{"date": d, "seconds": s, "billable_seconds": billable_by_day[d]} for d, s in sorted(by_day.items())],
        "by_project": sorted([{"project_id": p, "name": (ctx.projects.get(p) or {}).get("name") or (f"Project {p}" if p else "Without project"),
                               "color": ctx.color(p), "seconds": s} for p, s in by_project.items()], key=lambda x: -x["seconds"]),
        "by_user": sorted([{"user_id": u, "name": ctx.username(u), "seconds": s} for u, s in by_user.items()],
                          key=lambda x: -x["seconds"]),
        "running": running,
        "participation": ({"tracked": sum(1 for uid in members if by_user.get(uid, 0) > 0),
                           "members": len(members)} if ctx.admin else None),
    }


@router.get("/workspaces/{wid}/profitability")
def profitability(wid: int, start_date: str, end_date: str, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return profitability_data.run(store, wid, user, {"start_date": start_date, "end_date": end_date})["rows"]


@router.post("/workspaces/{wid}/profitability/report")
async def profitability_report(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    body = await body_of(request)
    return profitability_data.run(store, wid, user, body)


@router.post("/workspaces/{wid}/profitability/report.{format}")
async def profitability_export(wid: int, format: str, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if format not in ("csv", "xlsx", "pdf"):
        raise ApiError(400, "format must be csv, xlsx or pdf")
    body = await body_of(request)
    report = profitability_data.run(store, wid, user, body)
    head, rows = profitability_data.table(report)
    return export_response(head, rows, format, "profitability-report", f"{body.get('start_date')} - {body.get('end_date')}")


@router.get("/workspaces/{wid}/projects/{pid}/dashboard")
def project_dashboard(wid: int, pid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    p = domain._validate_project(store, wid, user, pid)
    rows = [r for r in domain.project_entries(store, wid, user, pid) if not r.get("deleted_ts") and not r.get("running")]
    total = sum(r["duration"] for r in rows)
    by_user, by_task, by_week = defaultdict(int), defaultdict(int), defaultdict(int)
    for r in rows:
        by_user[r["user_id"]] += r["duration"]
        by_task[r.get("task_id")] += r["duration"]
        d = from_ts(r["start_ts"]).date()
        by_week[(d - timedelta(days=d.weekday())).isoformat()] += r["duration"]
    est = p.get("estimated_hours")
    users = {u["id"]: u for u in store.list("users")}
    tasks = {t["id"]: t for t in store.list("tasks", workspace_id=wid, project_id=pid)}
    return {"project": domain.ser_project(p, total), "tracked_hours": round(total / 3600, 2), "estimated_hours": est,
            "estimate_used_pct": round(100 * total / 3600 / est, 1) if est else None,
            "over_estimate": bool(est and total / 3600 > est),
            "by_user": [{"user_id": u, "name": (users.get(u) or {}).get("fullname"), "hours": round(s / 3600, 2)}
                        for u, s in sorted(by_user.items(), key=lambda x: -x[1])],
            "by_task": [{"task_id": t, "name": (tasks.get(t) or {}).get("name", "Without task"), "hours": round(s / 3600, 2),
                         "estimated_hours": round((tasks.get(t) or {}).get("estimated_seconds", 0) / 3600, 2) if t else None}
                        for t, s in by_task.items()],
            "by_week": [{"week": w, "hours": round(s / 3600, 2)} for w, s in sorted(by_week.items())]}


@router.get("/workspaces/{wid}/team_activity")
def team_activity(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    ws = domain.workspace(store, wid)
    if not domain.is_admin(store, wid, user) and ws.get("only_admins_see_team_dashboard", True):
        raise ApiError(403, "Only admins can see team activity in this workspace")
    members = dict.fromkeys(m["uid"] for m in store.list("workspace_users", wid=wid)
                            if m.get("active", True) and not m.get("inactive"))
    timers_by_user = defaultdict(list)
    for te in _visible_running_timers(store, wid, user, members):
        timers_by_user[te["user_id"]].append(domain.ser_time_entry(te))
    out = []
    for uid in members:
        u = store.get("users", uid) or {}
        timers = timers_by_user.get(uid, [])
        d = now().astimezone(zone(u.get("timezone"))).date()  # the member's own "today"
        lo, hi = day_bounds(d.isoformat(), d.isoformat(), u.get("timezone"))
        today = sum(domain.entry_seconds(e) for e in domain.visible_entries(store, wid, user, domain.user_entries(store, uid, lo, hi)))
        out.append({"user_id": uid, "name": u.get("fullname"), "today_seconds": today,
                    "running": next(iter(timers), None), "running_timers": timers})
    return out


# ----------------------------------------------------------------------------- entry helpers
@router.post("/workspaces/{wid}/time_entries/{te_id}/split")
async def split_entry(wid: int, te_id: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    te = domain.get_entry(store, wid, user, te_id)
    if not isinstance(b.get("at"), str):
        raise ApiError(400, "Choose a split time")
    try:
        at = ts(parse_dt(b["at"]))
    except (ValueError, OverflowError):
        raise ApiError(400, "Choose a valid split time") from None
    timestamp = now()
    end = ts(timestamp) if te.get("running") else te["stop_ts"]
    if not te["start_ts"] < at < end:
        raise ApiError(400, "Split point must be inside the time entry")

    ws = domain.workspace(store, wid)
    domain.require_workspace_user(store, wid, te["user_id"])
    domain.validate_references(store, wid, user, te)
    domain.assert_unlocked(store, ws, te["user_id"], te["start_ts"])
    domain.assert_unlocked(store, ws, te["user_id"], at)
    version = timestamp.timestamp()
    first = {**te, "stop_ts": at, "duration": at - te["start_ts"], "running": False, "at_ts": version}
    # Only the original retains its import identity and any invitations.
    second = {key: te.get(key) for key in ("workspace_id", "user_id", "description", "project_id",
                                            "task_id", "billable", "tag_ids", "duronly")}
    # A completed historical split redistributes already-recorded time. A new
    # running segment must have a project before either row can be changed.
    if te["running"] and not second.get("project_id"):
        second["project_id"] = domain._canonical_references(b).get("project_id")
        if not second["project_id"]:
            raise ApiError(400, domain.PROJECT_REQUIRED_MESSAGE)
        domain.validate_references(store, wid, user, second)
        if "project" in (ws.get("required_fields") or []):
            first["project_id"] = second["project_id"]
    domain.assert_required_fields(ws, first)
    second.update(id=store.next_id(), start_ts=at, stop_ts=te["stop_ts"], running=te["running"],
                  duration=-at if te["running"] else end - at, at_ts=version, created_ts=version,
                  source="timetracker", created_with="split", toggl_id=None, deleted_ts=None)
    if not store.compare_and_put([("time_entries", te_id, te, first),
                                  ("time_entries", second["id"], None, second)]):
        raise ApiError(409, "This entry changed. Refresh it before splitting.")
    events.emit(store, wid, user, "updated", "time_entry", te, first)
    events.emit(store, wid, user, "created", "time_entry", None, second)
    return [domain.ser_time_entry(first), domain.ser_time_entry(second)]


@router.post("/workspaces/{wid}/time_entries/{te_id}/duplicate")
async def duplicate_entry(wid: int, te_id: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    te = domain.get_entry(store, wid, user, te_id)
    start = parse_dt(b["start"]) if b.get("start") else from_ts(te["start_ts"])
    dur = te["duration"] if not te.get("running") else ts(now()) - te["start_ts"]
    project_id = te.get("project_id") or domain._canonical_references(b).get("project_id")
    new = domain.create_time_entry(store, wid, user, {
        "start": iso(start), "duration": dur, "description": te.get("description"), "project_id": project_id,
        "task_id": te.get("task_id"), "billable": b.get("billable", te.get("billable")), "tag_ids": te.get("tag_ids"),
        "user_id": te["user_id"], "created_with": "duplicate"})
    return domain.ser_time_entry(new)


@router.get("/me/overlaps")
def overlaps(start_date: str, end_date: str, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    lo, hi = day_bounds(start_date, end_date, user.get("timezone"))
    rows = sorted(domain.user_entries(store, user["id"], lo, hi), key=lambda r: r["start_ts"])
    out, latest = [], None
    for r in rows:
        end = r["stop_ts"] if not r.get("running") else ts(now())
        if latest and r["start_ts"] < latest[1]:
            out.append({"a": latest[0]["id"], "b": r["id"], "overlap_seconds": min(latest[1], end) - r["start_ts"]})
        if not latest or end > latest[1]:
            latest = (r, end)
    return out


# ----------------------------------------------------------------------------- calendar (ICS)
_ICS_CACHE: dict = {}


@router.get("/calendar/events")
def calendar_events(start: str, end: str, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Events from the user's calendar feeds (e.g. Google Calendar's secret iCal address),
    stored in preferences as calendar_ics_urls. Events are private to the user."""
    from . import calendar_google
    feed_errors: list[str] = []
    ics = [{**e, "source": "ics", "calendar": "ics"}
           for e in _calendar_events_for(store, user, parse_dt(start), parse_dt(end), errors=feed_errors)]
    try:
        google = calendar_google.events(store, user, start, end)
    except ApiError:
        google = []
    if feed_errors and not ics and not google:
        # Every feed failed and there is nothing else to show: say why instead of a bare 500.
        raise ApiError(422, feed_errors[0])
    return sorted(ics + google, key=lambda x: x["start"])


@router.post("/calendar/events/to_entry")
async def event_to_entry(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if not b.get("start") or not b.get("end"):
        raise ApiError(400, "start and end are required")
    wid = int(b.get("workspace_id") or user.get("default_workspace_id"))
    te = domain.create_time_entry(store, wid, user, {
        "start": b["start"], "stop": b["end"], "description": b.get("description") or b.get("title") or "",
        "project_id": b.get("project_id"), "created_with": "calendar"})
    return domain.ser_time_entry(te)


@router.get("/calendar/google/status")
def google_status(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import calendar_google
    return calendar_google.status(store, user)


@router.post("/calendar/google/connect")
def google_connect(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import calendar_google
    return {"auth_url": calendar_google.auth_url(user)}


@router.get("/calendar/google/callback")
def google_callback(code: str = "", state: str = "", error: str = "", store: Store = Depends(store_dep),
                    user: dict = Depends(user_dep)):
    from fastapi.responses import RedirectResponse
    from . import calendar_google
    if error or not code:
        return RedirectResponse(f"{settings.web_path_prefix}/app/settings?calendar=error", status_code=302)
    calendar_google.exchange(store, user, code, state)
    return RedirectResponse(f"{settings.web_path_prefix}/app/settings?calendar=connected", status_code=302)


@router.put("/calendar/google/calendars")
async def google_select(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import calendar_google
    return calendar_google.select(store, user, (await body_of(request)).get("selected_ids") or [])


@router.delete("/calendar/google")
def google_disconnect(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import calendar_google
    calendar_google.disconnect(store, user)
    return None


# ----------------------------------------------------------------------------- AI insights
def _period(start_date: str | None, end_date: str | None) -> tuple[str, str]:
    if start_date and end_date:
        return start_date[:10], end_date[:10]
    today = date.today()
    monday = today - timedelta(days=today.weekday() + 7)
    return monday.isoformat(), (monday + timedelta(days=6)).isoformat()


@router.post("/workspaces/{wid}/insights/ask")
async def insights_ask(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import insights
    return insights.ask(store, wid, user, (await body_of(request)).get("question") or "")


@router.get("/workspaces/{wid}/insights/summary")
def insights_summary(wid: int, start_date: str | None = None, end_date: str | None = None, narrative: bool = True,
                     store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import insights
    s, e = _period(start_date, end_date)
    return insights.summary(store, wid, user, s, e, narrative=narrative)


@router.get("/workspaces/{wid}/insights/anomalies")
def insights_anomalies(wid: int, start_date: str | None = None, end_date: str | None = None,
                       store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import insights
    s, e = _period(start_date, end_date)
    return insights.anomalies(store, wid, user, s, e)


@router.post("/me/suggest")
async def suggest(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    from . import insights
    b = await body_of(request)
    return {"suggestions": insights.suggest(store, user, b.get("text") or "", b.get("window_title") or "", b.get("app") or "")}


@router.get("/workspaces/{wid}/insights/digests")
def insights_digests(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    rows = [d for d in store.list("insight_digests", workspace_id=wid) if d["user_id"] == user["id"]]
    return sorted(rows, key=lambda d: d["week_start"], reverse=True)[:26]


@router.post("/jobs/weekly_digests")
def weekly_digests(week_start: str | None = None, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Admin/job: last week's digest for every active member (own scope) and admin (workspace scope).
    Each is stored; email goes out only when the mailer's gates allow it."""
    from . import insights, mailer
    wid = int(user.get("default_workspace_id"))
    domain.require_admin(store, wid, user)
    monday = date.fromisoformat(week_start) if week_start else date.today() - timedelta(days=date.today().weekday() + 7)
    built = []
    for m in store.list("workspace_users", wid=wid):
        member = store.get("users", m["uid"])
        if not member or not m.get("active", True) or m.get("inactive") or not member.get("active", True):
            continue
        d = insights.build_digest(store, wid, member, monday)
        if (store.get("preferences", member["id"]) or {}).get("values", {}).get("digest_email", True) and member.get("email"):
            rec = mailer.send(store, "weekly_digest", [member["email"]], f"Your week in Time Tracker ({d['week_start']})",
                              d["narrative"] + "\n\n" + "\n".join(f"- [{a['severity']}] {a['subject']}: {a['detail']}" for a in d["anomalies"][:10]),
                              ref={"digest_id": d["id"]})
            d["email_status"] = rec["status"]
        store.put("insight_digests", d)
        built.append({"user_id": member["id"], "scope": d["scope"], "email_status": d["email_status"]})
    return {"week_start": monday.isoformat(), "digests": built}


ICS_MAX_BYTES = 10 * 1024 * 1024  # busy Google calendars with years of history exceed the 2 MB integration default
_ICS_CACHE_SECONDS = 300
_ICS_CACHE_MAX = 16


def _ics_feed(url: str):
    """The parsed feed for a URL (cached for five minutes), or a ValueError with a message the user can act on."""
    import icalendar
    import recurring_ical_events
    import urllib3
    from . import outbound
    outbound.validate_url(url)
    hit = _ICS_CACHE.get(url)
    if hit and time.monotonic() - hit[0] < _ICS_CACHE_SECONDS:
        return hit[1]
    try:
        _, raw = outbound.request("GET", url, timeout=15, max_bytes=ICS_MAX_BYTES)
    except urllib3.exceptions.HTTPError:
        raise ValueError("The calendar feed could not be reached. Try again in a few minutes.") from None
    except ValueError as exc:
        if "size limit" in str(exc):
            raise ValueError("The calendar feed is larger than 10 MB. Use a smaller calendar or a shorter history.") from None
        raise ValueError("The calendar feed address did not return a calendar. In Google Calendar, copy the "
                         "'Secret address in iCal format' (it ends in basic.ics) and save it again in Settings.") from None
    try:
        class TolerantQuery(recurring_ical_events.CalendarQuery):
            # one malformed event series must not hide the rest of the calendar
            suppressed_errors = [*recurring_ical_events.CalendarQuery.suppressed_errors, TypeError, ValueError,
                                 AttributeError, KeyError, OverflowError]

        query = recurring_ical_events.of(icalendar.Calendar.from_ical(raw), skip_bad_series=True,
                                         calendar_query=TolerantQuery)
    except Exception:
        raise ValueError("The calendar feed address did not return a valid iCal file. In Google Calendar, copy the "
                         "'Secret address in iCal format' (it ends in basic.ics) and save it again in Settings.") from None
    if len(_ICS_CACHE) >= _ICS_CACHE_MAX:
        _ICS_CACHE.pop(min(_ICS_CACHE, key=lambda k: _ICS_CACHE[k][0]))
    _ICS_CACHE[url] = (time.monotonic(), query)
    return query


def _ics_occurrences(url: str, lo: datetime, hi: datetime) -> list:
    query = _ics_feed(url)
    try:
        return list(query.between(lo, hi))
    except Exception:
        _log.exception("calendar feed recurrence expansion failed")
        raise ValueError("The calendar feed contains events that could not be read.") from None


def _as_utc_aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _calendar_events_for(store: Store, user: dict, lo: datetime, hi: datetime, errors: list[str] | None = None) -> list[dict]:
    """Timed events from the user's ICS feeds. A failing feed raises ValueError, or, when `errors` is given,
    is skipped with its message appended so the other feeds still load."""
    urls = ((store.get("preferences", user["id"]) or {}).get("values", {}).get("calendar_ics_urls") or [])
    out = []
    for url in urls[:5]:
        try:
            occurrences = _ics_occurrences(url, lo, hi)
        except ValueError as exc:
            if errors is None:
                raise
            _log.warning("calendar feed failed for user %s: %s", user["id"], exc)
            errors.append(str(exc))
            continue
        for ev in occurrences:
            try:
                start_prop = ev.get("DTSTART")
                s_ = start_prop.dt
                e_ = (ev.get("DTEND") or start_prop).dt
                if not isinstance(s_, datetime) or not isinstance(e_, datetime):  # all-day events are not trackable time
                    continue
                out.append({"id": hashlib.sha1(f"{ev.get('UID')}{s_}".encode()).hexdigest()[:16], "title": str(ev.get("SUMMARY") or ""),
                            "start": iso(_as_utc_aware(s_)), "end": iso(_as_utc_aware(e_)),
                            "location": str(ev.get("LOCATION") or "")})
            except Exception:  # one malformed event must not hide the rest of the calendar
                continue
    return sorted(out, key=lambda x: x["start"])


# ----------------------------------------------------------------------------- shared entries (invitations)
@router.get("/me/entry_invitations")
def my_entry_invitations(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    out = []
    for inv in store.list("entry_invitations", user_id=user["id"]):
        m = domain.membership(store, inv["workspace_id"], user["id"])
        if inv["status"] != "pending" or not m or not m.get("active", True) or m.get("inactive"):
            continue
        te = domain.visible_invitation_entry(store, user, inv)
        if not te:
            continue
        sender = store.get("users", inv["sender_id"]) or {}
        out.append({**inv, "sender_name": sender.get("fullname"), "time_entry": domain.ser_time_entry(te) if te else None})
    return out


@router.post("/me/entry_invitations/{inv_id}/{action}")
def respond_invitation(inv_id: int, action: str, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if action not in ("accept", "decline"):
        raise ApiError(404, "Unknown action")
    res = domain.respond_entry_invitation(store, user, inv_id, action == "accept")
    return {"invitation": res["invitation"], "time_entry": domain.ser_time_entry(res["time_entry"]) if res["time_entry"] else None}


@router.post("/workspaces/{wid}/time_entries/{te_id}/share")
async def share(wid: int, te_id: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    te = domain.get_entry(store, wid, user, te_id)
    return domain.share_entry(store, wid, user, te, (await body_of(request)).get("user_ids") or [])


# ----------------------------------------------------------------------------- goals
def _goal_progress(store: Store, user: dict, g: dict, at: datetime) -> dict:
    tzname = user.get("timezone") or "UTC"
    d = at.astimezone(zone(tzname)).date()
    start = d - timedelta(days=d.weekday()) if g.get("recurrence") == "weekly" else d
    lo, hi = day_bounds(start.isoformat(), d.isoformat(), tzname)
    secs = 0
    for e in domain.user_entries(store, g["user_id"], lo, hi):
        if e["workspace_id"] != g["workspace_id"]:
            continue
        if g.get("project_ids") and e.get("project_id") not in g["project_ids"]:
            continue
        if g.get("tag_ids") and not set(g["tag_ids"]) & set(e.get("tag_ids") or []):
            continue
        if g.get("billable") is not None and bool(e.get("billable")) != bool(g["billable"]):
            continue
        secs += domain.entry_seconds(e)
    target = int(g["target_seconds"])
    met = secs >= target if g.get("comparison", "more_than") == "more_than" else secs <= target
    return {**g, "period_start": start.isoformat(), "tracked_seconds": secs, "progress_pct": round(100 * secs / target, 1) if target else None,
            "met": met}


@router.get("/me/goals")
def my_goals(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    wids = {m["wid"] for m in store.list("workspace_users", uid=user["id"]) if m.get("active", True) and not m.get("inactive")}
    return [_goal_progress(store, user, g, now()) for g in store.list("goals", user_id=user["id"]) if g.get("active", True) and g["workspace_id"] in wids]


@router.post("/me/goals")
async def create_goal(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    if int(b.get("target_seconds") or 0) <= 0 or b.get("recurrence", "daily") not in ("daily", "weekly"):
        raise ApiError(400, "target_seconds must be > 0 and recurrence daily or weekly")
    g = {"id": store.next_id(), "user_id": user["id"], "workspace_id": int(b.get("workspace_id") or user.get("default_workspace_id")),
         "name": b.get("name") or "Goal", "target_seconds": int(b["target_seconds"]), "recurrence": b.get("recurrence", "daily"),
         "comparison": b.get("comparison", "more_than"), "project_ids": b.get("project_ids") or [],
         "tag_ids": b.get("tag_ids") or [], "billable": b.get("billable"), "active": True, "at": iso(now())}
    domain.validate_references(store, g["workspace_id"], user, g)
    for pid in g["project_ids"]:
        domain._validate_project(store, g["workspace_id"], user, pid)
    store.put("goals", g)
    return _goal_progress(store, user, g, now())


@router.delete("/me/goals/{gid}")
def delete_goal(gid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    g = store.get("goals", gid)
    if not g or g["user_id"] != user["id"]:
        raise ApiError(404, "Goal not found")
    domain.require_member(store, g["workspace_id"], user)
    store.delete("goals", gid)
    return None


# ----------------------------------------------------------------------------- live updates (server-sent events)
@router.get("/stream")
async def stream(request: Request, since: float | None = None, max_seconds: int = 600, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Near-real-time push of the user's changed time entries (the role Toggl's WebSocket plays).
    Emits `event: time_entries` with changed entries (incl. deletions); a comment heartbeat every 15 s.
    The connection ends after ~10 minutes; clients reconnect with ?since=<last at>."""
    import asyncio
    import json as _json
    from fastapi.responses import StreamingResponse

    async def gen():
        cursor = since if since is not None else time.time()
        started = time.time()
        last_beat = 0.0
        while time.time() - started < min(max(max_seconds, 1), 600):
            if await request.is_disconnected():
                return
            rows = store.range("time_entries", "at_ts", float(cursor), float("inf"), user_id=user["id"])
            wids = {m["wid"] for m in store.list("workspace_users", uid=user["id"]) if m.get("active", True) and not m.get("inactive")}
            rows = [r for r in rows if r["workspace_id"] in wids]
            if rows:
                cursor = max(r["at_ts"] for r in rows) + 1e-6
                tag_names = domain.tag_name_map(store, rows[0]["workspace_id"])
                payload = [domain.ser_time_entry(r, tag_names, {}) for r in rows]
                yield f"event: time_entries\nid: {cursor}\ndata: {_json.dumps(payload)}\n\n"
            if time.time() - last_beat > 15:
                last_beat = time.time()
                yield ": keep-alive\n\n"
            await asyncio.sleep(3)

    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ----------------------------------------------------------------------------- scheduled reports
@router.post("/jobs/scheduled_reports")
def run_scheduled_reports(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Run saved reports whose schedule is due (schedule: {frequency: daily|weekly|monthly, weekday, day}).
    Each run stores a snapshot and emits a `saved_report.delivered` webhook event (email delivery is off
    until cutover). Intended for a daily Cloud Scheduler call with an admin token."""
    today = date.today()
    ran = []
    for r in store.list("saved_reports"):
        sch = r.get("schedule") or {}
        if not sch or not domain.is_admin(store, r["workspace_id"], user):
            continue
        freq = sch.get("frequency")
        due = (freq == "daily" or (freq == "weekly" and today.weekday() == int(sch.get("weekday", 0)))
               or (freq == "monthly" and today.day == int(sch.get("day", 1))))
        if not due or sch.get("last_run") == today.isoformat():
            continue
        owner = store.get("users", r["user_id"])
        kind = r["kind"]
        params = _resolve_dates(store, owner, kind, r["params"])
        data = (reports.summary(store, r["workspace_id"], owner, params) if kind == "summary" else
                reports.weekly(store, r["workspace_id"], owner, params) if kind == "weekly" else
                reports.search(store, r["workspace_id"], owner, {**params, "page_size": 1000})[0])
        snap = {"id": store.next_id(), "saved_report_id": r["id"], "workspace_id": r["workspace_id"], "run_date": today.isoformat(),
                "params": params, "data": data}
        store.put("report_snapshots", snap)
        email = None
        if sch.get("recipients"):
            from . import mailer
            head, rows = reports.table(store, r["workspace_id"], owner, kind, params)
            email = mailer.send(store, "scheduled_report", list(sch["recipients"]),
                                f"{r['name']}: {params.get('start_date')} to {params.get('end_date')}",
                                f"Your scheduled Time Tracker report '{r['name']}' is attached ({len(rows)} rows).",
                                attachments=[(f"{kind}-report.csv", reports.to_csv(head, rows), "text/csv")],
                                ref={"saved_report_id": r["id"], "snapshot_id": snap["id"]})["status"]
        events.emit(store, r["workspace_id"], user, "delivered", "saved_report", None,
                    {"id": r["id"], "name": r["name"], "snapshot_id": snap["id"], "run_date": today.isoformat(), "email": email})
        r["schedule"] = {**sch, "last_run": today.isoformat()}
        store.put("saved_reports", r)
        ran.append({"saved_report_id": r["id"], "snapshot_id": snap["id"], "email": email})
    return {"ran": ran}


@router.put("/workspaces/{wid}/saved_reports/{rid}/schedule")
async def schedule_saved(wid: int, rid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    b = await body_of(request)
    r = store.get("saved_reports", rid)
    if not r or r["user_id"] != user["id"]:
        raise ApiError(404, "Report not found")
    if b and b.get("frequency") not in ("daily", "weekly", "monthly"):
        raise ApiError(400, "frequency must be daily, weekly or monthly")
    return domain.simple_update(store, "saved_reports", wid, user, rid, {"schedule": b or None}, ("schedule",),
                                admin_only=False, entity="saved_report")


# ----------------------------------------------------------------------------- Slack slash command
slack = APIRouter(prefix="/tt/v1/slack")


def _slack_verify(request: Request, raw: bytes) -> None:
    secret = settings.slack_signing_secret
    if not secret:
        raise ApiError(503, "Slack integration is not configured")
    stamp = request.headers.get("x-slack-request-timestamp", "0")
    if abs(time.time() - int(stamp)) > 300:
        raise ApiError(401, "stale request")
    expected = "v0=" + hmac.new(secret.encode(), f"v0:{stamp}:".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, request.headers.get("x-slack-signature", "")):
        raise ApiError(401, "bad signature")


@slack.post("/command")
async def slack_command(request: Request, store: Store = Depends(store_dep)):
    """/timer start <description> @project | stop [id] | status | today | link <api_token>"""
    from html import escape
    from urllib.parse import parse_qs
    raw = await request.body()
    _slack_verify(request, raw)
    form = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
    slack_uid = form.get("user_id")
    text = (form.get("text") or "").strip()
    cmd, _, rest = text.partition(" ")
    cmd = cmd.lower()
    if cmd == "link":
        u = auth.user_by_token(store, rest.strip())
        if not u:
            return {"response_type": "ephemeral", "text": "That token is not valid."}
        store.put("slack_links", {"id": slack_uid, "user_id": u["id"]})
        return {"response_type": "ephemeral", "text": f"Linked to {u.get('fullname')}."}
    link = store.get("slack_links", slack_uid)
    user = auth.active_user(store, store.get("users", link["user_id"])) if link else None
    if not user:
        return {"response_type": "ephemeral", "text": "Run `/timer link <your API token>` first (Time Tracker > Profile)."}
    wid = user.get("default_workspace_id")
    if cmd == "start":
        description, separator, pname = rest.rpartition("@")
        query = pname.strip().casefold() if separator else ""
        if query:
            visible = domain.visible_project_ids(store, wid, user)
            projects = [p for p in store.list("projects", workspace_id=wid)
                        if p.get("active", True) and not p.get("server_deleted_at") and not p.get("template")
                        and (visible is None or p["id"] in visible) and p["name"].casefold().startswith(query)]
            exact = [p for p in projects if p["name"].casefold() == query]
            matches = exact or projects
        else:
            matches = []
        if len(matches) != 1:
            return {"response_type": "ephemeral", "text": "Not recorded. Use `/timer start <description> @project` with a unique project name."}
        te = domain.create_time_entry(store, wid, user, {"start": iso(now()), "duration": -1, "description": description.strip(),
                                                         "project_id": matches[0]["id"], "created_with": "slack"})
        return {"response_type": "ephemeral", "text": f"Started: {te['description'] or '(no description)'}"}
    timers = domain.running_entries(store, user["id"])
    commands = "\n".join(
        f"{escape(te.get('description') or '(no description)', quote=False)} — `/timer stop {te['id']}`"
        for te in timers
    )
    if cmd == "stop":
        if not timers:
            return {"response_type": "ephemeral", "text": "No timer is running."}
        if not rest and len(timers) > 1:
            return {"response_type": "ephemeral", "text": f"Choose the timer to stop:\n{commands}"}
        te = next((te for te in timers if str(te["id"]) == rest.strip()), None) if rest else timers[0]
        if not te:
            return {"response_type": "ephemeral", "text": f"No running timer matches that ID.\n{commands}"}
        te = domain.stop_time_entry(store, te["workspace_id"], user, te["id"])
        return {"response_type": "ephemeral", "text": f"Stopped after {te['duration'] // 60} min."}
    if cmd == "today":
        r = daily_reminder(store, user)
        return {"response_type": "ephemeral", "text": f"Today: {r['today_hours']} h. Last working day ({r['date']}): {r['hours']} h."}
    if timers:
        lines = "\n".join(
            f"{escape(te.get('description') or '(no description)', quote=False)} for "
            f"{(ts(now()) - te['start_ts']) // 60} min (ID {te['id']})"
            for te in timers
        )
        return {"response_type": "ephemeral", "text": f"Running:\n{lines}"}
    return {"response_type": "ephemeral", "text": "No timer is running. Try `/timer start writing brief @Client`."}


@router.get("/workspaces/{wid}/invitations")
def list_invitations(wid: int, status: str | None = "pending", store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    """Admin: invitations that include this workspace (no emails are ever sent)."""
    domain.require_admin(store, wid, user)
    out = [i for i in store.list("invitations") if any(int(w["workspace_id"]) == wid for w in i.get("workspaces") or [])]
    if status:
        out = [i for i in out if i.get("status") == status]
    return sorted(out, key=lambda i: i.get("at") or "", reverse=True)


@router.delete("/workspaces/{wid}/invitations/{inv_id}")
def revoke_invitation(wid: int, inv_id: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_admin(store, wid, user)
    inv = store.get("invitations", inv_id)
    if not inv or inv.get("status") != "pending" or not any(int(w["workspace_id"]) == wid for w in inv.get("workspaces") or []):
        raise ApiError(404, "Invitation not found")
    for w in inv["workspaces"]:
        domain.require_admin(store, int(w["workspace_id"]), user)
    revoked = {**inv, "status": "revoked"}
    if not store.put_if("invitations", revoked, lambda current: current == inv):
        raise ApiError(409, "The invitation changed. Reload to see its current status.")
    events.emit(store, wid, user, "deleted", "invitation", revoked, None)
    return None
