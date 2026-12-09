"""Read-only, quota-aware client for the real Toggl Track API.

Used by the recorder, the history exporter, reconciliation and the parity
harness. It never issues a mutating request: only GET calls and the Reports
POST endpoints (which are read-only queries) are allowed.

Quota: Toggl reports the remaining hourly budget in X-Toggl-Quota-Remaining
and the seconds until reset in X-Toggl-Quota-Resets-In, and answers 402/429
once the budget is spent. The same token also serves production jobs, so this
client keeps a reserve (default 40 requests) and sleeps until the reset rather
than spending the last requests of the hour.
"""
from __future__ import annotations

import os
import time
from dataclasses import dataclass, field
from typing import Callable

import requests
from dotenv import dotenv_values

V9 = "https://api.track.toggl.com/api/v9"
REPORTS_V3 = "https://api.track.toggl.com/reports/api/v3"
REPORTS_V2 = "https://api.track.toggl.com/reports/api/v2"

READ_ONLY_POST_SUFFIXES = ("/summary/time_entries", "/search/time_entries", "/weekly/time_entries")


def load_credentials(env_file: str | None = None) -> tuple[str, str]:
    """Token and workspace id from the environment, a dotenv file (TOGGL_ENV_FILE) or the
    organization configuration (toggl.workspaceId). Never printed."""
    token = os.environ.get("TOGGL_API_TOKEN")
    wid = os.environ.get("TOGGL_WORKSPACE_ID")
    if not token:
        path = env_file or os.environ.get("TOGGL_ENV_FILE", "")
        vals = dotenv_values(path) if path and os.path.exists(path) else {}
        token = vals.get("TOGGL_API_TOKEN")
        wid = wid or vals.get("TOGGL_WORKSPACE_ID")
    if not token:
        raise SystemExit("TOGGL_API_TOKEN is not set")
    wid = wid or _organization_toggl_workspace()
    if not wid:
        raise SystemExit("TOGGL_WORKSPACE_ID is not set (or toggl.workspaceId in the organization configuration)")
    return token, str(wid)


def _organization_toggl_workspace() -> str | None:
    try:
        from app import organization  # backend/ is on sys.path for the tools and in the jobs image
    except ImportError:
        return None
    value = organization.value("toggl.workspaceId")
    return str(value) if value else None


@dataclass
class TogglSource:
    token: str
    workspace_id: str
    reserve: int = 40
    max_wait: int = 3700
    sleep: Callable[[float], None] = time.sleep
    log: Callable[[str], None] = print
    session: requests.Session = field(default_factory=requests.Session)
    requests_made: int = 0
    remaining: int | None = None
    resets_in: int | None = None

    def _respect_budget(self) -> None:
        if self.remaining is not None and self.remaining <= self.reserve and self.resets_in is not None:
            wait = self.resets_in + 5
            self.log(f"quota reserve reached (remaining={self.remaining}); sleeping {wait}s until reset")
            self.sleep(wait)
            self.remaining = None

    def request(self, method: str, url: str, *, params=None, json=None) -> requests.Response:
        method = method.upper()
        if method != "GET" and not (method == "POST" and url.endswith(READ_ONLY_POST_SUFFIXES)):
            raise PermissionError(f"refusing non-read-only Toggl call: {method} {url}")
        for attempt in range(6):
            self._respect_budget()
            resp = self.session.request(method, url, params=params, json=json,
                                        auth=(self.token, "api_token"), timeout=90)
            self.requests_made += 1
            rem = resp.headers.get("X-Toggl-Quota-Remaining")
            rst = resp.headers.get("X-Toggl-Quota-Resets-In")
            self.remaining = int(rem) if rem and rem.isdigit() else self.remaining
            self.resets_in = int(rst) if rst and rst.isdigit() else self.resets_in
            if resp.status_code in (402, 429):
                wait = int(resp.headers.get("X-Toggl-Quota-Resets-In") or 60) + 5
                if wait > self.max_wait:
                    resp.raise_for_status()
                self.log(f"Toggl {resp.status_code}: quota exhausted, waiting {wait}s")
                self.sleep(wait)
                self.remaining = None
                continue
            if resp.status_code >= 500:
                self.log(f"Toggl {resp.status_code}; retry {attempt + 1}")
                self.sleep(5 * (attempt + 1))
                continue
            resp.raise_for_status()
            return resp
        resp.raise_for_status()
        return resp

    # --- convenience wrappers -------------------------------------------------
    def get(self, path: str, **params) -> requests.Response:
        return self.request("GET", f"{V9}{path}", params=params or None)

    def projects(self) -> list[dict]:
        out, page = [], 1
        while True:
            batch = self.get(f"/workspaces/{self.workspace_id}/projects", active="both", per_page=200, page=page).json()
            out.extend(batch or [])
            if not batch or len(batch) < 200:
                return out
            page += 1

    def workspace_users(self) -> list[dict]:
        return self.get(f"/workspaces/{self.workspace_id}/workspace_users").json()

    def users(self) -> list[dict]:
        return self.get(f"/workspaces/{self.workspace_id}/users").json()

    def search(self, body: dict) -> requests.Response:
        return self.request("POST", f"{REPORTS_V3}/workspace/{self.workspace_id}/search/time_entries", json=body)

    def summary(self, body: dict) -> requests.Response:
        return self.request("POST", f"{REPORTS_V3}/workspace/{self.workspace_id}/summary/time_entries", json=body)

    def search_all(self, body: dict) -> list[dict]:
        """Read every page using Toggl's row cursor."""
        rows, body = [], {"page_size": 1000, **body}
        while True:
            resp = self.search(body)
            page = resp.json()
            if not isinstance(page, list):
                raise ValueError("Toggl reports search did not return a list")
            first = int(body.get("first_row_number") or 1)
            if not page and first > 1:
                raise ValueError("Toggl reports cursor continued to an empty page")
            if any(row.get("row_number") != first + i for i, row in enumerate(page)):
                raise ValueError("Toggl reports cursor skipped or repeated rows")
            rows.extend(page)
            next_row = resp.headers.get("X-Next-Row-Number")
            if next_row is None and not resp.headers.get("X-Next-Id"):
                return rows
            try:
                row_number = int(next_row or "")
            except ValueError as exc:
                raise ValueError("Toggl reports cursor is missing or invalid") from exc
            if not page or row_number != first + len(page):
                raise ValueError("Toggl reports cursor did not advance to the next row")
            # Supplying the entry ID as well can make Toggl skip rows.
            body.pop("first_id", None)
            body["first_row_number"] = row_number

    def seconds_by_email(self, start: str, end: str, members: list[dict] | None = None) -> dict[str, int]:
        """Seconds per member email via per-user queries, deduplicated by entry id."""
        result: dict[str, int] = {}
        for m in members if members is not None else self.workspace_users():
            seen, total = set(), 0
            for row in self.search_all({"start_date": start, "end_date": end, "user_ids": [m["uid"]]}):
                for te in row.get("time_entries", []):
                    if te["id"] not in seen:
                        seen.add(te["id"])
                        total += te.get("seconds", 0)
            if total:
                key = (m.get("email") or m.get("name") or str(m["uid"])).lower()
                result[key] = result.get(key, 0) + total
        return result


def from_env(**kw) -> TogglSource:
    token, wid = load_credentials()
    return TogglSource(token=token, workspace_id=wid, **kw)
