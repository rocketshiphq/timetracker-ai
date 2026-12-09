"""Editable multi-chart reports backed by the existing report engine and saved_reports store."""
from __future__ import annotations

import secrets
from datetime import date, timedelta

from fastapi import APIRouter, Depends, Request

from . import domain, reports
from .api_v9 import body_of, store_dep, user_dep
from .config import settings
from .domain import ApiError
from .store import Store
from .timeutil import local_date, local_iso, now, zone

router = APIRouter(prefix="/tt/v1")
PERIODS = {"this_week", "last_week", "this_month", "last_month", "this_year", "custom"}
TYPES = {"total", "bar", "donut", "line", "table", "pivot", "entries"}
GROUPINGS = {"projects", "users", "clients", "tasks", "tags", "weekday"}
SUB_GROUPINGS = (GROUPINGS - {"weekday"}) | {"time_entries"}
FILTER_LISTS = {"user_ids", "group_ids", "project_ids", "client_ids", "task_ids", "tag_ids"}


def _config(body: dict) -> dict:
    name = str(body.get("name") or "").strip()
    if not name or len(name) > 120:
        raise ApiError(400, "name must contain 1 to 120 characters")
    description = str(body.get("description") or "").strip()
    if len(description) > 1000:
        raise ApiError(400, "description must be at most 1000 characters")
    charts = body.get("charts")
    if not isinstance(charts, list) or not 1 <= len(charts) <= 20:
        raise ApiError(400, "charts must contain 1 to 20 charts")
    seen = set()
    clean = []
    for index, chart in enumerate(charts):
        if not isinstance(chart, dict):
            raise ApiError(400, "each chart must be an object")
        cid = str(chart.get("id") or f"chart-{index + 1}")
        if len(cid) > 64 or not cid or cid in seen:
            raise ApiError(400, "chart ids must be unique and at most 64 characters")
        seen.add(cid)
        kind = chart.get("type")
        period = chart.get("period") or "this_week"
        grouping = chart.get("grouping") or "projects"
        sub = chart.get("sub_grouping") or ("users" if kind == "pivot" else "time_entries")
        if kind not in TYPES or period not in PERIODS or grouping not in GROUPINGS or sub not in SUB_GROUPINGS or sub == grouping:
            raise ApiError(400, "invalid chart type, period or grouping")
        if grouping == "weekday" and kind in ("line", "pivot"):
            raise ApiError(400, "weekday grouping is not supported for line or pivot charts")
        order_dir = chart.get("order_dir") or "asc"
        if order_dir not in ("asc", "desc"):
            raise ApiError(400, "order_dir must be asc or desc")
        order_by = chart.get("order_by") or "name"
        if order_by not in ("name", "duration"):
            raise ApiError(400, "order_by must be name or duration")
        title = str(chart.get("title") or "").strip()
        if not title or len(title) > 120:
            raise ApiError(400, "chart title must contain 1 to 120 characters")
        chart_description = str(chart.get("description") or "").strip()
        if len(chart_description) > 1000:
            raise ApiError(400, "chart description must be at most 1000 characters")
        start = end = None
        if period == "custom":
            try:
                start = date.fromisoformat(chart["start_date"]).isoformat()
                end = date.fromisoformat(chart["end_date"]).isoformat()
            except (KeyError, TypeError, ValueError):
                raise ApiError(400, "custom period requires valid start_date and end_date") from None
            if start > end:
                raise ApiError(400, "end_date must not be earlier than start_date")
        filters = chart.get("filters") or {}
        if not isinstance(filters, dict) or set(filters) - (FILTER_LISTS | {"billable", "description"}):
            raise ApiError(400, "invalid chart filters")
        out_filters = {}
        for key in FILTER_LISTS & set(filters):
            values = filters[key]
            if not isinstance(values, list) or len(values) > 500 or any(v is not None and (isinstance(v, bool) or not isinstance(v, int)) for v in values):
                raise ApiError(400, f"{key} must be a list of ids")
            if values:
                out_filters[key] = values
        if "billable" in filters:
            if not isinstance(filters["billable"], bool):
                raise ApiError(400, "billable must be true or false")
            out_filters["billable"] = filters["billable"]
        if "description" in filters:
            out_filters["description"] = str(filters["description"])[:200]
        clean.append({"id": cid, "title": title, "description": chart_description, "type": kind, "period": period,
                      "order_by": order_by, "order_dir": order_dir,
                      "start_date": start, "end_date": end, "grouping": grouping,
                      "sub_grouping": sub, "filters": out_filters})
    return {"name": name, "description": description, "charts": clean,
            "team_visible": bool(body.get("team_visible"))}


