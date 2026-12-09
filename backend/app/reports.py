"""Reports: Toggl Reports v3 summary/search/weekly, legacy v2 details, exports.

Shapes follow recorded Toggl responses (backend/tests/contract/fixtures):

* dates are interpreted in the requesting user's timezone, end_date inclusive;
* running timers are excluded (as in Toggl reports);
* search returns one entry per row (grouped=true groups identical rows),
  ordered by start; cursor headers X-Next-Id / X-Next-Row-Number;
* summary groups are ordered by id with the "no project/user" group last;
  sub-groups carry ``title`` only when non-empty and ``rates`` only when billable.
"""
from __future__ import annotations

import csv
import io
from collections import defaultdict
from datetime import date, datetime, timedelta
from functools import cached_property
from time import perf_counter
from zoneinfo import ZoneInfo

from . import domain
from .config import settings
from .domain import ApiError
from .report_timing import elapsed_ms, summary_timing
from .store import Store
from .timeutil import day_bounds, from_ts, iso, local_iso, zone

MAX_PAGE_SIZE = 1000
# Keep the fields used to identify exact Toggl import mirrors.
SUMMARY_ENTRY_FIELDS = (
    "id", "workspace_id", "user_id", "project_id", "task_id", "start_ts", "stop_ts", "duration",
    "billable", "description", "tag_ids", "running", "deleted_ts", "source", "created_with",
)


# ----------------------------------------------------------------------------- selection
def _ids(v):
    if v is None:
        return None
    if isinstance(v, str):
        v = [x for x in v.split(",") if x.strip()]
    return [None if (x is None or str(x) in ("0", "null", "")) else int(x) for x in v]


class Ctx:
    """Lookups shared by one report request."""

    def __init__(self, store: Store, wid: int, requester: dict):
        self.store, self.wid, self.requester = store, int(wid), requester
        self.tz = requester.get("timezone") or "UTC"
        self.ws = domain.workspace(store, self.wid)
        domain.require_member(store, self.wid, requester)
        self.admin = domain.is_admin(store, self.wid, requester)
        self.projects = {p["id"]: p for p in store.list("projects", workspace_id=self.wid)}
        member_ids = {m["uid"] for m in store.list("workspace_users", wid=self.wid)}
        self.users = {uid: u for uid in member_ids if (u := store.get("users", uid))}
        self.user_zones: dict[int, ZoneInfo] = {}
        self.rate_cache: dict = {}

    @cached_property
    def clients(self):
        return {c["id"]: c for c in self.store.list("clients", wid=self.wid)}

    @cached_property
    def tags(self):
        return domain.tag_name_map(self.store, self.wid)

    @cached_property
    def tasks(self):
        return {t["id"]: t for t in self.store.list("tasks", workspace_id=self.wid)}

    def user_tz(self, uid) -> str:
        """Toggl evaluates and renders report dates in the entry OWNER's timezone (verified: an entry at
        2020-03-31T18:55Z by a Dhaka-based user is reported on 2020-04-01 with a +06:00 offset)."""
        return (self.users.get(uid) or {}).get("timezone") or self.tz

    def entry_date(self, row: dict) -> date:
        uid = row["user_id"]
        if uid not in self.user_zones:
            self.user_zones[uid] = zone(self.user_tz(uid))
        return datetime.fromtimestamp(row["start_ts"], self.user_zones[uid]).date()

    def username(self, uid):
        u = self.users.get(uid) or {}
        return u.get("fullname") or u.get("email") or str(uid)

    def color(self, pid):
        p = self.projects.get(pid)
        return (p or {}).get("color") or (domain.DEFAULT_COLORS[pid % len(domain.DEFAULT_COLORS)] if pid else "#0b83d9")

    def rate(self, te):
        if settings.hide_hourly_rates:
            return None
        if not te.get("billable"):
            return None
        return domain.billable_rate(self.store, te, self.rate_cache)


RULE_ID_FIELDS = {"projects", "clients", "tasks", "tags", "users"}
STACK_DIMENSIONS = {"projects", "clients", "tasks", "users"}


