"""Explicit workspace owner links for Toggl entry imports."""
from __future__ import annotations

from app import domain


def source_owner(entry: dict) -> int:
    return entry.get("toggl_owner_id", entry["user_id"])


def get_owner_links(store, wid: int) -> dict[int, int]:
    return {link["source_user_id"]: link["target_user_id"]
            for link in store.list("toggl_owner_links", workspace_id=wid)}


def link_import_owner(store, entry: dict, links: dict[int, int]) -> dict:
    owner = source_owner(entry)
    target = links.get(owner)
    if target is None:
        return entry
    wid = entry["workspace_id"]
    if pid := entry.get("project_id"):
        project = store.get("projects", pid)
        if not project or project.get("workspace_id") != wid:
            return entry
        if project.get("is_private"):
            actor = store.get("users", target)
            if not actor:
                return entry
            try:
                allowed = domain.visible_project_ids(store, wid, actor)
            except domain.ApiError:
                return entry
            if allowed is not None and pid not in allowed:
                return entry
    return {**entry, "user_id": target, "toggl_owner_id": owner}
