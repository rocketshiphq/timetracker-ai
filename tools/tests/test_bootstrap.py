import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "backend"))

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import auth, main  # noqa: E402
from app.store import MemoryStore, set_store  # noqa: E402
from bootstrap import bootstrap  # noqa: E402


def test_bootstrap_creates_a_workspace_the_admin_and_colleagues_can_use(monkeypatch):
    from dataclasses import replace
    store = MemoryStore()
    set_store(store)
    try:
        first = bootstrap(store, "Example Co", "Owner@example.com")
        assert first["created"] and bootstrap(store, "Example Co", "owner@example.com") == {
            "created": False, "workspace_id": first["workspace_id"]}
        client = TestClient(main.app)
        for email, admin in (("owner@example.com", True), ("colleague@example.com", False)):
            monkeypatch.setattr(auth, "settings", replace(auth.settings, mode="web", dev_user_email=email, dev_auth_enabled=True))
            session = client.get("/tt/v1/session").json()
            assert session["workspaces"][0]["id"] == first["workspace_id"]
            assert session["workspaces"][0]["admin"] is admin
        with pytest.raises(SystemExit):
            bootstrap(MemoryStore(), "Example Co", "someone@elsewhere.test")
    finally:
        set_store(None)