def validate_advanced_filters(config):
    if not isinstance(config, dict) or config.get("match") not in ("all", "any"):
        raise ApiError(400, "Advanced filters must match all or any rules")
    rules = config.get("rules")
    if not isinstance(rules, list) or not 1 <= len(rules) <= 20:
        raise ApiError(400, "Advanced filters require 1 to 20 rules")
    for rule in rules:
        if not isinstance(rule, dict):
            raise ApiError(400, "Invalid advanced filter rule")
        field, op, value = rule.get("field"), rule.get("op"), rule.get("value")
        if isinstance(field, str) and field in RULE_ID_FIELDS:
            valid = (op in ("is", "is_not") and type(value) is int and
                     0 <= value <= 2**53 - 1 and (field != "users" or value != 0))
        elif field == "billable":
            valid = op in ("is", "is_not") and isinstance(value, bool)
        elif field == "description":
            valid = op in ("contains", "not_contains") and isinstance(value, str) and 0 < len(value.strip()) <= 200
        else:
            valid = False
        if not valid:
            raise ApiError(400, "Invalid advanced filter field, operator or value")
    return rules


def _matches_rule(ctx, row, rule):
    field, op, value = rule["field"], rule["op"], rule["value"]
    if field == "description":
        matches = value.strip().lower() in (row.get("description") or "").lower()
    elif field == "billable":
        matches = bool(row.get("billable")) == value
    elif field == "tags":
        tags = row.get("tag_ids") or []
        matches = value in tags if value else not tags
    else:
        matches = _key_for(ctx, row, field) == (value or None)
    return not matches if op in ("is_not", "not_contains") else matches


def select(ctx: Ctx, body: dict, *, since_key="start_date", until_key="end_date",
           projection: tuple[str, ...] | None = None) -> list[dict]:
    start_date = body.get(since_key)
    if not start_date:
        raise ApiError(400, f"{since_key} is required")
    end_date = body.get(until_key) or start_date
    if end_date < start_date:
        raise ApiError(400, "end_date must not be earlier than start_date")
    advanced = body.get("advanced_filters")
    rules = validate_advanced_filters(advanced) if "advanced_filters" in body else []
    lo, hi = day_bounds(start_date, end_date, "UTC")
    uids = _ids(body.get("user_ids"))
    if body.get("group_ids"):
        gids = set(_ids(body["group_ids"]))
        members = {uid for g in ctx.store.list("groups", workspace_id=ctx.wid) if g["id"] in gids for uid in g.get("user_ids", [])}
        uids = list(members if uids is None else set(uids) & members)

    user_id = uids[0] if uids and len(uids) == 1 else None
    if not ctx.admin and ctx.ws.get("only_admins_see_team_dashboard", True):
        user_id = ctx.requester["id"]
    # Include the widest zone offsets, then enforce each owner's local dates.
    rows = domain.workspace_entries(ctx.store, ctx.wid, lo - 14 * 3600, hi + 14 * 3600,
                                    user_id=user_id, projection=projection)
    sd, ed = date.fromisoformat(start_date[:10]), date.fromisoformat(end_date[:10])
    rows = [r for r in rows if not r.get("running") and sd <= ctx.entry_date(r) <= ed]
    rows = domain.visible_entries(ctx.store, ctx.wid, ctx.requester, rows)
    if uids is not None:
        want = set(uids)
        rows = [r for r in rows if r["user_id"] in want]
    pids = _ids(body.get("project_ids"))
    if pids is not None:
        want = set(pids)
        rows = [r for r in rows if r.get("project_id") in want]
    cids = _ids(body.get("client_ids"))
    if cids is not None:
        want = set(cids)
        rows = [r for r in rows if (ctx.projects.get(r.get("project_id")) or {}).get("client_id") in want]
    tids = _ids(body.get("task_ids"))
    if tids is not None:
        want = set(tids)
        rows = [r for r in rows if r.get("task_id") in want]
    tag_ids = _ids(body.get("tag_ids"))
    if tag_ids is not None:
        want = set(tag_ids)
        rows = [r for r in rows if (None in want and not r.get("tag_ids")) or want & set(r.get("tag_ids") or [])]
    if body.get("billable") is not None:
        rows = [r for r in rows if bool(r.get("billable")) == bool(body["billable"])]
    if body.get("description"):
        needle = str(body["description"]).lower()
        rows = [r for r in rows if needle in (r.get("description") or "").lower()]
    if body.get("min_duration_seconds") is not None:
        rows = [r for r in rows if r["duration"] >= int(body["min_duration_seconds"])]
    if body.get("max_duration_seconds") is not None:
        rows = [r for r in rows if r["duration"] <= int(body["max_duration_seconds"])]
    if rules:
        match = all if advanced["match"] == "all" else any
        rows = [row for row in rows if match(_matches_rule(ctx, row, rule) for rule in rules)]
    rows.sort(key=lambda r: (r["start_ts"], r["id"]))
    return rows


