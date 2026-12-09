import base64
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("TT_STORE", "memory")
# Tests always use the synthetic organization below, never a deployment's organization.json.
os.environ["TT_ORGANIZATION_FILE"] = os.path.join(os.path.dirname(__file__), "organization.json")
os.environ.setdefault("TT_WEBHOOKS_ENABLED", "true")

from fastapi.testclient import TestClient  # noqa: E402

from app import events  # noqa: E402
from app.main import app  # noqa: E402
from app.seed import seed  # noqa: E402
from app.store import MemoryStore, set_store  # noqa: E402

events._sync_delivery = True


def basic(token: str) -> dict:
    return {"Authorization": "Basic " + base64.b64encode(f"{token}:api_token".encode()).decode()}


@pytest.fixture
def store():
    s = MemoryStore()
    set_store(s)
    yield s
    set_store(None)


@pytest.fixture
def tokens(store):
    return seed(store)


@pytest.fixture
def client(tokens):
    return TestClient(app)


@pytest.fixture
def admin(tokens):
    return basic(tokens["admin"])


@pytest.fixture
def member(tokens):
    return basic(tokens["member"])


@pytest.fixture
def india(tokens):
    return basic(tokens["india"])


@pytest.fixture
def rate_visibility(monkeypatch):
    """Exercise both supported immutable configuration modes without real services."""
    from dataclasses import replace
    from app import config, privacy, profitability, reports
    def apply(hidden):
        for module in (config, privacy, profitability, reports):
            if hasattr(module, 'settings'):
                monkeypatch.setattr(module, 'settings', replace(module.settings, hide_hourly_rates=hidden))
    return apply
