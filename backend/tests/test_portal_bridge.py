import base64
from dataclasses import replace
import hashlib
import hmac
import json
import re
import time

from app import auth
from app.seed import WID

SECRET = "local-test-secret"


def signed_actor(path, *, email="member@example.com", method="GET", query="", age=0, scope=None, subject=None):
    now = int(time.time()) - age
    fields = {
        "iss": "https://portal.example.com", "aud": "timetracker-web",
        "email": email, "method": method, "path": path, "query": query, "iat": now, "exp": now + 45,
    }
    if scope:
        fields["scope"] = scope
    if subject:
        fields["sub"] = subject
    payload = base64.urlsafe_b64encode(json.dumps(fields).encode()).rstrip(b"=")
    signature = hmac.new(SECRET.encode(), payload, hashlib.sha256).digest()
    return payload.decode() + "." + base64.urlsafe_b64encode(signature).decode().rstrip("=")


def test_bridge_binds_identity_to_every_request_without_granting_admin(client, monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    path = "/tt/v1/session"
    for token in (
        signed_actor(path, age=60),
        signed_actor(path + "/elsewhere"),
        signed_actor(path, method="PUT"),
        signed_actor(path, query="changed=1"),
        signed_actor(path, email="outsider@elsewhere.test"),
        signed_actor(path) + "x",
    ):
        assert client.get(path, headers={"X-TimeTracker-Actor": token}).status_code == 403

    assert client.get(path, headers={"X-TimeTracker-Actor": "member@example.com"}).status_code == 403
    session = client.get(path, headers={"X-TimeTracker-Actor": signed_actor(path)})
    assert session.status_code == 200
    assert session.json()["workspaces"][0]["admin"] is False
    assert session.json()["workspaces"][0]["only_admins_may_create_projects"] is True

    admin_path = f"/api/v9/workspaces/{WID}/workspace_users/22000001"
    assert client.put(admin_path, headers={"X-TimeTracker-Actor": signed_actor(admin_path, method="PUT")},
                      json={"admin": True}).status_code == 403


def test_bridge_header_is_ignored_by_public_token_api(client, monkeypatch):
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="api", portal_bridge_secret=SECRET))
    path = "/tt/v1/session"
    assert client.get(path, headers={"X-TimeTracker-Actor": signed_actor(path)}).status_code == 403


def test_web_shell_and_manifest_can_follow_each_proxy_mount(client, monkeypatch):
    from app import main

    monkeypatch.setattr(main, "settings", replace(main.settings, mode="web",
        portal_bridge_secret=SECRET, web_base_url="https://portal.example.com/time-tracker/"))
    for prefix in ("/tools/time-tracker", "/time-tracker"):
        headers = {"X-TimeTracker-Web-Prefix": prefix}
        document = client.get("/app/reports", headers=headers)
        assert f'content="{prefix}" name="tt-base-path"' in document.text
        root = re.search(r'<script type="module" src="([^"]+)/js/app\.js">', document.text).group(1)
        assert re.fullmatch(rf"{prefix}/static/[a-f0-9]{{16}}", root)
        hints = re.findall(r'<link rel="modulepreload" href="([^"]+)">', document.text)
        assert f"{root}/js/views/tracker.js" in hints and f"{root}/js/state.js" in hints
        assert len(hints) == len(set(hints))
        for href in hints:
            assert href.startswith(root + "/js/") and href.endswith(".js")
            assert client.get(href.removeprefix(prefix)).status_code == 200
        assert f'<link rel="stylesheet" href="{prefix}/static/fonts/fonts.css">' in document.text
        assert b"@import" not in client.get("/static/css/app.css").content
        assert client.get("/manifest.webmanifest", headers=headers).json()["scope"] == prefix + "/"
    document = client.get("/", headers={"X-TimeTracker-Web-Prefix": "//elsewhere.example"})
    assert 'content="/time-tracker" name="tt-base-path"' in document.text


def test_bootstrap_uses_the_same_member_scope_as_individual_routes(client, member):
    assert client.get("/tt/v1/bootstrap").status_code == 403
    payload = client.get("/tt/v1/bootstrap", headers=member).json()
    assert payload["session"] == client.get("/tt/v1/session", headers=member).json()
    assert payload["prefs"] == client.get("/api/v9/me/preferences", headers=member).json()
    for key in ("projects", "clients", "tags", "tasks", "favorites"):
        assert payload["meta"][key] == client.get(f"/api/v9/me/{key}", headers=member).json()