def _rounded(ctx: Ctx, seconds: int, body: dict) -> int:
    """Optional duration rounding (Toggl 'rounding' / 'rounding_minutes' report options)."""
    minutes = body.get("rounding_minutes")
    mode = body.get("rounding")
    if not minutes or mode is None:
        return seconds
    step = int(minutes) * 60
    if int(mode) > 0:
        return -(-seconds // step) * step
    if int(mode) < 0:
        return (seconds // step) * step
    return int(round(seconds / step)) * step


# ----------------------------------------------------------------------------- v3 search
def _group_key(r):
    return (r["user_id"], r.get("project_id"), r.get("task_id"), bool(r.get("billable")),
            r.get("description") or "", tuple(sorted(r.get("tag_ids") or [])))


def search(store: Store, wid: int, requester: dict, body: dict) -> tuple[list[dict], dict]:
    ctx = Ctx(store, wid, requester)
    entries = select(ctx, body)
    if body.get("grouped"):
        groups: dict = {}
        for r in entries:
            groups.setdefault(_group_key(r), []).append(r)
        grouped = list(groups.values())
    else:
        grouped = [[r] for r in entries]
    order_by = body.get("order_by") or "date"
    desc = (body.get("order_dir") or "asc").lower() == "desc"
    if order_by == "duration":
        grouped.sort(key=lambda g: sum(x["duration"] for x in g), reverse=desc)
    elif order_by in ("description", "title"):
        grouped.sort(key=lambda g: (g[0].get("description") or "").lower(), reverse=desc)
    elif order_by == "user":
        grouped.sort(key=lambda g: ctx.username(g[0]["user_id"]).lower(), reverse=desc)
    elif desc:
        grouped.reverse()
    page_size = max(1, min(int(body.get("page_size") or 50), MAX_PAGE_SIZE))
    first_row = int(body.get("first_row_number") or 1)
    if body.get("first_id") and not body.get("first_row_number"):
        for i, g in enumerate(grouped):
            if g[0]["id"] == int(body["first_id"]):
                first_row = i + 1
                break
    start = first_row - 1
    page = grouped[start:start + page_size]
    out = []
    for i, g in enumerate(page):
        r0 = g[0]
        rate = ctx.rate(r0)
        secs = sum(_rounded(ctx, x["duration"], body) for x in g)
        out.append({
            "user_id": r0["user_id"], "user_account_id": r0["user_id"], "username": ctx.username(r0["user_id"]),
            "project_id": r0.get("project_id"), "task_id": r0.get("task_id"), "billable": bool(r0.get("billable")),
            "description": r0.get("description") or "", "tag_ids": r0.get("tag_ids") or [],
            "billable_amount_in_cents": int(round(rate * 100 * secs / 3600)) if rate is not None else None,
            "hourly_rate_in_cents": int(round(rate * 100)) if rate is not None else None,
            "currency": ctx.ws.get("default_currency") or "USD",
            "time_entries": [{
                "id": x["id"], "seconds": _rounded(ctx, x["duration"], body),
                "start": local_iso(x["start_ts"], ctx.user_tz(x["user_id"])),
                "stop": local_iso(x["stop_ts"], ctx.user_tz(x["user_id"])),
                "at": iso(from_ts(int(x.get("at_ts", x["start_ts"])))),
                "at_tz": local_iso(int(x.get("at_ts", x["start_ts"])), ctx.user_tz(x["user_id"])),
            } for x in g],
            "row_number": start + i + 1,
        })
    headers = {}
    nxt = start + page_size
    if nxt < len(grouped):
        headers = {"X-Next-Id": str(grouped[nxt][0]["id"]), "X-Next-Row-Number": str(nxt + 1)}
    return out, headers


# ----------------------------------------------------------------------------- v3 summary
GROUPINGS = {"projects", "users", "clients", "tags", "tasks"}
SUB_GROUPINGS = {"projects": "time_entries", "users": "time_entries", "clients": "projects",
                 "tags": "projects", "tasks": "time_entries"}


def _key_for(ctx: Ctx, r: dict, by: str):
    if by == "projects":
        return r.get("project_id")
    if by == "users":
        return r["user_id"]
    if by == "clients":
        return (ctx.projects.get(r.get("project_id")) or {}).get("client_id")
    if by == "tasks":
        return r.get("task_id")
    if by == "time_entries":
        return r.get("description") or ""
    if by == "tags":
        return (r.get("tag_ids") or [None])[0]
    raise ApiError(400, f"unsupported grouping {by}")


def _summary_metrics(ctx: Ctx, entries: list[dict], body: dict, slice_by: str) -> dict:
    """Overview counts each entry once, even when a tag-based breakdown counts it in multiple groups."""
    if not isinstance(slice_by, str) or slice_by not in GROUPINGS | {"billable"}:
        raise ApiError(400, f"invalid slice_by {slice_by}")
    stack_by = body.get("stack_by")
    if stack_by is not None and (not isinstance(stack_by, str) or stack_by not in STACK_DIMENSIONS):
        raise ApiError(400, "Invalid stack_by dimension")
    days = defaultdict(lambda: {"seconds": 0, "billable_seconds": 0})
    stacks = defaultdict(lambda: defaultdict(int))
    slices: dict = defaultdict(int)
    for row in entries:
        day = ctx.entry_date(row).isoformat()
        seconds = _rounded(ctx, row["duration"], body)
        billable = bool(row.get("billable"))
        days[day]["seconds"] += seconds
        if stack_by:
            stacks[day][_key_for(ctx, row, stack_by)] += seconds
        if billable:
            days[day]["billable_seconds"] += seconds
        if slice_by == "tags":
            for tag in set(row.get("tag_ids") or [None]):
                slices[tag] += seconds
        else:
            key = int(billable) if slice_by == "billable" else _key_for(ctx, row, slice_by)
            slices[key] += seconds
    result = {
        "total_seconds": sum(day["seconds"] for day in days.values()),
        "billable_seconds": sum(day["billable_seconds"] for day in days.values()),
        "tracked_days": len(days),
        "by_day": days,
        "distribution": [{"id": key, "seconds": value} for key, value in slices.items()],
    }
    if stack_by:
        result["stack_by_day"] = {
            day: [{"id": key, "seconds": seconds} for key, seconds in segments.items()]
            for day, segments in stacks.items()
        }
    return result


def summary(store: Store, wid: int, requester: dict, body: dict) -> dict:
    timing = summary_timing.get()
    started = perf_counter()
    ctx = Ctx(store, wid, requester)
    if timing is not None:
        timing["context_ms"] = elapsed_ms(started)
    grouping = body.get("grouping") or "projects"
    if grouping not in GROUPINGS:
        raise ApiError(400, f"invalid grouping {grouping}")
    sub_grouping = body.get("sub_grouping") or SUB_GROUPINGS[grouping]
    started = perf_counter()
    entries = select(ctx, body, projection=SUMMARY_ENTRY_FIELDS)
    if timing is not None:
        timing.update(selection_ms=elapsed_ms(started), selected_rows=len(entries))
    started = perf_counter()
    tree: dict = defaultdict(lambda: defaultdict(list))

    def keys(r, by):  # an entry appears under each of its tags, like Toggl's tag grouping
        if by == "tags":
            return r.get("tag_ids") or [None]
        return [_key_for(ctx, r, by)]

    for r in entries:
        for gk in keys(r, grouping):
            for sk in keys(r, sub_grouping):
                tree[gk][sk].append(r)

    def sort_key(k):
        return (k is None, k if not isinstance(k, str) else 0, k if isinstance(k, str) else "")

    groups = []
    for gid in sorted(tree, key=sort_key):
        subs = []
        for sid in sorted(tree[gid], key=lambda k: (k is None, str(k).lower() if isinstance(k, str) else k or 0)):
            rows = tree[gid][sid]
            first = min(rows, key=lambda x: x["start_ts"])
            secs = sum(_rounded(ctx, x["duration"], body) for x in rows)
            sub = {"id": None if sub_grouping == "time_entries" else sid}
            if sub_grouping == "time_entries" and sid:
                sub["title"] = sid
            sub.update({"seconds": secs,
                        "local_start": local_iso(first["start_ts"], ctx.user_tz(first["user_id"]))[:19] + "Z",
                        "project_color": "0", "project_hex_color": ctx.color(first.get("project_id"))})
            rates: dict = defaultdict(int)
            for x in rows:
                if x.get("billable"):
                    rate = ctx.rate(x)
                    rates[int(round((rate or 0) * 100))] += _rounded(ctx, x["duration"], body)
            if rates:
                if body.get("slice_by") or body.get("include_billable_seconds") is True:
                    sub["billable_seconds"] = sum(rates.values())
                sub["rates"] = [{"billable_seconds": s, "hourly_rate_in_cents": c,
                                 "currency": ctx.ws.get("default_currency") or "USD"} for c, s in sorted(rates.items())]
            sub.update({"ForExport": False, "DistinguishRates": False, "Grouping": grouping, "SubGrouping": sub_grouping})
            subs.append(sub)
        first_pid = next(iter(next(iter(tree[gid].values())))).get("project_id")
        groups.append({"id": gid, "sub_groups": subs, "project_color": "0", "project_hex_color": ctx.color(first_pid)})
    result = {"groups": groups}
    if body.get("slice_by") or "stack_by" in body:
        result["metrics"] = _summary_metrics(ctx, entries, body, body.get("slice_by") or "projects")
    if timing is not None:
        timing["aggregation_ms"] = elapsed_ms(started)
    return result


# ----------------------------------------------------------------------------- v3 weekly
def weekly_groupings(body: dict) -> list[str]:
    primary = body.get("grouping") or "users"
    secondary = body.get("sub_grouping", "projects" if primary == "users" else "users")
    if primary not in ("users", "projects") or secondary not in ("users", "projects", ""):
        raise ApiError(400, "Weekly breakdown must be users or projects")
    return [primary] + ([secondary] if secondary and secondary != primary else [])


def weekly(store: Store, wid: int, requester: dict, body: dict) -> list[dict]:
    ctx = Ctx(store, wid, requester)
    start = date.fromisoformat(body["start_date"][:10])
    body = {**body, "end_date": body.get("end_date") or (start + timedelta(days=6)).isoformat()}
    groupings = weekly_groupings(body)
    entries = select(ctx, body)
    days = (date.fromisoformat(body["end_date"][:10]) - start).days + 1
    rows: dict = {}
    for r in entries:
        k = (r["user_id"] if "users" in groupings else None, r.get("project_id") if "projects" in groupings else None)
        row = rows.setdefault(k, {"user_id": k[0], "project_id": k[1], "seconds": [0] * days,
                                  "billable_amounts_in_cents": [0] * days, "hourly_rates_in_cents": None,
                                  "currency": ctx.ws.get("default_currency") or "USD"})
        d = (ctx.entry_date(r) - start).days
        if 0 <= d < days:
            seconds = _rounded(ctx, r["duration"], body)
            row["seconds"][d] += seconds
            rate = ctx.rate(r)
            if rate is not None:
                row["billable_amounts_in_cents"][d] += int(round(rate * 100 * seconds / 3600))
                row["hourly_rates_in_cents"] = int(round(rate * 100))
    return sorted(rows.values(), key=lambda x: (x["user_id"] or 0, x["project_id"] is None, x["project_id"] or 0))


# ----------------------------------------------------------------------------- legacy v2 details
def v2_details(store: Store, wid: int, requester: dict, params: dict) -> dict:
    ctx = Ctx(store, wid, requester)
    try:
        per_page = max(1, min(500, int(params.get("per_page") or 50)))
        page = max(1, int(params.get("page") or 1))
    except ValueError as exc:
        raise ApiError(400, "page and per_page must be integers") from exc
    body = {"start_date": params.get("since") or date.today().isoformat(), "end_date": params.get("until"),
            "user_ids": params.get("user_ids"), "project_ids": params.get("project_ids"),
            "client_ids": params.get("client_ids"), "tag_ids": params.get("tag_ids"),
            "description": params.get("description")}
    if params.get("billable") in ("yes", "no"):
        body["billable"] = params["billable"] == "yes"
    body["start_date"] = body["start_date"][:10]
    if body["end_date"]:
        body["end_date"] = body["end_date"][:10]
    entries = select(ctx, body)
    if (params.get("order_desc") or "off") == "on":
        entries.reverse()
    chunk = entries[(page - 1) * per_page: page * per_page]
    data = []
    for r in chunk:
        owner_tz = (ctx.users.get(r["user_id"]) or {}).get("timezone") or ctx.tz
        p = ctx.projects.get(r.get("project_id")) or {}
        rate = ctx.rate(r)
        data.append({
            "id": r["id"], "pid": r.get("project_id"), "tid": r.get("task_id"), "uid": r["user_id"],
            "description": r.get("description") or "", "start": local_iso(r["start_ts"], owner_tz),
            "end": local_iso(r["stop_ts"], owner_tz), "updated": local_iso(int(r.get("at_ts", r["start_ts"])), owner_tz),
            "dur": r["duration"] * 1000, "user": ctx.username(r["user_id"]), "use_stop": False,
            "client": (ctx.clients.get(p.get("client_id")) or {}).get("name"), "project": p.get("name"),
            "project_color": "0", "project_hex_color": ctx.color(r.get("project_id")) if p else None,
            "task": (ctx.tasks.get(r.get("task_id")) or {}).get("name"),
            "billable": round((rate or 0) * r["duration"] / 3600, 2) if r.get("billable") else 0,
            "is_billable": bool(r.get("billable")), "cur": ctx.ws.get("default_currency") or "USD",
            "tags": [ctx.tags.get(t, "") for t in r.get("tag_ids") or []],
        })
    total = sum(r["duration"] for r in entries) * 1000
    billable_ms = sum(r["duration"] for r in entries if r.get("billable")) * 1000
    amount = sum((ctx.rate(r) or 0) * r["duration"] / 3600 for r in entries if r.get("billable"))
    return {"total_grand": total, "total_billable": billable_ms,
            "total_currencies": [{"currency": ctx.ws.get("default_currency") or "USD", "amount": round(amount, 2)}],
            "data": data, "total_count": len(entries), "per_page": per_page}


# ----------------------------------------------------------------------------- exports
def _hms(seconds: int) -> str:
    return f"{seconds // 3600}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"


def table(store: Store, wid: int, requester: dict, kind: str, body: dict) -> tuple[list[str], list[list]]:
    """Rows for CSV/XLSX/PDF exports of search (detailed), summary and weekly reports."""
    ctx = Ctx(store, wid, requester)
    if kind == "search":
        head = ["User", "Email", "Client", "Project", "Task", "Description", "Billable", "Start date", "Start time",
                "End date", "End time", "Duration", "Tags", "Amount"]
        rows = []
        for r in select(ctx, body):
            seconds = _rounded(ctx, r["duration"], body)
            p = ctx.projects.get(r.get("project_id")) or {}
            z = zone(ctx.user_tz(r["user_id"]))
            s, e = from_ts(r["start_ts"]).astimezone(z), from_ts(r["stop_ts"]).astimezone(z)
            rate = ctx.rate(r)
            rows.append([ctx.username(r["user_id"]), (ctx.users.get(r["user_id"]) or {}).get("email", ""),
                         (ctx.clients.get(p.get("client_id")) or {}).get("name", ""), p.get("name", ""),
                         (ctx.tasks.get(r.get("task_id")) or {}).get("name", ""), r.get("description") or "",
                         "Yes" if r.get("billable") else "No", s.date().isoformat(), s.strftime("%H:%M:%S"),
                         e.date().isoformat(), e.strftime("%H:%M:%S"), _hms(seconds),
                         ", ".join(ctx.tags.get(t, "") for t in r.get("tag_ids") or []),
                         round((rate or 0) * seconds / 3600, 2) if rate is not None else ""])
        return head, rows
    if kind == "summary":
        res = summary(store, wid, requester, body)
        g = body.get("grouping") or "projects"
        head = [g[:-1].title(), "Sub-group", "Duration", "Hours"]
        rows = []
        for grp in res["groups"]:
            name = _label(ctx, g, grp["id"])
            sg = grp["sub_groups"][0]["SubGrouping"] if grp["sub_groups"] else ""
            for sub in grp["sub_groups"]:
                rows.append([name, sub.get("title") or _label(ctx, sg, sub["id"]), _hms(sub["seconds"]), round(sub["seconds"] / 3600, 2)])
        return head, rows
    if kind == "weekly":
        res = weekly(store, wid, requester, body)
        start = date.fromisoformat(body["start_date"][:10])
        n = len(res[0]["seconds"]) if res else 7
        groupings = weekly_groupings(body)
        head = [{"users": "User", "projects": "Project"}[g] for g in groupings] + [(start + timedelta(days=i)).isoformat() for i in range(n)] + ["Total"]
        duration = (lambda seconds: f"{seconds / 3600:.2f}") if body.get("duration_format") == "decimal" else _hms
        rows = [[_label(ctx, g, r["user_id" if g == "users" else "project_id"]) for g in groupings]
                + [duration(s) for s in r["seconds"]] + [duration(sum(r["seconds"]))] for r in res]
        return head, rows
    raise ApiError(400, "unknown report")


def _label(ctx: Ctx, grouping: str, key) -> str:
    if key is None or key == "":
        return {"projects": "Without project", "clients": "Without client", "users": "Unknown",
                "tasks": "Without task", "tags": "Without tag"}.get(grouping, "(none)")
    if grouping == "projects":
        return (ctx.projects.get(key) or {}).get("name", str(key))
    if grouping == "users":
        return ctx.username(key)
    if grouping == "clients":
        return (ctx.clients.get(key) or {}).get("name", str(key))
    if grouping == "tasks":
        return (ctx.tasks.get(key) or {}).get("name", str(key))
    if grouping == "tags":
        return ctx.tags.get(key, str(key))
    return str(key)


def _csv_cell(value):
    if isinstance(value, str) and (value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n"))):
        return "'" + value
    return value


def to_csv(head, rows) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([_csv_cell(v) for v in head])
    w.writerows([_csv_cell(v) for v in row] for row in rows)
    return buf.getvalue().encode("utf-8-sig")


def to_xlsx(head, rows, title="Report") -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Font
    wb = Workbook()
    ws = wb.active
    ws.title = title[:31]
    ws.append(head)
    for c in ws[1]:
        c.font = Font(bold=True)
    for r in rows:
        ws.append(r)
    for row in ws:
        for cell in row:
            if isinstance(cell.value, str):
                cell.data_type = "s"
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def to_pdf(head, rows, title="Report", subtitle="") -> bytes:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    out = io.BytesIO()
    doc = SimpleDocTemplate(out, pagesize=landscape(A4), leftMargin=24, rightMargin=24, topMargin=24, bottomMargin=24)
    styles = getSampleStyleSheet()
    cell = styles["BodyText"]
    cell.fontSize = 7
    cell.leading = 9
    data = [head] + [[Paragraph(str(v), cell) for v in r] for r in rows]
    t = Table(data, repeatRows=1)
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#2b2b38")),
                           ("TEXTCOLOR", (0, 0), (-1, 0), colors.white), ("FONTSIZE", (0, 0), (-1, 0), 7),
                           ("GRID", (0, 0), (-1, -1), 0.25, colors.HexColor("#cccccc")),
                           ("VALIGN", (0, 0), (-1, -1), "TOP")]))
    doc.build([Paragraph(title, styles["Title"]), Paragraph(subtitle, styles["Normal"]), Spacer(1, 8), t])
    return out.getvalue()
