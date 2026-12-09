"""Link an imported owner to their existing active Time Tracker account.

Dry run by default. Deploy link-aware imports before applying the change.
The source and destination must have the same verified workspace email.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter

from migrate import get_store, iso, now
from app import domain
from app.privacy import RATE_KEYS
from app.store import NEW_ID_BASE
from toggl_owners import get_owner_links, link_import_owner
from toggl_source import from_env


def plan_link(toggl, store, source_id: int, target_id: int) -> tuple[dict, list[tuple[dict, dict]], dict]:
    wid = int(toggl.workspace_id)
    if not 0 < source_id < NEW_ID_BASE <= target_id:
        raise ValueError("Expected an imported source and native destination account")

    shadow = store.get("users", source_id)
    target = store.get("users", target_id)
    if (not shadow or not shadow.get("former_member") or shadow.get("active")
            or shadow.get("toggl_user_id") != source_id or not target):
        raise ValueError("Expected an inactive imported owner and an existing native account")
    domain.require_member(store, wid, target)
    shadow_member = domain.membership(store, wid, source_id)
    if not shadow_member or (shadow_member.get("active", True) and not shadow_member.get("inactive")):
        raise ValueError("Expected an inactive source membership")

    email = (target.get("email") or "").strip().casefold()
    source_members = [m for m in toggl.workspace_users() if (m.get("email") or "").strip().casefold() == email]
    local_ids = {u["id"] for u in store.list("users")
                 if email in {e.strip().casefold() for e in (u.get("email") or "", *(u.get("alt_emails") or []))}}
    if not email or [m["uid"] for m in source_members] != [source_id] or local_ids != {target_id}:
        raise ValueError("The exact workspace email does not uniquely identify both accounts")

    links = get_owner_links(store, wid)
    if (source_id in links and links[source_id] != target_id) or any(
            s != source_id and t == target_id for s, t in links.items()):
        raise ValueError("Existing owner link conflicts with the requested endpoints")

    changes = []
    projects = Counter()
    for before in store.list("time_entries", user_id=source_id, workspace_id=wid):
        if before.get("source") != "toggl-import" or before.get("toggl_id") != before["id"] or before.get("running"):
            raise ValueError(f"Unexpected non-imported or unfinished source entry {before['id']}")
        if RATE_KEYS & before.keys():
            raise ValueError(f"Unexpected rate fields on source entry {before['id']}")
        after = link_import_owner(store, before, {source_id: target_id})
        if after["user_id"] != target_id:
            raise ValueError(f"Target cannot access project for entry {before['id']}")
        projects[before.get("project_id")] += 1
        changes.append((before, after))

    already_linked = [e for e in store.list("time_entries", user_id=target_id, workspace_id=wid)
                      if e.get("source") == "toggl-import" and e.get("toggl_owner_id") == source_id]
    mapping = {"id": f"{wid}-{source_id}", "workspace_id": wid, "source_user_id": source_id, "target_user_id": target_id}
    rows = [before for before, _ in changes] + already_linked
    report = {**mapping, "pending": len(changes), "already_linked": len(already_linked),
              "completed_seconds": sum(e["duration"] for e in rows if not e.get("deleted_ts")),
              "deleted_entries": sum(bool(e.get("deleted_ts")) for e in rows),
              "pending_projects": [{"project_id": pid, "entries": n} for pid, n in projects.items()]}
    return mapping, changes, report


def apply_link(store, mapping, changes) -> dict:
    record = {**mapping, "verified_at": iso(now())}
    if not store.put_if("toggl_owner_links", record, lambda existing: existing is None):
        existing = store.get("toggl_owner_links", mapping["id"]) or {}
        if any(existing.get(key) != value for key, value in mapping.items()):
            raise RuntimeError("Owner link changed while preparing the migration")
    written = 0
    for before, after in changes:
        if link_import_owner(store, before, {before["user_id"]: after["user_id"]}) != after:
            raise RuntimeError(f"Project access changed while linking entry {before['id']}")
        written += store.put_if("time_entries", after, lambda existing: existing == before)
    verified = sum(store.get("time_entries", after["id"]) == after for _, after in changes)
    if verified != len(changes):
        raise RuntimeError(f"Verified {verified} of {len(changes)} entries. Re-run the dry run for any concurrent changes.")
    return {"written": written, "verified": verified}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_user_id", type=int)
    parser.add_argument("target_user_id", type=int)
    parser.add_argument("--apply-expected", type=int, metavar="TOTAL_ENTRIES",
                        help="apply to the exact total count from the dry run")
    args = parser.parse_args()
    store = get_store()
    mapping, changes, report = plan_link(from_env(), store, args.source_user_id, args.target_user_id)
    if args.apply_expected is not None:
        if args.apply_expected <= 0 or args.apply_expected != report["pending"] + report["already_linked"]:
            parser.error("current entry count differs from --apply-expected")
        report["result"] = apply_link(store, mapping, changes)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
