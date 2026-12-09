"""AI insights: questions about time data, summaries, anomaly flags, suggestions, weekly digests.

Role gating: every number comes from reports.select / reports.summary run AS THE REQUESTER, so members only
ever see their own entries (or the team's when the workspace allows it) and admins see the workspace.
Profitability anomalies are computed only for admins. The model never gets direct store access: it calls
tools that this module executes with the requester's permissions.

Models (cost-conscious): questions use claude-opus-5-5 (tool use, adaptive thinking, effort medium);
routine summaries, digests and suggestions use claude-haiku-5-5 (effort low). Without TT_ANTHROPIC_API_KEY
/ ANTHROPIC_API_KEY everything except the narrative still works (deterministic anomalies and suggestions).
"""
from __future__ import annotations

import json
import os
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta

from . import domain, reports
from .domain import ApiError
from .store import Store
from .timeutil import day_bounds, from_ts, local_date, now, ts

ASK_MODEL = "claude-opus-5-5"
ROUTINE_MODEL = "claude-haiku-5-5"
FALLBACK_BETA = "server-side-fallback-2026-07-01"
DEFAULT_DAILY_HOURS = 7.0  # 35 h/week team capacity


def _client():
    key = os.environ.get("TT_ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_API_KEY")
    if not key:
        return None
    import anthropic
    return anthropic.Anthropic(api_key=key, max_retries=2, timeout=120.0)


_client_factory = _client  # tests replace this


def _text(response) -> str:
    if getattr(response, "stop_reason", None) == "refusal":
        return "I can't answer that one. Try rephrasing the question about your tracked time."
    return "".join(b.text for b in response.content if getattr(b, "type", "") == "text").strip()


# ----------------------------------------------------------------------------- deterministic analysis
def _working_days(start: date, end: date) -> list[date]:
    d, out = start, []
    while d <= end:
        if d.weekday() < 5:
            out.append(d)
        d += timedelta(days=1)
    return out


def period_stats(store: Store, wid: int, requester: dict, start_date: str, end_date: str) -> dict:
    ctx = reports.Ctx(store, wid, requester)
    rows = reports.select(ctx, {"start_date": start_date, "end_date": end_date})
    by_user, by_project, by_user_day = Counter(), Counter(), defaultdict(Counter)
    for r in rows:
        by_user[r["user_id"]] += r["duration"]
        by_project[r.get("project_id")] += r["duration"]
        by_user_day[r["user_id"]][local_date(r["start_ts"], ctx.user_tz(r["user_id"])).isoformat()] += r["duration"]
    return {"ctx": ctx, "rows": rows, "by_user": by_user, "by_project": by_project, "by_user_day": by_user_day,
            "total_hours": round(sum(by_user.values()) / 3600, 2)}


def anomalies(store: Store, wid: int, requester: dict, start_date: str, end_date: str) -> list[dict]:
    return _anomalies(period_stats(store, wid, requester, start_date, end_date), start_date, end_date)


