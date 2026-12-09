"""Phase 2: insights (fake Claude client), Google Calendar (fake HTTP), email gates, scheduled-report email."""
import base64
import json
import os
from types import SimpleNamespace

import pytest

from app import calendar_google, insights, mailer
from app.seed import WID

W = f"/api/v9/workspaces/{WID}"


# ----------------------------------------------------------------------------- fake Claude client
class FakeClaude:
    """Scripted responses; records every request so tests can assert model choice and role gating."""

    def __init__(self, script):
        self.script, self.calls = list(script), []
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self._create))
        self.messages = SimpleNamespace(create=self._create)

    def _create(self, **kw):
        self.calls.append(kw)
        return self.script.pop(0)


def text_resp(t):
    return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=t)])


def tool_resp(name, args, id_="tu_1"):
    return SimpleNamespace(stop_reason="tool_use", content=[SimpleNamespace(type="tool_use", id=id_, name=name, input=args)])


@pytest.fixture
def claude(monkeypatch):
    holder = {}

    def install(script):
        holder["c"] = FakeClaude(script)
        monkeypatch.setattr(insights, "_client_factory", lambda: holder["c"])
        return holder["c"]
    return install


def test_ask_runs_tools_as_requester_member_sees_only_own(client, member, claude):
    fake = claude([tool_resp("summary_report", {"start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "users",
                                                "sub_grouping": "none", "project_ids": [], "user_ids": [], "description": ""}),
                   text_resp("You tracked 20.0 h last week.")])
    r = client.post(f"/tt/v1/workspaces/{WID}/insights/ask", headers=member, json={"question": "How much did the team track?"}).json()
    assert r["answer"] == "You tracked 20.0 h last week." and r["scope"] == "own" and r["model"] == "claude-opus-5-5"
    first, second = fake.calls
    assert first["model"] == "claude-opus-5-5" and first["fallbacks"] == "default" and first["thinking"] == {"type": "adaptive"}
    assert "only return the asker's own time" in first["system"]
    tool_result = json.loads(second["messages"][-1]["content"][0]["content"])
    users = {g["id"] for g in tool_result["groups"]}
    assert users == {13100001}  # the member's own id only, never teammates


def test_ask_admin_sees_workspace(client, admin, claude):
    fake = claude([tool_resp("summary_report", {"start_date": "2026-09-14", "end_date": "2026-09-20", "grouping": "users",
                                                "sub_grouping": "none", "project_ids": [], "user_ids": [], "description": ""}),
                   text_resp("50.0 h")])
    r = client.post(f"/tt/v1/workspaces/{WID}/insights/ask", headers=admin, json={"question": "Team total?"}).json()
    assert r["scope"] == "workspace"
    groups = json.loads(fake.calls[1]["messages"][-1]["content"][0]["content"])["groups"]
    assert {g["id"] for g in groups} == {4100001, 13100001, 12100001}


def test_ask_not_configured_is_503(client, member, monkeypatch):
    monkeypatch.setattr(insights, "_client_factory", lambda: None)
    assert client.post(f"/tt/v1/workspaces/{WID}/insights/ask", headers=member, json={"question": "x"}).status_code == 503


def test_summary_uses_cheaper_model_and_anomalies(client, admin, claude, store):
    store.put("projects", {**store.get("projects", 150000409), "estimated_hours": 30})  # 35 h tracked -> over budget
    fake = claude([text_resp("Busy week.")])
    r = client.get(f"/tt/v1/workspaces/{WID}/insights/summary", headers=admin,
                   params={"start_date": "2026-09-14", "end_date": "2026-09-20"}).json()
    assert r["model"] == "claude-haiku-5-5" and r["narrative"] == "Busy week." and fake.calls[0]["model"] == "claude-haiku-5-5"
    kinds = {(a["kind"], a["subject"]) for a in r["anomalies"]}
    assert ("budget_burn", "Acme Apps") in kinds
    assert ("under_hours", "Ada Admin") in kinds  # 10 h vs 35 h capacity


def test_web_insights_summary_uses_one_report_read_and_skips_the_model(client, admin, monkeypatch):
    from app import reports
    original = reports.select
    calls = []
    def select(*args, **kwargs):
        calls.append(1)
        return original(*args, **kwargs)

    def unexpected_model(*args):
        raise AssertionError("basic summary must not call the model")

    monkeypatch.setattr(reports, "select", select)
    monkeypatch.setattr(insights, "_narrate", unexpected_model)
    result = client.get(f"/tt/v1/workspaces/{WID}/insights/summary", headers=admin,
                        params={"start_date": "2026-09-14", "end_date": "2026-09-20", "narrative": "false"})
    assert result.status_code == 200
    assert result.json()["model"] is None
    assert result.json()["stats"]["entries"] == 20
    assert calls == [1]


