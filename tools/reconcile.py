"""Reconcile migrated history: per user x project x month seconds, Toggl vs Time Tracker.

    .venv/bin/python tools/reconcile.py [--tt-url URL] [--tt-token-file FILE] [--refresh-months 2026-09,2026-10]
    .venv/bin/python tools/reconcile.py --live-window 2026-11-01 2026-11-26

Toggl side: the Reports v3 summary (grouping users, sub_grouping projects) captured for every month by
tools/migrate.py (no extra Toggl requests). --refresh-months re-reads those months from Toggl first
(read-only), e.g. after edits made in Toggl since the export.
Time Tracker side: the same summary request against the Time Tracker API.
Writes reports/reconciliation.json (ids and numbers only, no names) and prints the totals.

`--live-window` reads current Toggl detail and imported Time Tracker records directly, including
recent dates absent from the initial export. It prints aggregate differences without writing
records, files, or migration state. Native Time Tracker entries are counted separately.
`--write-missing` inserts completed source entries whose IDs are absent and whose owners and
references already exist. It leaves existing entries, memberships, metadata and migration state alone.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "backend"))


def reconcile_live_window(toggl, store, start: date, end: date) -> dict:
    report, _ = plan_live_window(toggl, store, start, end)
    return report


def plan_live_window(toggl, store, start: date, end: date, *, user_ids: set[int] | None = None) -> tuple[dict, list[dict]]:
    from migrate import to_doc
    from app.timeutil import local_date
    from toggl_owners import get_owner_links, link_import_owner, source_owner

    wid = int(toggl.workspace_id)
    bounds = timedelta(hours=14)
    first = datetime.combine(start, datetime.min.time(), timezone.utc) - bounds
    last = datetime.combine(end + timedelta(days=1), datetime.min.time(), timezone.utc) + bounds
    entries = store.range("time_entries", "start_ts", first.timestamp(), last.timestamp(), workspace_id=wid)
    timezones = {u["id"]: u.get("timezone") or "UTC" for u in store.list("users")}

    def entry_day(entry):
        offset = entry.get("toggl_tz_offset")
        if offset:
            try:
                offset_zone = datetime.fromisoformat(f"2000-01-01T00:00:00{offset}").tzinfo
            except ValueError:
                offset_zone = None
            if offset_zone is not None:
                return datetime.fromtimestamp(entry["start_ts"], offset_zone).date()
        return local_date(entry["start_ts"], timezones.get(entry["user_id"], "UTC"))

    active = [e for e in entries if not e.get("deleted_ts") and (user_ids is None or source_owner(e) in user_ids)]
    imported = {e["id"]: e for e in active if e.get("source") == "toggl-import"}
    held = {entry_id for entry_id, e in imported.items() if start <= entry_day(e) <= end}
    native = [e for e in active if e.get("source") != "toggl-import" and start <= entry_day(e) <= end]
    window = {"start_date": start.isoformat(), "end_date": end.isoformat()}
    users = user_ids
    if users is None:
        summary = toggl.summary({**window, "grouping": "users"}).json().get("groups", [])
        users = {g["id"] for g in summary if g.get("id")} | {source_owner(imported[i]) for i in held}
    links = get_owner_links(store, wid)
    source = {}
    for uid in sorted(users):
        for row in toggl.search_all({**window, "user_ids": [uid]}):
            if row.get("user_id") != uid:
                raise ValueError(f"Toggl source detail returned a different owner for user {uid}")
            for entry in row.get("time_entries", []):
                doc = link_import_owner(store, to_doc(row, entry, wid), links)
                if doc["id"] in source and source[doc["id"]] != doc:
                    raise ValueError(f"Toggl source detail returned conflicting rows for entry {doc['id']}")
                source[doc["id"]] = doc

    # An edited start can move the source entry into this window while its old
    # imported copy is still outside the padded range.
    existing = {e["id"]: e for e in entries}
    for entry_id in source.keys() - existing.keys():
        if entry := store.get("time_entries", entry_id):
            existing[entry_id] = entry
    for entry_id in (source.keys() - imported.keys()) & existing.keys():
        entry = existing[entry_id]
        if (entry and entry.get("workspace_id") == wid and entry.get("source") == "toggl-import"
                and not entry.get("deleted_ts")):
            imported[entry_id] = entry

    common = source.keys() & imported.keys()
    source_only = source.keys() - common
    imported_only = held - source.keys()
    fields = ("user_id", "project_id", "task_id", "description", "billable", "start_ts", "stop_ts", "duration")
    field_diffs = Counter()
    changed = set()
    for entry_id in common:
        a, b = source[entry_id], imported[entry_id]
        differences = [field for field in fields if a[field] != b.get(field)]
        if sorted(a["tag_ids"]) != sorted(b.get("tag_ids") or []):
            differences.append("tag_ids")
        field_diffs.update(differences)
        if differences:
            changed.add(entry_id)

    members = defaultdict(Counter)
    for e in source.values():
        members[e["user_id"]].update(source_entries=1, source_seconds=e["duration"])
    for entry_id in common | imported_only:
        e = imported[entry_id]
        members[e["user_id"]].update(imported_entries=1, imported_seconds=e["duration"])
    for ids, rows, field in ((source_only, source, "source_only_entries"),
                             (imported_only, imported, "imported_only_entries"),
                             (changed, source, "changed_entries")):
        for entry_id in ids:
            members[rows[entry_id]["user_id"]][field] += 1
    for e in native:
        if e.get("running"):
            members[e["user_id"]]["native_running_entries"] += 1
        else:
            members[e["user_id"]].update(native_completed_entries=1, native_completed_seconds=e["duration"])

    missing, blocked = plan_missing_entries(store, wid, [source[i] for i in sorted(source_only)], existing)
    return {
        "window": window,
        "last_sync": store.get("migration_state", "toggl_sync_last"),
        "source_entries": len(source),
        "source_seconds": sum(e["duration"] for e in source.values()),
        "imported_entries": len(common) + len(imported_only),
        "imported_seconds": sum(imported[i]["duration"] for i in common | imported_only),
        "matching_entries": len(common) - len(changed),
        "source_only_entries": len(source_only),
        "imported_only_entries": len(imported_only),
        "changed_entries": len(changed),
        "field_differences": dict(sorted(field_diffs.items())),
        "native_completed_entries": sum(not e.get("running") for e in native),
        "native_completed_seconds": sum(e["duration"] for e in native if not e.get("running")),
        "native_running_entries": sum(bool(e.get("running")) for e in native),
        "members": {uid: dict(counts) for uid, counts in sorted(members.items())},
        "missing_plan": {"entries": len(missing), "seconds": sum(e["duration"] for e in missing),
                         "by_user": dict(sorted(Counter(e["user_id"] for e in missing).items())),
                         "blocked": dict(sorted(blocked.items()))},
        "toggl_requests": toggl.requests_made,
    }, missing


def plan_missing_entries(store, wid: int, source: list[dict], existing: dict) -> tuple[list[dict], Counter]:
    members = {m["uid"] for m in store.list("workspace_users", wid=wid)}
    accepted, blocked = [], Counter()
    for doc in source:
        if doc["id"] in existing:
            reason = "id_already_exists"
        elif doc["user_id"] not in members or not store.get("users", doc["user_id"]):
            reason = "missing_owner"
        elif doc["duration"] < 0 or doc["running"]:
            reason = "unfinished_entry"
        elif any(not (ref := store.get(kind, key)) or ref.get("workspace_id") != wid
                 for kind, keys in (("projects", [doc["project_id"]]), ("tasks", [doc["task_id"]]),
                                    ("tags", doc["tag_ids"])) for key in keys if key):
            reason = "missing_reference"
        else:
            accepted.append(doc)
            continue
        blocked[reason] += 1
    return accepted, blocked


def write_missing_entries(store, entries: list[dict]) -> dict:
    added = []
    for doc in entries:
        if store.put_if("time_entries", doc, lambda current: current is None):
            added.append(doc)
    verified = sum(store.get("time_entries", doc["id"]) == doc for doc in added)
    if verified != len(added):
        raise RuntimeError(f"Read-back matched {verified} of {len(added)} inserted entries")
    return {"inserted": len(added), "verified": verified, "skipped_existing": len(entries) - len(added)}


def main():
    ap = argparse.ArgumentParser()
    from app import organization

    tokens = sorted((ROOT / "tools/state").glob("*.jobs.token"))
    ap.add_argument("--tt-url", default=organization.value("apiBaseURL"), help="default: apiBaseURL")
    ap.add_argument("--tt-token-file", default=str(tokens[0]) if len(tokens) == 1 else None,
                    help="Time Tracker API token file (default: the only tools/state/*.jobs.token from issue_token.py)")
    ap.add_argument("--workspace", type=int, default=organization.value("toggl.workspaceId"),
                    help="imported workspace id (default: toggl.workspaceId)")
    ap.add_argument("--refresh-months", default="")
    ap.add_argument("--live-window", nargs=2, type=date.fromisoformat, metavar=("START", "END"),
                    help="compare a source date range against imported entries without writing any state")
    ap.add_argument("--write-missing", action="store_true", help="insert only absent source entry IDs from --live-window")
    args = ap.parse_args()
    if args.write_missing and not args.live_window:
        ap.error("--write-missing requires --live-window")
    if args.live_window:
        start, end = args.live_window
        if start > end or args.refresh_months:
            ap.error("--live-window requires START <= END and cannot be combined with --refresh-months")
        from migrate import get_store
        from toggl_source import from_env

        store = get_store()
        report, missing = plan_live_window(from_env(), store, start, end)
        if args.write_missing:
            report["repair"] = write_missing_entries(store, missing)
        print(json.dumps(report, indent=2))
        return
    if not (args.tt_url and args.tt_token_file and args.workspace):
        ap.error("--tt-url, --tt-token-file and --workspace are required (or set them in the organization configuration)")
    state = json.loads((ROOT / "tools/state/migration_state.json").read_text())
    auth = (Path(args.tt_token_file).read_text().strip(), "api_token")
    if args.refresh_months:
        from toggl_source import from_env
        t = from_env()
        for key in args.refresh_months.split(","):
            m = state["months"][key]
            res = t.summary({"start_date": m["start"], "end_date": m["end"], "grouping": "users", "sub_grouping": "projects"}).json()
            m["summary"] = {str(g["id"]): {str(s["id"]): s["seconds"] for s in g["sub_groups"]} for g in res.get("groups", [])}
    out = {"months": [], "totals": {}}
    pairs_total = pairs_exact = pairs_within_60s = 0
    secs_toggl = secs_tt = 0
    done = [k for k in sorted(state["months"]) if state["units"].get(k, {}).get("done") or not state["months"][k]["summary"]]
    out["pending_months"] = [k for k in sorted(state["months"]) if k not in done]
    for key in done:
        m = state["months"][key]
        r = requests.post(f"{args.tt_url}/reports/api/v3/workspace/{args.workspace}/summary/time_entries", auth=auth, timeout=120,
                          json={"start_date": m["start"], "end_date": m["end"], "grouping": "users", "sub_grouping": "projects"})
        r.raise_for_status()
        tt = {str(g["id"]): {str(s["id"]): s["seconds"] for s in g["sub_groups"]} for g in r.json()["groups"]}
        toggl = m["summary"]
        keys = {(u, p) for u, ps in toggl.items() for p in ps} | {(u, p) for u, ps in tt.items() for p in ps}
        diffs = []
        for u, p in sorted(keys):
            a = toggl.get(u, {}).get(p, 0)
            b = tt.get(u, {}).get(p, 0)
            if a != b:
                diffs.append({"user_id": u, "project_id": p, "toggl_seconds": a, "timetracker_seconds": b, "diff": b - a})
        mt = sum(sum(ps.values()) for ps in toggl.values())
        mx = sum(sum(ps.values()) for ps in tt.values())
        secs_toggl += mt
        secs_tt += mx
        pairs_total += len(keys)
        pairs_exact += len(keys) - len(diffs)
        pairs_within_60s += len(keys) - sum(1 for d in diffs if abs(d["diff"]) > 60)
        out["months"].append({"month": key, "users": len(toggl), "pairs": len(keys), "pairs_differing": len(diffs),
                              "toggl_hours": round(mt / 3600, 2), "timetracker_hours": round(mx / 3600, 2),
                              "diff_seconds": mx - mt, "max_abs_pair_diff_seconds": max((abs(d["diff"]) for d in diffs), default=0),
                              "diffs": diffs})
    out["totals"] = {"months": len(out["months"]), "months_pending": len(out["pending_months"]), "user_project_month_pairs": pairs_total, "pairs_exact": pairs_exact,
                     "pairs_within_60s": pairs_within_60s, "toggl_hours": round(secs_toggl / 3600, 2),
                     "timetracker_hours": round(secs_tt / 3600, 2), "diff_seconds": secs_tt - secs_toggl}
    (ROOT / "reports").mkdir(exist_ok=True)
    (ROOT / "reports/reconciliation.json").write_text(json.dumps(out, indent=1))
    print(json.dumps(out["totals"], indent=1))
    worst = sorted(out["months"], key=lambda x: -abs(x["diff_seconds"]))[:5]
    print("largest monthly differences:", [(w["month"], w["diff_seconds"], w["pairs_differing"]) for w in worst])


if __name__ == "__main__":
    main()
