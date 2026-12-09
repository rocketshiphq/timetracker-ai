"""Copy the full Toggl Track history into Time Tracker (read-only on Toggl).

    .venv/bin/python tools/migrate.py metadata          # org, workspace, users, members, clients, projects, tags, tasks, groups, project members
    .venv/bin/python tools/migrate.py entries           # all time entries, month by month (resumable)
    .venv/bin/python tools/migrate.py status

Target: TT_STORE=firestore (default here) writes to the Firestore project and database named in the
organization configuration (gcp.project / gcp.firestoreDatabase, or TT_FIRESTORE_*), collections prefixed timetracker_. TT_STORE=memory for dry runs.

How entries are found: for every month, a workspace-wide Reports v3 summary (grouping users) lists every
user with tracked time, including people who have left the workspace. Each (user, month) is then pulled
with Reports v3 search per user (the per-user query matched payroll totals to the second),
following the X-Next-Row-Number cursor. The monthly summary seconds are kept as the
reconciliation baseline.

Quota: tools/toggl_source.py keeps a reserve of 40 requests in each hourly window (the same token runs
production jobs) and waits for X-Toggl-Quota-Resets-In on 402/429. Progress is checkpointed after every
unit in tools/state/migration_state.json (gitignored) and mirrored to Firestore timetracker_migration_state.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "backend"))
os.environ.setdefault("TT_STORE", "firestore")

from toggl_source import V9, from_env  # noqa: E402

from app.privacy import without_hourly_rates
from app.store import get_store  # noqa: E402
from app.timeutil import iso, now, parse_dt, ts, zone  # noqa: E402
from toggl_owners import get_owner_links, link_import_owner, source_owner  # noqa: E402

STATE_DIR = ROOT / "tools" / "state"
STATE_FILE = STATE_DIR / "migration_state.json"
FIRST_YEAR = 2015  # years without time are skipped with one summary request each


def log(msg: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text())
    return {"metadata_done": False, "years": {}, "months": {}, "units": {}, "started_at": iso(now())}


def save_state(state: dict, store=None) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True))
    tmp.replace(STATE_FILE)
    if store is not None:
        done = sum(1 for u in state["units"].values() if u.get("done"))
        store.put("migration_state", {"id": "toggl_history", "updated_at": iso(now()), "units_done": done,
                                      "units_total": len(state["units"]), "months": len(state["months"]),
                                      "entries_written": sum(u.get("entries", 0) for u in state["units"].values()),
                                      "metadata_done": state["metadata_done"]})


# ----------------------------------------------------------------------------- metadata
def project_doc(project: dict) -> dict:
    return {k: project.get(k) for k in (
        "id", "workspace_id", "client_id", "name", "is_private", "active", "at", "created_at", "server_deleted_at", "color",
        "billable", "template", "template_id", "auto_estimates", "estimated_hours", "currency",
        "recurring", "recurring_parameters", "fixed_fee", "start_date", "pinned")} | {"source": "toggl-import"}


def client_doc(client: dict, wid: int) -> dict:
    return {"id": client["id"], "wid": client.get("wid") or wid, "name": client["name"],
            "archived": bool(client.get("archived")), "notes": client.get("notes"), "at": client.get("at"),
            "source": "toggl-import"}


def import_member_metadata(store, kind, docs, access_fields):
    """Refresh imported metadata without reverting an existing account's local access."""
    for doc in docs:
        before = store.get(kind, doc["id"], fresh=True)
        if before is not None:
            # Missing access fields also have meaning (e.g. active defaults to true).
            metadata = {k: v for k, v in doc.items() if k not in access_fields}
            doc = {**before, **metadata}
        if not store.put_if(kind, doc, lambda current: current == before):
            raise RuntimeError(f"{kind} {doc['id']} changed during import; retry metadata import")