def test_anomalies_member_scoped_and_no_profitability(client, member, monkeypatch):
    monkeypatch.setattr(insights, "_client_factory", lambda: None)
    flags = client.get(f"/tt/v1/workspaces/{WID}/insights/anomalies", headers=member,
                       params={"start_date": "2026-09-14", "end_date": "2026-09-20"}).json()
    assert all(f.get("user_id") in (None, 13100001) for f in flags)
    assert not any(f["kind"] == "profitability_drop" for f in flags)


def test_profitability_drop_does_not_disclose_hourly_values_to_admin(client, admin, store):
    # previous week: billable hours at 95/h on Acme; this week: same hours but now non-billable -> revenue/hour drops
    for te in store.list("time_entries"):
        if te["project_id"] == 150000409:
            store.put("time_entries", {**te, "id": te["id"] + 7, "start_ts": te["start_ts"] - 7 * 86400,
                                       "stop_ts": te["stop_ts"] - 7 * 86400})
            store.put("time_entries", {**te, "billable": False})
    flags = insights.anomalies(store, WID, store.get("users", 4100001), "2026-09-14", "2026-09-20")
    assert not any(f["kind"] == "profitability_drop" for f in flags)


def test_suggestions_from_history_and_rules(client, member, store):
    client.post("/api/v9/me/preferences", headers=member, json={"autotracker_rules": [
        {"keyword": "figma", "project_id": 150000409, "description": "Design review"}]})
    s = client.post("/tt/v1/me/suggest", headers=member, json={"text": "creat"}).json()["suggestions"]
    assert s and s[0]["description"] == "Creative brief" and s[0]["project_id"] == 150000409
    s2 = client.post("/tt/v1/me/suggest", headers=member, json={"window_title": "Figma - Storyboard v3"}).json()["suggestions"]
    assert s2[0]["description"] == "Design review"


def test_weekly_digests_stored_and_email_gated(client, admin, member, monkeypatch, claude):
    monkeypatch.setattr(insights, "_client_factory", lambda: None)
    sent = []
    monkeypatch.setattr(mailer, "_sender", lambda raw: sent.append(raw) or "m1")
    monkeypatch.delenv("TT_EMAIL_ENABLED", raising=False)
    r = client.post("/tt/v1/jobs/weekly_digests", headers=admin, params={"week_start": "2026-09-14"}).json()
    assert len(r["digests"]) == 3 and all(d["email_status"] == "not_sent" for d in r["digests"]) and not sent
    mine = client.get(f"/tt/v1/workspaces/{WID}/insights/digests", headers=member).json()
    assert len(mine) == 1 and mine[0]["scope"] == "own"
    assert client.post("/tt/v1/jobs/weekly_digests", headers=member).status_code == 403


# ----------------------------------------------------------------------------- email gates
def test_mailer_gates(store, monkeypatch):
    sent = []
    monkeypatch.setattr(mailer, "_sender", lambda raw: sent.append(raw) or "id1")
    monkeypatch.delenv("TT_EMAIL_ENABLED", raising=False)
    assert mailer.send(store, "t", ["a@example.com"], "s", "b")["status"] == "not_sent"
    monkeypatch.setenv("TT_EMAIL_ENABLED", "true")
    monkeypatch.setenv("TT_EMAIL_ALLOWLIST", "owner@example.com")
    assert mailer.send(store, "t", ["someone@example.com"], "s", "b")["status"] == "not_sent"
    rec = mailer.send(store, "t", ["owner@example.com"], "Hello", "Body", attachments=[("r.csv", b"a,b\n", "text/csv")])
    assert rec["status"] == "sent" and len(sent) == 1
    raw = base64.urlsafe_b64decode(sent[0]["raw"]).decode()
    assert "Subject: Hello" in raw and "r.csv" in raw


def test_scheduled_report_emails_allowlisted_recipient(client, admin, monkeypatch):
    sent = []
    monkeypatch.setattr(mailer, "_sender", lambda raw: sent.append(raw) or "id2")
    monkeypatch.setenv("TT_EMAIL_ENABLED", "true")
    monkeypatch.setenv("TT_EMAIL_ALLOWLIST", "owner@example.com")
    rep = client.post(f"/tt/v1/workspaces/{WID}/saved_reports", headers=admin, json={
        "name": "Weekly", "kind": "summary", "params": {"start_date": "2026-09-14", "end_date": "2026-09-20"}}).json()
    client.put(f"/tt/v1/workspaces/{WID}/saved_reports/{rep['id']}/schedule", headers=admin,
               json={"frequency": "daily", "recipients": ["owner@example.com"]})
    out = client.post("/tt/v1/jobs/scheduled_reports", headers=admin).json()
    assert out["ran"][0]["email"] == "sent" and len(sent) == 1
    assert "summary-report.csv" in base64.urlsafe_b64decode(sent[0]["raw"]).decode()


