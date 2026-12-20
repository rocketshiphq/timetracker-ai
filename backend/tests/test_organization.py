import json
from dataclasses import replace

from app import auth, organization
from app.config import Settings


def test_unconfigured_checkout_has_neutral_defaults(monkeypatch):
    monkeypatch.setenv("TT_ORGANIZATION_FILE", "")
    for name in ("TT_ALLOWED_DOMAIN", "TT_FIRESTORE_PROJECT", "TT_ORGANIZATION_NAME", "TT_PORTAL_ISSUER", "TT_LEAVE_URL"):
        monkeypatch.delenv(name, raising=False)
    s = Settings()
    assert s.allowed_domain == "" and s.firestore_project == "" and s.firestore_database == "(default)"
    assert s.organization_name == "" and s.portal_issuer == "" and s.portal_path_prefixes == () and s.leave_url == ""


def test_file_values_apply_and_environment_wins(tmp_path, monkeypatch):
    config = tmp_path / "organization.json"
    config.write_text(json.dumps({"allowedEmailDomain": "corp.example", "gcp": {"project": "corp-tt"},
                                  "portal": {"pathPrefixes": ["/tt"]}, "defaultWorkspaceId": 42}))
    monkeypatch.setenv("TT_ORGANIZATION_FILE", str(config))
    monkeypatch.setenv("TT_FIRESTORE_PROJECT", "override-project")
    monkeypatch.delenv("TT_ALLOWED_DOMAIN", raising=False)
    monkeypatch.delenv("TT_DEFAULT_WORKSPACE_ID", raising=False)
    s = Settings()
    assert (s.allowed_domain, s.firestore_project, s.portal_path_prefixes, s.default_workspace_id) == (
        "corp.example", "override-project", ("/tt",), 42)
    assert organization.value("gcp.region", "us-central1") == "us-central1"


def test_company_sign_in_is_closed_without_a_domain(client, monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", allowed_domain="", dev_user_email="admin@example.com", dev_auth_enabled=False))
    assert client.get("/tt/v1/session").status_code == 403


def test_portal_actor_needs_a_configured_issuer(client, monkeypatch):
    from test_portal_bridge import SECRET, signed_actor
    path = "/tt/v1/session"
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET, portal_issuer=""))
    assert client.get(path, headers={"X-TimeTracker-Actor": signed_actor(path)}).status_code == 403


def test_web_shell_carries_the_organization_values(client):
    page = client.get("/app/track").text
    assert 'content="Example Co" name="tt-organization-name"' in page
    assert 'content="Example Portal" name="tt-portal-name"' in page
    assert 'content="https://portal.example.com/leave" name="tt-leave-url"' in page


def test_deadline_reminders_are_off_unless_the_organization_enables_them(store, monkeypatch):
    from app import tt_api
    store.put("team_members", {"id": 1, "email": "member@example.com", "is_active": True,
                               "employment_type": "full_time", "timezone": "Europe/Madrid"})
    assert tt_api._reminder_roster(store) == {"member@example.com": "Europe/Madrid"}
    monkeypatch.setattr(tt_api, "settings", replace(tt_api.settings, leave_deadline_reminders=False))
    assert tt_api._reminder_roster(store) == {}
    monkeypatch.setenv("TT_ORGANIZATION_FILE", "")
    monkeypatch.delenv("TT_LEAVE_DEADLINE_REMINDERS", raising=False)
    assert Settings().leave_deadline_reminders is False