def _visible(store: Store, wid: int, rid: int, user: dict, *, owner=False) -> dict:
    domain.require_member(store, wid, user)
    report = store.get("saved_reports", rid)
    if (not report or report.get("workspace_id") != wid or report.get("kind") != "custom"
            or (report.get("user_id") != user["id"] and (owner or not report.get("team_visible")))):
        raise ApiError(404, "Report not found")
    return report


def _safe(report: dict, user: dict) -> dict:
    return report if report["user_id"] == user["id"] else {**report, "share_token": None}


def _dates(chart: dict, user: dict, today: date | None = None) -> tuple[str, str]:
    today = today or now().astimezone(zone(user.get("timezone") or "UTC")).date()
    period = chart["period"]
    if period == "custom":
        return chart["start_date"], chart["end_date"]
    if period in ("this_week", "last_week"):
        start = today - timedelta(days=today.weekday() + (7 if period == "last_week" else 0))
        end = start + timedelta(days=6)
    elif period in ("this_month", "last_month"):
        start = today.replace(day=1)
        if period == "last_month":
            end = start - timedelta(days=1)
            start = end.replace(day=1)
        else:
            end = (start + timedelta(days=32)).replace(day=1) - timedelta(days=1)
    else:
        start, end = today.replace(month=1, day=1), today.replace(month=12, day=31)
    return start.isoformat(), end.isoformat()


def _runtime_ids(raw: str | None) -> list[int] | None:
    if raw is None:
        return None
    try:
        values = [int(value) for value in raw.split(",") if value]
    except ValueError:
        raise ApiError(400, "filter ids must be integers") from None
    if not values or len(values) > 500 or any(value <= 0 for value in values):
        raise ApiError(400, "filter ids must contain 1 to 500 positive ids")
    return values


def _group_label(ctx: reports.Ctx, grouping: str, value, title=None) -> str:
    if title:
        return title
    if value is None:
        return "(no description)" if grouping == "time_entries" else "Without " + grouping[:-1]
    if grouping == "users":
        return ctx.username(value)
    if grouping == "weekday":
        return ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][value]
    source = {"projects": ctx.projects, "clients": ctx.clients, "tasks": ctx.tasks}.get(grouping)
    if source is not None:
        return (source.get(value) or {}).get("name") or str(value)
    if grouping == "tags":
        return ctx.tags.get(value) or str(value)
    return str(value)


def _sort_summary(data: dict, ctx: reports.Ctx, chart: dict) -> None:
    """Apply a grouped table's requested row and detail order to run/export data."""
    reverse = chart.get("order_dir") == "desc"
    duration = chart.get("order_by") == "duration"
    grouping, sub_grouping = chart["grouping"], chart["sub_grouping"]

    def key(group, by, seconds):
        name = _group_label(ctx, by, group.get("id"), group.get("title")).casefold()
        return (seconds, name) if duration else name

    for group in data["groups"]:
        group["sub_groups"].sort(key=lambda sub: key(sub, sub_grouping, sub["seconds"]), reverse=reverse)
    data["groups"].sort(key=lambda group: key(group, grouping, sum(sub["seconds"] for sub in group["sub_groups"])), reverse=reverse)