def test_legacy_web_bookmarks_redirect_without_moving_client_apis(client, admin, monkeypatch):
    from app import main
    base = "https://portal.example.com/time-tracker"
    monkeypatch.setattr(main, "settings", replace(main.settings, web_redirect_url=base))
    bookmark = client.get("/app/reports?start_date=2026-01-01&end_date=2026-12-31", follow_redirects=False)
    assert bookmark.status_code == 302
    assert bookmark.headers["location"] == base + "/app/reports?start_date=2026-01-01&end_date=2026-12-31"
    assert client.get("/", follow_redirects=False).headers["location"] == base + "/"
    assert client.get("/tt/v1/session", headers=admin).status_code == 200


def test_retired_module_moves_an_open_legacy_tab_to_the_portal(client, monkeypatch):
    from app import main

    stale = "/static/d5b8eaa439a771c3/js/views/reports.js"
    monkeypatch.setattr(main, "settings", replace(main.settings, web_redirect_url=""))
    assert client.head(stale).status_code == 404
    monkeypatch.setattr(main, "settings", replace(
        main.settings, web_redirect_url="https://portal.example.com/time-tracker",
    ))
    response = client.get(stale)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/javascript")
    assert response.headers["cache-control"] == "no-store"
    assert "export function mount" in response.text
    assert "https://portal.example.com/time-tracker" in response.text
    assert client.get(stale.replace("reports.js", "unknown.js")).status_code == 404
    assert client.get(stale.replace("/views/", "/")).status_code == 404


def test_reporting_credential_is_limited_to_reports_in_its_workspace(client, store):
    from conftest import basic

    token = auth.issue_token(store, 4100001, "automation reports", reporting_workspace=WID)
    assert store.get("api_tokens", auth.hash_token(token)) is None
    headers = basic(token)
    assert client.get(f"/api/v9/workspaces/{WID}/users", headers=headers).status_code == 200
    period = {"start_date": "2026-09-14", "end_date": "2026-09-18"}
    for group in ("summary", "weekly", "search"):
        assert client.post(f"/reports/api/v3/workspace/{WID}/{group}/time_entries",
                           headers=headers, json=period).status_code == 200
    params = {"workspace_id": WID, "since": "2026-09-14", "until": "2026-09-18"}
    assert client.get("/reports/api/v2/details", headers=headers, params=params).status_code == 200
    assert client.get("/reports/api/v2/details", headers=headers,
                      params={**params, "workspace_id": WID + 1}).status_code == 403
    assert client.get(f"/api/v9/workspaces/{WID + 1}/users", headers=headers).status_code == 403
    assert client.post(f"/api/v9/workspaces/{WID}/time_entries", headers=headers, json={}).status_code == 403
    assert client.get("/tt/v1/api_tokens", headers=headers).status_code == 403
    assert auth.user_by_token(store, token) is None


def test_desktop_grant_bound_to_work_session_and_verifier(client, store, member, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from conftest import basic

    authorize = "/tt/v1/desktop/authorize"
    exchange = "/tt/v1/desktop/exchange"
    verifier = "v" * 43
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    payload = {"platform": "mac", "challenge": challenge, "user_id": 13100001}
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", portal_bridge_secret=SECRET))
    assert client.post(authorize, headers=member, json=payload).status_code == 403

    signed = {"X-TimeTracker-Actor": signed_actor(authorize, method="POST")}
    assert client.post(authorize, headers=signed, json={**payload, "user_id": 4100001}).status_code == 403
    response = client.post(authorize, headers=signed, json=payload)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert set(response.json()) == {"code"}
    code = response.json()["code"]
    expired = client.post(authorize, headers=signed, json=payload).json()["code"]
    assert client.post(exchange, json={"code": code, "verifier": verifier}).status_code == 404
    monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="api"))
    assert client.post(authorize, headers=signed, json=payload).status_code == 403
    assert client.post(exchange, json={"code": code, "verifier": "x" * 43}).status_code == 403

    def redeem():
        return client.post(exchange, json={"code": code, "verifier": verifier})

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.submit(redeem), pool.submit(redeem)
        redeemed, replay = sorted((first.result(), second.result()), key=lambda result: result.status_code)
    assert replay.status_code == 403
    assert redeemed.status_code == 200
    assert redeemed.headers["cache-control"] == "no-store"
    token = redeemed.json()["api_token"]
    assert client.get("/api/v9/me", headers=basic(token)).json()["email"] == "member@example.com"
    assert store.get("api_tokens", auth.hash_token(token))["label"] == "mac"
    assert client.post(exchange, json={"code": code, "verifier": verifier}).status_code == 403
    assert client.get("/api/v9/me", headers=member).status_code == 200

    grant = store.get("desktop_grants", auth.hash_token(expired))
    store.put("desktop_grants", {**grant, "expires_at": time.time() - 1})
    assert client.post(exchange, json={"code": expired, "verifier": verifier}).status_code == 403