def _anomalies(st: dict, start_date: str, end_date: str) -> list[dict]:
    ctx = st["ctx"]
    store, wid, requester = ctx.store, ctx.wid, ctx.requester
    out: list[dict] = []
    sd, ed = date.fromisoformat(start_date), date.fromisoformat(end_date)
    days = [d for d in _working_days(sd, min(ed, date.today())) if d < date.today() or d == ed]
    members = [m for m in store.list("workspace_users", wid=int(wid)) if m.get("active", True) and not m.get("inactive")]
    scope_uids = {m["uid"] for m in members} if ctx.admin else {requester["id"]}
    for uid in sorted(scope_uids):
        prefs = (store.get("preferences", uid) or {}).get("values", {})
        leave = set(prefs.get("leave_dates") or [])
        m = next((x for x in members if x["uid"] == uid), {})
        daily = (m.get("working_hours_in_minutes") or DEFAULT_DAILY_HOURS * 60) / 60
        work_days = [d for d in days if d.isoformat() not in leave]
        if not work_days:
            continue
        capacity = daily * len(work_days)
        tracked = st["by_user"].get(uid, 0) / 3600
        name = ctx.username(uid)
        pct = tracked / capacity if capacity else 0
        if pct < 0.7:
            out.append({"kind": "under_hours", "severity": "high" if pct < 0.5 else "medium", "subject": name, "user_id": uid,
                        "detail": f"{tracked:.1f} h tracked vs {capacity:.0f} h expected ({pct:.0%})", "metric": round(pct, 3)})
        elif pct > 1.25:
            out.append({"kind": "over_hours", "severity": "high" if pct > 1.5 else "medium", "subject": name, "user_id": uid,
                        "detail": f"{tracked:.1f} h tracked vs {capacity:.0f} h expected ({pct:.0%})", "metric": round(pct, 3)})
        empty = [d.isoformat() for d in work_days if st["by_user_day"][uid].get(d.isoformat(), 0) == 0 and d < date.today()]
        if empty:
            out.append({"kind": "untracked_days", "severity": "medium" if len(empty) > 1 else "low", "subject": name,
                        "user_id": uid, "detail": f"No time on {', '.join(empty[:5])}" + (" …" if len(empty) > 5 else ""),
                        "metric": len(empty)})
    for r in st["rows"]:
        if r["duration"] > 10 * 3600:
            out.append({"kind": "long_entry", "severity": "medium", "subject": ctx.username(r["user_id"]), "user_id": r["user_id"],
                        "detail": f"{r['duration'] / 3600:.1f} h entry \"{(r.get('description') or '')[:60]}\" on "
                                  f"{local_date(r['start_ts'], ctx.user_tz(r['user_id']))}", "metric": r["id"]})
    no_project = Counter(r["user_id"] for r in st["rows"] if not r.get("project_id"))
    for uid, n in no_project.items():
        share = sum(r["duration"] for r in st["rows"] if r["user_id"] == uid and not r.get("project_id")) / max(st["by_user"][uid], 1)
        if share > 0.3 and n >= 3:
            out.append({"kind": "missing_project", "severity": "low", "subject": ctx.username(uid), "user_id": uid,
                        "detail": f"{share:.0%} of tracked time has no project", "metric": round(share, 3)})
    # Budget burn: all-time tracked vs estimate for projects with an estimate (visible projects only).
    vis = domain.visible_project_ids(store, wid, requester)
    for p in ctx.projects.values():
        est = p.get("estimated_hours")
        if not est or not p.get("active", True) or (vis is not None and p["id"] not in vis):
            continue
        spent = sum(t["duration"] for t in domain.project_entries(store, wid, requester, p["id"])
                    if not t.get("deleted_ts") and not t.get("running")) / 3600
        if spent >= 0.8 * est:
            out.append({"kind": "budget_burn", "severity": "high" if spent >= est else "medium", "subject": p["name"],
                        "project_id": p["id"], "detail": f"{spent:.1f} h of {est:g} h estimate used ({spent / est:.0%})",
                        "metric": round(spent / est, 3)})
    if ctx.admin:
        out.extend(_profitability_drops(store, wid, requester, sd, ed))
    order = {"high": 0, "medium": 1, "low": 2}
    return sorted(out, key=lambda a: (order[a["severity"]], a["kind"], str(a["subject"])))


def _profitability_drops(store: Store, wid: int, requester: dict, sd: date, ed: date) -> list[dict]:
    """Revenue per hour this period vs the previous period of equal length (projects with revenue only)."""
    from .config import settings
    if settings.hide_hourly_rates:
        return []
    span = (ed - sd).days + 1
    psd, ped = sd - timedelta(days=span), sd - timedelta(days=1)

    def per_project(a: date, b: date) -> dict:
        ctx = reports.Ctx(store, wid, requester)
        acc: dict = defaultdict(lambda: [0, 0.0])
        for r in reports.select(ctx, {"start_date": a.isoformat(), "end_date": b.isoformat()}):
            acc[r.get("project_id")][0] += r["duration"]
            if r.get("billable"):
                acc[r.get("project_id")][1] += (ctx.rate(r) or 0) * r["duration"] / 3600
        return acc

    cur, prev = per_project(sd, ed), per_project(psd, ped)
    out = []
    for pid, (secs, rev) in cur.items():
        psecs, prev_rev = prev.get(pid, (0, 0.0))
        if not pid or secs < 3600 or psecs < 3600 or prev_rev <= 0:
            continue
        now_rph, prev_rph = rev / (secs / 3600), prev_rev / (psecs / 3600)
        if now_rph < 0.75 * prev_rph:
            p = store.get("projects", pid) or {}
            out.append({"kind": "profitability_drop", "severity": "high" if now_rph < 0.5 * prev_rph else "medium",
                        "subject": p.get("name", str(pid)), "project_id": pid,
                        "detail": f"revenue/hour {now_rph:.0f} vs {prev_rph:.0f} the previous period", "metric": round(now_rph / prev_rph, 3)})
    return out


