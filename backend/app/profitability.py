"""Admin-only profitability report using the shared report selection and rounding rules.

A fixed fee is recognised once for each project with selected time in the period.
Only project and client aggregates with at least three distinct people expose
financial values when rates are visible. With hourly-rate privacy enabled,
rate-derived amounts are withheld regardless of cohort size; independent fixed
fees may remain visible. Missing labour costs count as zero in the numeric fields but
are exposed as uncosted hours; profit is then only an upper bound.
"""
from __future__ import annotations

from collections import defaultdict

from . import domain, reports
from .domain import ApiError
from .config import settings
from .store import Store

GROUPINGS = {"projects", "clients"}
PRIVATE_FILTERS = {"user_ids", "group_ids", "task_ids", "tag_ids", "billable", "description",
                   "min_duration_seconds", "max_duration_seconds"}


def _money(value):
    return round(value + 1e-9, 2)


def _new():
    return {"seconds": 0.0, "billable_seconds": 0.0, "revenue": 0.0,
            "labor_cost": 0.0, "uncosted_seconds": 0.0, "unrated_seconds": 0.0,
            "users": defaultdict(float)}


def _finish(data):
    hours = data["seconds"] / 3600
    revenue, cost = _money(data["revenue"]), _money(data["labor_cost"])
    profit = _money(data["revenue"] - data["labor_cost"])
    return {"hours": round(hours, 2), "billable_hours": round(data["billable_seconds"] / 3600, 2),
            "revenue": revenue, "labor_cost": cost, "profit": profit,
            "margin_pct": round(100 * profit / revenue, 1) if revenue else None,
            "uncosted_hours": round(data["uncosted_seconds"] / 3600, 2),
            "unrated_hours": round(data["unrated_seconds"] / 3600, 2),
            "cost_complete": data["uncosted_seconds"] == 0,
            "revenue_complete": data["unrated_seconds"] == 0}


def _hide_money(row):
    row.update({key: None for key in ("revenue", "labor_cost", "profit", "margin_pct")})
    row["financials_hidden"] = "At least 3 people must have tracked time in this group"
    return row


def _add(dest, item, share):
    for key in ("seconds", "billable_seconds", "revenue", "labor_cost", "uncosted_seconds", "unrated_seconds"):
        dest[key] += item[key] * share
    if item["seconds"] > 0:
        dest["users"][item["user_id"]] += item["seconds"] * share


def _keys(ctx, entry, grouping):
    pid = entry.get("project_id")
    if grouping == "projects":
        return [pid]
    if grouping == "clients":
        return [(ctx.projects.get(pid) or {}).get("client_id")]
    raise ApiError(400, f"invalid grouping {grouping}")


def _name(ctx, grouping, key):
    if grouping == "projects":
        return (ctx.projects.get(key) or {}).get("name") or ("Without project" if key is None else f"Project {key}")
    if grouping == "clients":
        return (ctx.clients.get(key) or {}).get("name") or "Without client"
    raise ApiError(400, f"invalid grouping {grouping}")