def _result(store: Store, wid: int, user: dict, chart: dict, runtime_filters: dict | None = None) -> dict:
    start, end = _dates(chart, user)
    body = {**chart["filters"], "start_date": start, "end_date": end,
            "grouping": chart["grouping"], "sub_grouping": chart["sub_grouping"]}
    for key, chosen in (runtime_filters or {}).items():
        if chosen is not None:
            saved = body.get(key)
            body[key] = [value for value in chosen if value in saved] if saved is not None else chosen
    stats = None
    if chart["type"] == "total":
        ctx = reports.Ctx(store, wid, user)
        entries = reports.select(ctx, body)
        total = sum(entry["duration"] for entry in entries)
        billable = sum(entry["duration"] for entry in entries if entry.get("billable"))
        tracked_days = {local_date(entry["start_ts"], ctx.user_tz(entry["user_id"])) for entry in entries}
        stats = {"total_seconds": total, "billable_seconds": billable, "active_days": len(tracked_days),
                 "average_daily_seconds": round(total / len(tracked_days)) if tracked_days else 0}
    if chart["type"] == "entries":
        ctx = reports.Ctx(store, wid, user)
        data = []
        entries = reports.select(ctx, body)
        if chart.get("order_dir") == "desc":
            entries.reverse()
        for entry in entries:
            project = ctx.projects.get(entry.get("project_id")) or {}
            client = ctx.clients.get(project.get("client_id")) or {}
            task = ctx.tasks.get(entry.get("task_id")) or {}
            tz = ctx.user_tz(entry["user_id"])
            data.append({"id": entry["id"], "description": entry.get("description") or "",
                         "user": ctx.username(entry["user_id"]), "project": project.get("name") or "",
                         "client": client.get("name") or "", "task": task.get("name") or "",
                         "tags": [ctx.tags.get(t) or str(t) for t in entry.get("tag_ids") or []],
                         "billable": bool(entry.get("billable")), "seconds": entry["duration"],
                         "start": local_iso(entry["start_ts"], tz), "stop": local_iso(entry["stop_ts"], tz)})
    elif chart["grouping"] == "weekday":
        ctx = reports.Ctx(store, wid, user)
        totals = [0] * 7
        for entry in reports.select(ctx, body):
            totals[local_date(entry["start_ts"], ctx.user_tz(entry["user_id"])).weekday()] += entry["duration"]
        data = {"groups": [{"id": i, "sub_groups": [{"id": None, "seconds": seconds}]} for i, seconds in enumerate(totals) if seconds]}
    elif chart["type"] == "line":
        # The weekly engine accepts any date span and returns one value per day.
        series = reports.weekly(store, wid, user, {**body, "grouping": "users", "sub_grouping": "projects"})
        days = (date.fromisoformat(end) - date.fromisoformat(start)).days + 1
        values = [sum(row["seconds"][i] for row in series) for i in range(days)]
        data = {"dates": [(date.fromisoformat(start) + timedelta(days=i)).isoformat() for i in range(days)], "seconds": values}
    else:
        data = reports.summary(store, wid, user, body)
        # Custom charts expose duration only, including in the JSON response.
        for group in data["groups"]:
            for sub in group["sub_groups"]:
                sub.pop("rates", None)
        if chart["type"] == "table":
            _sort_summary(data, reports.Ctx(store, wid, user), chart)
    return {"chart": chart, "start_date": start, "end_date": end, "data": data, **({"stats": stats} if stats is not None else {})}


def _run(store: Store, report: dict, user: dict, runtime_filters: dict | None = None) -> dict:
    return {"id": report["id"], "name": report["name"], "description": report.get("description") or "",
            "charts": [_result(store, report["workspace_id"], user, c, runtime_filters) for c in report["charts"]]}