# ----------------------------------------------------------------------------- Google Calendar
class FakeHTTP:
    def __init__(self):
        self.calls = []

    def _resp(self, status, body):
        return SimpleNamespace(status_code=status, json=lambda: body)

    def post(self, url, data=None, params=None, timeout=None):
        self.calls.append(("POST", url, data or params))
        if url == calendar_google.TOKEN_URL and (data or {}).get("grant_type") == "authorization_code":
            claims = base64.urlsafe_b64encode(json.dumps({"email": "member@example.com"}).encode()).decode().rstrip("=")
            return self._resp(200, {"access_token": "at1", "refresh_token": "rt-secret", "expires_in": 3600,
                                    "id_token": f"h.{claims}.s"})
        if url == calendar_google.TOKEN_URL:
            return self._resp(200, {"access_token": "at2", "expires_in": 3600})
        return self._resp(200, {})

    def get(self, url, headers=None, params=None, timeout=None):
        self.calls.append(("GET", url, params))
        if url.endswith("/calendarList"):
            return self._resp(200, {"items": [{"id": "primary", "summary": "Me", "primary": True}, {"id": "team@x", "summary": "Team"}]})
        return self._resp(200, {"items": [
            {"id": "e1", "summary": "Client call", "start": {"dateTime": "2026-09-22T10:00:00+02:00"},
             "end": {"dateTime": "2026-09-22T10:30:00+02:00"}},
            {"id": "e2", "summary": "Holiday", "start": {"date": "2026-09-23"}, "end": {"date": "2026-09-24"}}]})


@pytest.fixture
def gcal(monkeypatch):
    from cryptography.fernet import Fernet
    monkeypatch.setenv("TT_GOOGLE_CLIENT_ID", "cid")
    monkeypatch.setenv("TT_GOOGLE_CLIENT_SECRET", "csecret")
    monkeypatch.setenv("TT_STATE_SECRET", "state-secret")
    monkeypatch.setenv("TT_TOKEN_ENC_KEY", Fernet.generate_key().decode())
    monkeypatch.setenv("TT_WEB_BASE_URL", "https://web.example")
    fake = FakeHTTP()
    monkeypatch.setattr(calendar_google, "_http", fake)
    calendar_google._access_cache.clear()
    return fake


def test_google_calendar_flow(client, member, store, gcal):
    assert client.get("/tt/v1/calendar/google/status", headers=member).json() == {"configured": True, "connected": False,
                                                                                 "email": None, "calendars": []}
    url = client.post("/tt/v1/calendar/google/connect", headers=member).json()["auth_url"]
    assert "calendar.readonly" in url and "access_type=offline" in url and "redirect_uri=https%3A%2F%2Fweb.example" in url
    from urllib.parse import parse_qs, urlparse
    state = parse_qs(urlparse(url).query)["state"][0]
    r = client.get("/tt/v1/calendar/google/callback", headers=member, params={"code": "c1", "state": state}, follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "/app/settings?calendar=connected"
    conn = store.get("calendar_connections", 13100001)
    assert "rt-secret" not in json.dumps(conn)  # refresh token stored encrypted only
    st = client.get("/tt/v1/calendar/google/status", headers=member).json()
    assert st["connected"] and st["email"] == "member@example.com" and len(st["calendars"]) == 2
    evs = client.get("/tt/v1/calendar/events", headers=member, params={"start": "2026-09-22T00:00:00Z", "end": "2026-09-23T00:00:00Z"}).json()
    assert [e["title"] for e in evs] == ["Client call"] and evs[0]["source"] == "google"  # all-day event skipped
    te = client.post("/tt/v1/calendar/events/to_entry", headers=member, json={"title": "Client call", "start": evs[0]["start"],
                                                                             "end": evs[0]["end"], "project_id": 150000409}).json()
    assert te["duration"] == 1800 and te["description"] == "Client call"
    client.delete("/tt/v1/calendar/google", headers=member)
    assert any(c[1] == calendar_google.REVOKE_URL for c in gcal.calls) and store.get("calendar_connections", 13100001) is None


def test_google_state_is_user_bound(client, member, admin, gcal):
    url = client.post("/tt/v1/calendar/google/connect", headers=member).json()["auth_url"]
    from urllib.parse import parse_qs, urlparse
    state = parse_qs(urlparse(url).query)["state"][0]
    r = client.get("/tt/v1/calendar/google/callback", headers=admin, params={"code": "c1", "state": state}, follow_redirects=False)
    assert r.status_code == 400  # another user cannot complete someone else's connect


def test_google_not_configured(client, member, monkeypatch):
    monkeypatch.delenv("TT_GOOGLE_CLIENT_ID", raising=False)
    assert client.get("/tt/v1/calendar/google/status", headers=member).json()["configured"] is False
    assert client.post("/tt/v1/calendar/google/connect", headers=member).status_code == 503