def migrate_metadata(t, store, state) -> None:
    wid = int(t.workspace_id)
    me = t.get("/me").json()
    me.pop("api_token", None)  # never persisted
    ws = t.get(f"/workspaces/{wid}").json()
    ws.pop("api_token", None)
    org = t.get(f"/organizations/{ws['organization_id']}").json()
    members = t.workspace_users()
    users = {u["id"]: u for u in t.users()}
    clients = t.get(f"/workspaces/{wid}/clients", status="both").json() or []
    projects = t.projects()
    tags = t.get(f"/workspaces/{wid}/tags").json() or []
    tasks_resp = t.get(f"/workspaces/{wid}/tasks", active="both", per_page=200).json()
    tasks = (tasks_resp.get("data") or []) if isinstance(tasks_resp, dict) else (tasks_resp or [])
    groups = t.get(f"/workspaces/{wid}/groups").json() or []
    project_users = t.get(f"/workspaces/{wid}/project_users").json() or []
    stamp = iso(now())

    store.put("organizations", {"id": org["id"], "name": org.get("name"), "at": stamp, "source": "toggl-import"})
    store.put("workspaces", {**without_hourly_rates(ws), "report_locked_at": None, "source": "toggl-import"})
    user_docs, wu_docs = [], []
    linked = get_owner_links(store, wid)
    for m in members:
        if m["uid"] in linked:
            continue
        u = users.get(m["uid"], {})
        user_docs.append({
            "id": m["uid"], "email": (m.get("email") or u.get("email") or "").lower(),
            "fullname": u.get("fullname") or m.get("name") or "", "timezone": m.get("timezone") or "UTC",
            "beginning_of_week": 1, "default_workspace_id": wid,
            "active": bool(m.get("active", True)) and not m.get("inactive"), "created_at": m.get("at"),
            "at": stamp, "toggl_user_id": m["uid"], "source": "toggl-import"})
        wu_docs.append({k: m.get(k) for k in ("id", "uid", "wid", "admin", "organization_admin", "workspace_admin",
                                               "active", "inactive", "group_ids", "working_hours_in_minutes",
                                               "email", "name", "timezone", "at")} | {"source": "toggl-import"})
    if me.get("id") in {d["id"] for d in user_docs}:  # token owner's own profile timezone is authoritative
        for d in user_docs:
            if d["id"] == me["id"]:
                d["timezone"] = me.get("timezone") or d["timezone"]
                d["beginning_of_week"] = me.get("beginning_of_week", 1)
    import_member_metadata(store, "users", user_docs, {"active", "email", "default_workspace_id"})
    import_member_metadata(store, "workspace_users", wu_docs, {
        "uid", "wid", "active", "inactive", "admin", "organization_admin", "workspace_admin", "group_ids", "email",
    })
    store.put_many("clients", [client_doc(c, wid) for c in clients])
    store.put_many("projects", [project_doc(p) for p in projects])
    store.put_many("tags", [{"id": g["id"], "workspace_id": g.get("workspace_id") or wid, "name": g["name"], "at": g.get("at"),
                             "deleted_at": g.get("deleted_at"), "source": "toggl-import"} for g in tags])
    store.put_many("tasks", [{"id": k["id"], "name": k["name"], "project_id": k.get("project_id"), "workspace_id": wid,
                              "user_id": k.get("user_id"), "estimated_seconds": k.get("estimated_seconds"),
                              "active": k.get("active", True), "at": k.get("at"), "source": "toggl-import"} for k in tasks])
    gdocs = []
    for g in groups:
        gid = g.get("group_id") or g.get("id")
        uids = [x.get("user_id") for x in (g.get("users") or []) if isinstance(x, dict)] or \
               [m["uid"] for m in members if gid in (m.get("group_ids") or [])]
        gdocs.append({"id": gid, "workspace_id": wid, "name": g.get("name"), "user_ids": uids, "at": g.get("at"),
                      "source": "toggl-import"})
    store.put_many("groups", gdocs)
    store.put_many("project_users", [{k: pu.get(k) for k in ("id", "project_id", "user_id", "workspace_id", "manager", "at")}
                                     | {"workspace_id": wid, "source": "toggl-import"} for pu in project_users])
    state["metadata_done"] = True
    state["requester"] = {"id": me["id"], "timezone": me.get("timezone")}
    state["counts"] = {"users": len(user_docs), "clients": len(clients), "projects": len(projects), "tags": len(tags),
                       "tasks": len(tasks), "groups": len(gdocs), "project_users": len(project_users)}
    log(f"metadata: {state['counts']}")
    save_state(state, store)