# ----------------------------------------------------------------------------- narrative summary
def summary(store: Store, wid: int, requester: dict, start_date: str, end_date: str, *, narrative: bool = True) -> dict:
    st = period_stats(store, wid, requester, start_date, end_date)
    ctx = st["ctx"]
    flags = _anomalies(st, start_date, end_date)
    top_projects = [{"project": (ctx.projects.get(p) or {}).get("name", "Without project"), "hours": round(s / 3600, 1)}
                    for p, s in st["by_project"].most_common(8)]
    people = [{"person": ctx.username(u), "hours": round(s / 3600, 1)} for u, s in st["by_user"].most_common(30)]
    stats = {"period": [start_date, end_date], "scope": "workspace" if ctx.admin else "own",
             "total_hours": st["total_hours"], "entries": len(st["rows"]), "top_projects": top_projects,
             "people": people if ctx.admin else people[:1]}
    narrative, model = (_narrate(stats, flags) if narrative else None), None
    if narrative is not None:
        model = ROUTINE_MODEL
    else:
        narrative = _plain_narrative(stats, flags)
    return {"narrative": narrative, "anomalies": flags, "stats": stats, "model": model}


SUMMARY_SYSTEM = ("You write short, factual summaries of tracked time for an agency's internal time tracker. "
                  "Use only the numbers provided. 3-6 sentences, plain English, no headings, no emoji. Mention the "
                  "most important anomalies first, then where time went. Hours with one decimal.")


def _narrate(stats: dict, flags: list[dict]) -> str | None:
    client = _client_factory()
    if client is None:
        return None
    payload = json.dumps({"stats": stats, "anomalies": flags[:20]}, default=str)
    resp = client.messages.create(model=ROUTINE_MODEL, max_tokens=1024, system=SUMMARY_SYSTEM,
                                  output_config={"effort": "low"},
                                  messages=[{"role": "user", "content": f"Summarise this period:\n{payload}"}])
    return _text(resp)


def _plain_narrative(stats: dict, flags: list[dict]) -> str:
    parts = [f"{stats['total_hours']:.1f} h tracked across {stats['entries']} entries."]
    if stats["top_projects"]:
        parts.append("Most time: " + ", ".join(f"{p['project']} ({p['hours']} h)" for p in stats["top_projects"][:3]) + ".")
    high = [f for f in flags if f["severity"] == "high"]
    if high:
        parts.append(f"{len(high)} high-priority flag(s): " + "; ".join(f"{f['subject']}: {f['detail']}" for f in high[:3]) + ".")
    return " ".join(parts)


# ----------------------------------------------------------------------------- natural-language questions
ASK_SYSTEM = (
    "You answer questions about tracked time in {organization}'s time tracker. Today is {today}. The asker is "
    "{name} ({role}). {scope_note} Use the tools to get numbers; never guess or invent figures. Dates are "
    "YYYY-MM-DD and inclusive. If a tool returns an error or no data, say so. Answer concisely with the key "
    "numbers (hours with one decimal) and a short explanation; use a small table only when comparing several items.")

TOOLS = [
    {"name": "summary_report", "strict": True,
     "description": "Tracked seconds grouped by projects, users, clients or tags, with a sub-grouping. Use for totals "
                    "and breakdowns over a date range.",
     "input_schema": {"type": "object", "additionalProperties": False,
                      "required": ["start_date", "end_date", "grouping", "sub_grouping", "project_ids", "user_ids", "description"],
                      "properties": {
                          "start_date": {"type": "string"}, "end_date": {"type": "string"},
                          "grouping": {"type": "string", "enum": ["projects", "users", "clients", "tags"]},
                          "sub_grouping": {"type": "string", "enum": ["users", "projects", "time_entries", "none"]},
                          "project_ids": {"type": "array", "items": {"type": "integer"}},
                          "user_ids": {"type": "array", "items": {"type": "integer"}},
                          "description": {"type": "string", "description": "substring filter; empty for none"}}}},
    {"name": "list_entries", "strict": True,
     "description": "Individual time entries (newest first, max 200) for a date range with optional filters.",
     "input_schema": {"type": "object", "additionalProperties": False,
                      "required": ["start_date", "end_date", "project_ids", "user_ids", "description"],
                      "properties": {"start_date": {"type": "string"}, "end_date": {"type": "string"},
                                     "project_ids": {"type": "array", "items": {"type": "integer"}},
                                     "user_ids": {"type": "array", "items": {"type": "integer"}},
                                     "description": {"type": "string"}}}},
    {"name": "find", "strict": True,
     "description": "Look up project, client or person ids by (part of a) name.",
     "input_schema": {"type": "object", "additionalProperties": False, "required": ["kind", "name"],
                      "properties": {"kind": {"type": "string", "enum": ["project", "client", "person"]},
                                     "name": {"type": "string"}}}},
    {"name": "anomalies", "strict": True,
     "description": "Flags for a date range: under/over hours vs capacity, untracked days, long entries, missing "
                    "projects, project budget burn, and (admins only) profitability drops.",
     "input_schema": {"type": "object", "additionalProperties": False, "required": ["start_date", "end_date"],
                      "properties": {"start_date": {"type": "string"}, "end_date": {"type": "string"}}}},
]


