#!/usr/bin/env python3
"""Seeds the local demo backend (TT_STORE=memory TT_SEED=demo) with a week of entries for screenshots.
Usage: scripts/seed-demo.py [base_url]   (default http://localhost:8812)"""
import base64, json, sys, urllib.request
from datetime import datetime, timedelta, timezone

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8812"
TOKEN = "demo-member-token-000000000000000"
AUTH = "Basic " + base64.b64encode(f"{TOKEN}:api_token".encode()).decode()

def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": AUTH, "Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        data = r.read()
        return json.loads(data) if data else None

me = call("GET", "/api/v9/me")
wid = me["default_workspace_id"]
projects = call("GET", "/api/v9/me/projects")
pid = [p["id"] for p in projects]
now = datetime.now(timezone.utc).replace(microsecond=0)
today9 = now.replace(hour=7, minute=0, second=0)
plan = [  # (days ago, start hour, minutes, description, project index, billable)
    (0, 1, 50, "Sprint planning", 0, True), (0, 3, 100, "Onboarding flow redesign", 1, True),
    (1, 7, 240, "Paywall experiment setup", 1, True), (1, 12, 120, "Weekly report", 0, False),
    (2, 8, 300, "Creative review", 0, True), (3, 8, 180, "Client call and notes", 0, True), (3, 12, 150, "QA pass", 1, False),
    (4, 8, 270, "Analytics dashboard", 1, True), (5, 9, 60, "Team sync", 0, False),
]
for days, hour, mins, desc, pi, bill in plan:
    start = (now - timedelta(days=days)).replace(hour=hour, minute=0, second=0)
    if days == 0 and start + timedelta(minutes=mins) > now: continue
    call("POST", f"/api/v9/workspaces/{wid}/time_entries", {
        "workspace_id": wid, "description": desc, "project_id": pid[pi % len(pid)], "billable": bill,
        "start": start.isoformat().replace("+00:00", "Z"), "stop": (start + timedelta(minutes=mins)).isoformat().replace("+00:00", "Z"),
        "duration": mins * 60, "created_with": "seed"})
print("seeded; projects:", [p["name"] for p in projects])