def run(store: Store, wid: int, user: dict, body: dict) -> dict:
    domain.require_admin(store, wid, user)
    grouping = body.get("grouping") or "projects"
    if grouping not in GROUPINGS:
        raise ApiError(400, f"invalid grouping {grouping}")
    if PRIVATE_FILTERS.intersection(body):
        raise ApiError(400, "Profitability supports only period, project and client filters")
    ctx = reports.Ctx(store, wid, user)
    entries = reports.select(ctx, body)
    cost_cache: dict = {}
    items = []
    by_project = defaultdict(list)
    for entry in entries:
        seconds = reports._rounded(ctx, entry["duration"], body)
        if seconds < 0:
            continue
        pid = entry.get("project_id")
        fixed = (ctx.projects.get(pid) or {}).get("fixed_fee")
        # Rates stay internal to this aggregate. Reports' public rate accessor
        # may intentionally redact them under the workspace privacy policy.
        rate = domain.billable_rate(store, entry, cost_cache) if fixed is None and entry.get("billable") else None
        cost = domain.labor_cost(store, entry, cost_cache)
        item = {"entry": entry, "user_id": entry["user_id"], "project_id": pid,
                "seconds": seconds, "billable_seconds": seconds if entry.get("billable") else 0,
                "revenue": (rate or 0) * seconds / 3600 if fixed is None else 0,
                "labor_cost": (cost or 0) * seconds / 3600,
                "uncosted_seconds": seconds if cost is None else 0,
                "unrated_seconds": seconds if fixed is None and entry.get("billable") and rate is None else 0}
        items.append(item)
        by_project[pid].append(item)
    for pid, project_items in by_project.items():
        fixed = (ctx.projects.get(pid) or {}).get("fixed_fee")
        if fixed is None:
            continue
        weight = sum(item["seconds"] for item in project_items)
        for item in project_items:
            item["revenue"] = float(fixed) * (item["seconds"] / weight if weight else 1 / len(project_items))

    private_revenue = set()
    sums = defaultdict(_new)
    currency_totals = defaultdict(_new)
    for item in items:
        entry = item["entry"]
        pid = item["project_id"]
        currency = (ctx.projects.get(pid) or {}).get("currency") or ctx.ws.get("default_currency") or "USD"
        keys = _keys(ctx, entry, grouping)
        for key in keys:
            _add(sums[(key, currency)], item, 1 / len(keys))
            if item["billable_seconds"] and (ctx.projects.get(pid) or {}).get("fixed_fee") is None:
                private_revenue.add((key, currency))
    out = []
    hidden_by_currency = defaultdict(int)
    for (key, currency), data in sums.items():
        row = {"id": key, "name": _name(ctx, grouping, key), "currency": currency,
               **_finish(data)}
        if settings.hide_hourly_rates:
            fixed_revenue = row["revenue"] if (key, currency) not in private_revenue and len(data["users"]) >= 3 else None
            _hide_money(row)
            row["revenue"] = fixed_revenue
            row["financials_hidden"] = "Hourly rates and rate-derived financials are private"
            hidden_by_currency[currency] += 1
        elif len(data["users"]) < 3:
            _hide_money(row)
            hidden_by_currency[currency] += 1
        else:
            # Every selected entry belongs to exactly one project or client row.
            for field in ("seconds", "billable_seconds", "revenue", "labor_cost", "uncosted_seconds", "unrated_seconds"):
                currency_totals[currency][field] += data[field]
        if grouping == "projects":
            meta = ctx.projects.get(key) or {}
            row.update(project_id=key, client=(ctx.clients.get(meta.get("client_id")) or {}).get("name"))
        out.append(row)
    out.sort(key=lambda row: (-row["hours"], row["name"], row["currency"]))
    totals = {currency: _finish(data) for currency, data in sorted(currency_totals.items())}
    return {"grouping": grouping, "rows": out, "totals_by_currency": totals,
            "hidden_groups_by_currency": dict(hidden_by_currency),
            "fixed_fee_note": "Each selected project fixed fee is counted once per report period. Client totals sum each project fee once."}


def table(report: dict) -> tuple[list[str], list[list]]:
    head = [report["grouping"].removesuffix("s").title(), "Currency", "Hours", "Billable hours",
            "Revenue", "Labour cost", "Profit", "Margin %",
            "Uncosted hours", "Unrated billable hours", "Financials hidden"]
    rows = []
    for row in report["rows"]:
        rows.append([row["name"], row["currency"], row["hours"], row["billable_hours"],
                     row["revenue"] if row["revenue"] is not None else "",
                     row["labor_cost"] if row["labor_cost"] is not None else "",
                     row["profit"] if row["profit"] is not None else "",
                     row["margin_pct"] if row["margin_pct"] is not None else "",
                     row["uncosted_hours"], row["unrated_hours"], row.get("financials_hidden", "")])
    for currency, total in report["totals_by_currency"].items():
        rows.append(["Total", currency, total["hours"], total["billable_hours"], total["revenue"],
                     total["labor_cost"], total["profit"], total["margin_pct"],
                     total["uncosted_hours"], total["unrated_hours"], ""])
    return head, rows


def to_csv(report: dict) -> str:
    return reports.to_csv(*table(report))