def run_tool(store: Store, wid: int, requester: dict, name: str, args: dict):
    """Execute one model tool call with the requester's permissions."""
    def filters(a):
        body = {"start_date": a["start_date"][:10], "end_date": a["end_date"][:10]}
        if a.get("project_ids"):
            body["project_ids"] = a["project_ids"]
        if a.get("user_ids"):
            body["user_ids"] = a["user_ids"]
        if a.get("description"):
            body["description"] = a["description"]
        return body

    ctx = reports.Ctx(store, wid, requester)
    if name == "summary_report":
        body = {**filters(args), "grouping": args["grouping"]}
        if args.get("sub_grouping") and args["sub_grouping"] != "none":
            body["sub_grouping"] = args["sub_grouping"]
        res = reports.summary(store, wid, requester, body)
        out = []
        for g in res["groups"]:
            label = reports._label(ctx, args["grouping"], g["id"])
            subs = [{"name": s.get("title") or reports._label(ctx, s["SubGrouping"], s["id"]), "hours": round(s["seconds"] / 3600, 2)}
                    for s in g["sub_groups"]] if body.get("sub_grouping") else []
            out.append({"id": g["id"], "name": label, "hours": round(sum(s["seconds"] for s in g["sub_groups"]) / 3600, 2),
                        "breakdown": subs[:25]})
        return {"groups": out[:60], "scope": "workspace" if ctx.admin else "own"}
    if name == "list_entries":
        rows = reports.select(ctx, filters(args))[-200:][::-1]
        return [{"id": r["id"], "person": ctx.username(r["user_id"]),
                 "project": (ctx.projects.get(r.get("project_id")) or {}).get("name"),
                 "description": r.get("description"), "date": local_date(r["start_ts"], ctx.user_tz(r["user_id"])).isoformat(),
                 "hours": round(r["duration"] / 3600, 2), "billable": bool(r.get("billable"))} for r in rows]
    if name == "find":
        needle = args["name"].lower()
        if args["kind"] == "project":
            vis = domain.visible_project_ids(store, wid, requester)
            return [{"id": p["id"], "name": p["name"], "active": p.get("active", True)} for p in ctx.projects.values()
                    if needle in p["name"].lower() and (vis is None or p["id"] in vis)][:20]
        if args["kind"] == "client":
            return [{"id": c["id"], "name": c["name"]} for c in ctx.clients.values() if needle in c["name"].lower()][:20]
        people = [{"id": u["id"], "name": u.get("fullname")} for u in ctx.users.values()
                  if needle in (u.get("fullname") or "").lower() or needle in (u.get("email") or "").lower()]
        return people[:20] if ctx.admin else [p for p in people if p["id"] == requester["id"]]
    if name == "anomalies":
        return anomalies(store, wid, requester, args["start_date"][:10], args["end_date"][:10])
    raise ApiError(400, f"unknown tool {name}")


