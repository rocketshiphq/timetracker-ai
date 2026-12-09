"""The deployment's organization configuration (docs/organization-configuration.md).

Values come from the JSON file named by TT_ORGANIZATION_FILE, else organization.json at the repository
root (or /srv in the container image). Environment variables read in config.py still take precedence.
A checkout without the file runs with neutral defaults: no company sign-in domain and no remote services.
"""
from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def path() -> Path | None:
    named = os.environ.get("TT_ORGANIZATION_FILE")
    if named is not None:
        return Path(named) if named else None
    candidate = ROOT / "organization.json"
    return candidate if candidate.is_file() else None


@lru_cache(maxsize=4)
def _load(source: str | None) -> dict:
    if not source:
        return {}
    data = json.loads(Path(source).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{source} must contain a JSON object")
    return data


def load() -> dict:
    source = path()
    return _load(str(source) if source else None)


def value(key: str, default=None):
    """Dotted lookup, e.g. value("gcp.project"). Empty strings and nulls count as unset."""
    node = load()
    for part in key.split("."):
        if not isinstance(node, dict) or part not in node:
            return default
        node = node[part]
    return default if node in (None, "") else node