# ----------------------------------------------------------------------------- entries
def months_between(first: date, last: date):
    d = first.replace(day=1)
    while d <= last:
        nxt = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
        yield d, nxt - timedelta(days=1)
        d = nxt


def year_has_time(t, state, year: int) -> bool:
    key = str(year)
    if key not in state["years"]:
        s, e = f"{year}-01-01", f"{year}-12-31"
        res = t.summary({"start_date": s, "end_date": e, "grouping": "users"}).json()
        secs = sum(sg["seconds"] for g in res.get("groups", []) for sg in g.get("sub_groups", []))
        state["years"][key] = secs
    return state["years"][key] > 0


def plan_month(t, state, m_start: date, m_end: date) -> None:
    key = m_start.isoformat()[:7]
    if key in state["months"]:
        return
    res = t.summary({"start_date": m_start.isoformat(), "end_date": m_end.isoformat(),
                     "grouping": "users", "sub_grouping": "projects"}).json()
    per_user = {}
    for g in res.get("groups", []):
        per_user[str(g["id"])] = {str(sg["id"]): sg["seconds"] for sg in g.get("sub_groups", [])}
    state["months"][key] = {"start": m_start.isoformat(), "end": m_end.isoformat(), "summary": per_user}
    if per_user:
        state["units"].setdefault(key, {"done": False})


def to_doc(row: dict, te: dict, wid: int) -> dict:
    start = parse_dt(te["start"])
    at = parse_dt(te["at"]) if te.get("at") else start + timedelta(seconds=te["seconds"])
    return {
        "id": te["id"], "workspace_id": wid, "user_id": row["user_id"], "project_id": row.get("project_id"),
        "task_id": row.get("task_id"), "description": row.get("description") or "", "billable": bool(row.get("billable")),
        "tag_ids": row.get("tag_ids") or [], "start_ts": ts(start), "stop_ts": ts(start) + int(te["seconds"]),
        "duration": int(te["seconds"]), "running": False, "duronly": True, "created_with": "toggl-import",
        "at_ts": at.timestamp(), "created_ts": at.timestamp(), "deleted_ts": None, "source": "toggl-import",
        "toggl_id": te["id"], "toggl_username": row.get("username"), "toggl_tz_offset": te["start"][19:] or None,
    }


OFFSET_ZONES = {"+05:30": "Asia/Kolkata", "+05:45": "Asia/Kathmandu", "+06:00": "Asia/Dhaka", "+00:00": "UTC"}


def zone_for_offset(offset: str) -> str | None:
    """Best-effort IANA zone for a fixed UTC offset string like '+02:00'."""
    if offset in OFFSET_ZONES:
        return OFFSET_ZONES[offset]
    try:
        sign = 1 if offset[0] == "+" else -1
        h, m = int(offset[1:3]), int(offset[4:6])
    except (ValueError, IndexError):
        return None
    if m:
        return None
    return f"Etc/GMT{'-' if sign > 0 else '+'}{h}" if h else "UTC"


def infer_former_timezones(store) -> int:
    """Former members have no profile timezone; Toggl renders their entries with their own offset, which
    decides their report days. Use the most common recorded offset."""
    fixed = 0
    for u in store.list("users"):
        if not u.get("former_member") or u.get("timezone") not in (None, "", "UTC"):
            continue
        counts: dict = {}
        for te in store.list("time_entries", user_id=u["id"]):
            off = te.get("toggl_tz_offset")
            if off:
                counts[off] = counts.get(off, 0) + 1
        if counts:
            z = zone_for_offset(max(counts, key=counts.get))
            if z and z != "UTC":
                u["timezone"] = z
                store.put("users", u)
                fixed += 1
    return fixed


def _collect(rows, wid, docs, names):
    for row in rows:
        names.setdefault(row["user_id"], row.get("username"))
        for te in row.get("time_entries", []):
            docs[te["id"]] = to_doc(row, te, wid)