def ask(store: Store, wid: int, requester: dict, question: str, max_rounds: int = 6) -> dict:
    question = (question or "").strip()
    if not question:
        raise ApiError(400, "Ask a question")
    if len(question) > 2000:
        raise ApiError(400, "Question is too long")
    domain.require_member(store, wid, requester)
    client = _client_factory()
    if client is None:
        raise ApiError(503, "AI insights are not configured")
    admin = domain.is_admin(store, wid, requester)
    from .config import settings
    system = ASK_SYSTEM.format(
        organization=settings.organization_name or "the organization",
        today=now().astimezone().date().isoformat(), name=requester.get("fullname") or requester.get("email"),
        role="workspace admin" if admin else "team member",
        scope_note=("Tools return the whole workspace." if admin else
                    "Tools only return the asker's own time; if they ask about other people, explain you can only see their own data."))
    messages = [{"role": "user", "content": question}]
    tools_used = []
    for _ in range(max_rounds):
        resp = client.beta.messages.create(
            model=ASK_MODEL, max_tokens=16000, system=system, tools=TOOLS, messages=messages,
            thinking={"type": "adaptive"}, output_config={"effort": "medium"},
            betas=[FALLBACK_BETA], fallbacks="default")
        if resp.stop_reason == "refusal":
            return {"answer": _text(resp), "model": ASK_MODEL, "tools_used": tools_used, "scope": "workspace" if admin else "own"}
        calls = [b for b in resp.content if getattr(b, "type", "") == "tool_use"]
        if resp.stop_reason != "tool_use" or not calls:
            return {"answer": _text(resp), "model": ASK_MODEL, "tools_used": tools_used, "scope": "workspace" if admin else "own"}
        messages.append({"role": "assistant", "content": resp.content})
        results = []
        for call in calls:
            tools_used.append({"name": call.name, "input": call.input})
            try:
                result, is_error = run_tool(store, wid, requester, call.name, dict(call.input)), False
            except (ApiError, KeyError, ValueError) as exc:
                result, is_error = {"error": getattr(exc, "message", str(exc))}, True
            results.append({"type": "tool_result", "tool_use_id": call.id, "is_error": is_error,
                            "content": json.dumps(result, default=str)[:60000]})
        messages.append({"role": "user", "content": results})
    return {"answer": "That needed more lookups than allowed; try a narrower question.", "model": ASK_MODEL,
            "tools_used": tools_used, "scope": "workspace" if admin else "own"}


# ----------------------------------------------------------------------------- suggestions
_WORD = re.compile(r"[a-z0-9]+")


def suggest(store: Store, user: dict, text: str = "", window_title: str = "", app: str = "", limit: int = 5) -> list[dict]:
    """Description/project suggestions from the user's own history (last 120 days) and AutoTracker rules."""
    hi = ts(now()) + 86400
    hist = domain.user_entries(store, user["id"], hi - 120 * 86400, hi)
    query = " ".join(x for x in (text, window_title, app) if x).lower()
    words = set(_WORD.findall(query))
    scored: dict = {}
    for e in hist:
        desc = (e.get("description") or "").strip()
        if not desc:
            continue
        dl = desc.lower()
        overlap = len(words & set(_WORD.findall(dl)))
        prefix = 2 if text and dl.startswith(text.lower()) else 0
        if words and not (overlap or prefix):
            continue
        age_days = max(1, (hi - e["start_ts"]) / 86400)
        key = (desc, e.get("project_id"))
        scored[key] = scored.get(key, 0) + (1 + overlap + prefix) / age_days ** 0.3
    prefs = (store.get("preferences", user["id"]) or {}).get("values", {})
    for rule in prefs.get("autotracker_rules") or []:
        kw = (rule.get("keyword") or "").lower()
        if kw and kw in query:
            key = (rule.get("description") or kw, rule.get("project_id"))
            scored[key] = scored.get(key, 0) + 10
    ranked = sorted(scored.items(), key=lambda kv: -kv[1])[:limit]
    return [{"description": d, "project_id": p, "score": round(s, 3), "source": "history"} for (d, p), s in ranked]


# ----------------------------------------------------------------------------- weekly digests
def build_digest(store: Store, wid: int, user: dict, monday: date) -> dict:
    sunday = monday + timedelta(days=6)
    s = summary(store, wid, user, monday.isoformat(), sunday.isoformat())
    return {"id": f"{wid}_{user['id']}_{monday.isoformat()}", "workspace_id": int(wid), "user_id": user["id"],
            "week_start": monday.isoformat(), "week_end": sunday.isoformat(), "scope": s["stats"]["scope"],
            "narrative": s["narrative"], "anomalies": s["anomalies"], "stats": s["stats"], "model": s["model"],
            "created_at": now().isoformat(), "email_status": "not_sent"}
