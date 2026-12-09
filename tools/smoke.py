"""Smoke-test a deployed Time Tracker API with a token read from a file (never printed).

    .venv/bin/python tools/smoke.py https://timetracker-api-....run.app tools/state/<email>.jobs.token
"""
import sys
import time

import requests

base, token_file = sys.argv[1].rstrip("/"), sys.argv[2]
auth = (open(token_file).read().strip(), "api_token")
# The token owner's default workspace (pass a third argument to check another one).
WID = int(sys.argv[3]) if len(sys.argv) > 3 else requests.get(f"{base}/api/v9/me", auth=auth, timeout=30).json()["default_workspace_id"]
checks = []


def check(name, fn):
    t0 = time.time()
    try:
        ok, detail = fn()
    except Exception as exc:  # noqa: BLE001
        ok, detail = False, repr(exc)[:200]
    checks.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name} ({time.time() - t0:.2f}s) {detail}")


def health():
    r = requests.get(f"{base}/tt/health", timeout=30)
    return r.status_code == 200 and r.json().get("store") == "firestore", r.text[:80]


def me():
    r = requests.get(f"{base}/api/v9/me", auth=auth, timeout=30)
    d = r.json()
    return r.status_code == 200 and d.get("api_token") is None and bool(d.get("timezone")), f"user {d.get('id')} tz {d.get('timezone')}"


def denied():
    r = requests.get(f"{base}/api/v9/me", auth=("not-a-token", "api_token"), timeout=30)
    return r.status_code == 403 and isinstance(r.json(), str), str(r.status_code)


def projects():
    r = requests.get(f"{base}/api/v9/workspaces/{WID}/projects", params={"active": "both", "per_page": 200, "page": 1},
                     auth=auth, timeout=30)
    return r.status_code == 200 and len(r.json()) > 0, f"{len(r.json())} projects on page 1"


def summary():
    r = requests.post(f"{base}/reports/api/v3/workspace/{WID}/summary/time_entries", auth=auth, timeout=60,
                      json={"start_date": "2026-09-01", "end_date": "2026-09-30", "grouping": "projects", "sub_grouping": "users"})
    secs = sum(s["seconds"] for g in r.json()["groups"] for s in g["sub_groups"])
    return r.status_code == 200, f"Sept 2026 total {secs / 3600:.1f} h"


def search_paging():
    r = requests.post(f"{base}/reports/api/v3/workspace/{WID}/search/time_entries", auth=auth, timeout=60,
                      json={"start_date": "2026-09-14", "end_date": "2026-09-20", "page_size": 50})
    return r.status_code == 200 and ("X-Next-Id" in r.headers) == (len(r.json()) == 50), f"{len(r.json())} rows, next={r.headers.get('X-Next-Row-Number')}"


def v2():
    r = requests.get(f"{base}/reports/api/v2/details", auth=auth, timeout=60,
                     params={"workspace_id": WID, "since": "2026-09-15", "until": "2026-09-15", "page": 1})
    return r.status_code == 200 and r.json()["per_page"] == 50, f"total_count {r.json().get('total_count')}"


for name, fn in [("health", health), ("me", me), ("bad token denied", denied), ("projects", projects),
                 ("summary", summary), ("search paging", search_paging), ("v2 details", v2)]:
    check(name, fn)
sys.exit(0 if all(checks) else 1)