def pull_unit(t, store, state, month: str) -> int:
    """One month, one Reports v3 search per user that the month's summary lists.

    A workspace-wide search for 2026-09 under-reported 24 of 25 users (a known Reports v3
    limitation), while per-user searches matched the summary to within rounding, so only per-user
    queries are used."""
    m = state["months"][month]
    wid = int(t.workspace_id)
    docs, names = {}, {}
    expected = {int(u): sum(p.values()) for u, p in m["summary"].items() if u not in ("None", "null")}
    for uid in sorted(expected):
        _collect(t.search_all({"start_date": m["start"], "end_date": m["end"], "user_ids": [uid]}), wid, docs, names)
    links = get_owner_links(store, wid)
    store.put_many("time_entries", [link_import_owner(store, doc, links) for doc in docs.values()])
    for uid, name in names.items():
        ensure_user(store, uid, name, wid)
    per_user = {}
    for d in docs.values():
        per_user[d["user_id"]] = per_user.get(d["user_id"], 0) + d["duration"]
    mismatched = {str(u): [per_user.get(u, 0), s] for u, s in expected.items() if per_user.get(u, 0) != s}
    state["units"][month] = {"done": True, "entries": len(docs), "seconds": sum(per_user.values()),
                             "summary_seconds": sum(expected.values()), "users": len(expected),
                             "mismatched_users": mismatched, "at": iso(now())}
    return len(docs)


def ensure_user(store, uid: int, username: str | None, wid: int) -> None:
    """People who left the workspace still own history: create inactive user + membership rows."""
    if store.get("users", uid):
        return
    stamp = iso(now())
    store.put("users", {"id": uid, "email": "", "fullname": username or str(uid), "timezone": "UTC", "beginning_of_week": 1,
                        "default_workspace_id": wid, "active": False, "created_at": stamp, "at": stamp,
                        "toggl_user_id": uid, "source": "toggl-import", "former_member": True})
    store.put("workspace_users", {"id": 9_000_000_000 + uid, "wid": wid, "uid": uid, "admin": False, "active": False,
                                  "inactive": True, "group_ids": [], "at": stamp,
                                  "name": username, "source": "toggl-import", "former_member": True})


def migrate_entries(t, store, state, until: date | None = None) -> None:
    until = until or date.today()
    for year in range(FIRST_YEAR, until.year + 1):
        if not year_has_time(t, state, year):
            continue
        for m_start, m_end in months_between(date(year, 1, 1), min(date(year, 12, 31), until)):
            plan_month(t, state, m_start, m_end)
            save_state(state, store)
    pending = sorted((k for k, v in state["units"].items() if not v.get("done")), reverse=True)  # newest first: parity months land early
    log(f"{len(pending)} months to pull ({len(state['units'])} total); quota remaining={t.remaining}")
    for i, key in enumerate(pending, 1):
        n = pull_unit(t, store, state, key)
        save_state(state, store)
        u = state["units"][key]
        log(f"{i}/{len(pending)} {key}: {n} entries, users={u['users']} "
            f"mismatched={len(u['mismatched_users'])}; requests={t.requests_made} remaining={t.remaining}")
    log(f"former-member timezones inferred: {infer_former_timezones(store)}")




def main(argv=None):
    ap = argparse.ArgumentParser()
    commands = ["metadata", "entries", "all", "status"]
    ap.add_argument("--reserve", type=int, default=40)
    ap.add_argument("command", choices=commands)
    args = ap.parse_args(argv)
    state = load_state()
    if args.command == "status":
        done = [u for u in state["units"].values() if u.get("done")]
        print(json.dumps({"metadata_done": state["metadata_done"], "months_planned": len(state["months"]),
                          "units_done": len(done), "units_total": len(state["units"]),
                          "entries_written": sum(u.get("entries", 0) for u in done), "counts": state.get("counts")}, indent=1))
        return
    t = from_env(reserve=args.reserve, log=log)
    store = get_store()
    if args.command in ("metadata", "all") or (args.command == "entries" and not state["metadata_done"]):
        migrate_metadata(t, store, state)
    if args.command in ("entries", "all"):
        migrate_entries(t, store, state)
    log(f"done; requests this run: {t.requests_made}")


if __name__ == "__main__":
    main()