@router.get("/workspaces/{wid}/custom_reports")
def list_custom(wid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    domain.require_member(store, wid, user)
    return [_safe(r, user) for r in store.list("saved_reports", workspace_id=wid) if r.get("kind") == "custom"
            and (r["user_id"] == user["id"] or r.get("team_visible"))]


@router.post("/workspaces/{wid}/custom_reports")
async def create_custom(wid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    config = _config(await body_of(request))
    return domain.simple_create(store, "saved_reports", wid, user,
                                {"workspace_id": wid, "user_id": user["id"], "kind": "custom",
                                 "params": {}, "share_token": None, **config}, entity="saved_report")


@router.get("/workspaces/{wid}/custom_reports/{rid}")
def get_custom(wid: int, rid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return _safe(_visible(store, wid, rid, user), user)


@router.put("/workspaces/{wid}/custom_reports/{rid}")
async def update_custom(wid: int, rid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    _visible(store, wid, rid, user, owner=True)
    config = _config(await body_of(request))
    return domain.simple_update(store, "saved_reports", wid, user, rid, config,
                                ("name", "description", "charts", "team_visible"), admin_only=False,
                                entity="saved_report")


@router.delete("/workspaces/{wid}/custom_reports/{rid}")
def delete_custom(wid: int, rid: int, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    _visible(store, wid, rid, user, owner=True)
    domain.simple_delete(store, "saved_reports", wid, user, rid, admin_only=False, entity="saved_report")
    for pin in store.list("saved_report_pins", workspace_id=wid, saved_report_id=rid):
        store.delete("saved_report_pins", pin["id"])
    return None


@router.get("/workspaces/{wid}/custom_reports/{rid}/run")
def run_custom(wid: int, rid: int, project_ids: str | None = None, client_ids: str | None = None,
               store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    return _run(store, _visible(store, wid, rid, user), user,
                {"project_ids": _runtime_ids(project_ids), "client_ids": _runtime_ids(client_ids)})


@router.post("/workspaces/{wid}/custom_reports/{rid}/share")
async def share_custom(wid: int, rid: int, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    _visible(store, wid, rid, user, owner=True)
    body = await body_of(request)
    token = secrets.token_urlsafe(18) if body.get("enabled", True) else None
    domain.simple_update(store, "saved_reports", wid, user, rid, {"share_token": token}, ("share_token",),
                         admin_only=False, entity="saved_report")
    return {"share_token": token, "url": f"{settings.shared_report_base_url}/tt/v1/shared/custom/{token}" if token else None}


@router.get("/shared/custom/{token}")
def shared_custom(token: str, store: Store = Depends(store_dep)):
    for report in store.list("saved_reports"):
        if report.get("kind") == "custom" and report.get("share_token") and secrets.compare_digest(report["share_token"], token):
            owner = store.get("users", report["user_id"])
            if owner:
                return _run(store, report, owner)
    raise ApiError(404, "Shared report not found")


@router.get("/workspaces/{wid}/custom_reports/{rid}/charts/{chart_id}/export")
def export_chart(wid: int, rid: int, chart_id: str, format: str = "csv", project_ids: str | None = None,
                 client_ids: str | None = None, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    report = _visible(store, wid, rid, user)
    chart = next((c for c in report["charts"] if c["id"] == chart_id), None)
    if not chart:
        raise ApiError(404, "Chart not found")
    result = _result(store, wid, user, chart,
                     {"project_ids": _runtime_ids(project_ids), "client_ids": _runtime_ids(client_ids)})
    from .tt_api import export_response
    if chart["type"] == "entries":
        head = ["Start", "Stop", "Member", "Client", "Project", "Task", "Description", "Tags", "Billable", "Duration (seconds)"]
        rows = [[x["start"], x["stop"], x["user"], x["client"], x["project"], x["task"], x["description"],
                 ", ".join(x["tags"]), "Yes" if x["billable"] else "No", x["seconds"]] for x in result["data"]]
    elif chart["type"] == "line":
        head = ["Date", "Duration (seconds)"]
        rows = list(zip(result["data"]["dates"], result["data"]["seconds"]))
    else:
        ctx = reports.Ctx(store, wid, user)
        head = [chart["grouping"].replace("_", " ").title(), chart["sub_grouping"].replace("_", " ").title(), "Duration (seconds)"]
        rows = [[_group_label(ctx, chart["grouping"], group.get("id")), _group_label(ctx, chart["sub_grouping"], sub.get("id"), sub.get("title")), sub["seconds"]]
                for group in result["data"]["groups"] for sub in group["sub_groups"]]
    return export_response(head, rows, format, "custom-chart", chart["title"])
