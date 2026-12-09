#!/usr/bin/env python3
"""Read or check the organization configuration (docs/organization-configuration.md).

    scripts/organization.py get gcp.project            # prints the value, or exits 1 if unset
    scripts/organization.py get toggl.workspaceId ""   # prints the default when unset
    scripts/organization.py check                      # validates the file the build would use
    scripts/organization.py render slack/manifest.yml  # prints the file with __API_BASE_URL__ filled in

The file is TT_ORGANIZATION_FILE, else organization.json at the repository root.
"""
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
HOST = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+"
BUNDLE = r"[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+"


def source():
    named = os.environ.get("TT_ORGANIZATION_FILE")
    if named is not None:
        return Path(named) if named else None
    path = ROOT / "organization.json"
    return path if path.is_file() else None


def load():
    path = source()
    return json.loads(path.read_text(encoding="utf-8")) if path else {}


def lookup(config, key):
    node = config
    for part in key.split("."):
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return None if node in (None, "") else node


def problems(config):
    found = []

    def https(key, *, required=False):
        value = lookup(config, key)
        if value is None:
            if required:
                found.append(f"{key} is required")
            return
        parts = urlsplit(value) if isinstance(value, str) else None
        if not parts or parts.scheme != "https" or not parts.hostname or parts.query or parts.fragment:
            found.append(f"{key} must be an https URL")

    domain = lookup(config, "allowedEmailDomain")
    if not isinstance(domain, str) or not re.fullmatch(HOST, domain):
        found.append("allowedEmailDomain must be a lowercase domain such as example.com")
    for key in ("apiBaseURL", "webBaseURL"):
        https(key, required=True)
    for key in ("leaveURL", "portal.issuer", "apple.appcastURL", "windows.updateURL"):
        https(key)
    for key in ("apple.bundleId", "windows.appId", "android.applicationId"):
        value = lookup(config, key)
        if value is not None and not (isinstance(value, str) and re.fullmatch(BUNDLE, value)):
            found.append(f"{key} must be a reverse-DNS identifier")
    if lookup(config, "apple.appcastURL") and not lookup(config, "apple.sparklePublicKey"):
        found.append("apple.sparklePublicKey is required with apple.appcastURL")
    prefixes = lookup(config, "portal.pathPrefixes") or []
    if not isinstance(prefixes, list) or not all(isinstance(p, str) and re.fullmatch(r"(/[A-Za-z0-9_-]+)+", p) for p in prefixes):
        found.append("portal.pathPrefixes must list paths such as /time-tracker")
    workspace = lookup(config, "defaultWorkspaceId")
    if workspace is not None and not (isinstance(workspace, int) and workspace > 0):
        found.append("defaultWorkspaceId must be a positive integer")
    return found


def main(argv):
    if len(argv) >= 2 and argv[0] == "get":
        value = lookup(load(), argv[1])
        if value is None:
            if len(argv) > 2:
                print(argv[2])
                return 0
            print(f"organization configuration has no {argv[1]}", file=sys.stderr)
            return 1
        print(",".join(map(str, value)) if isinstance(value, list) else value)
        return 0
    if len(argv) == 2 and argv[0] == "render":
        api = lookup(load(), "apiBaseURL")
        if not api:
            print("organization configuration has no apiBaseURL", file=sys.stderr)
            return 1
        print(Path(argv[1]).read_text(encoding="utf-8").replace("__API_BASE_URL__", api.rstrip("/")), end="")
        return 0
    if argv == ["check"]:
        path = source()
        if not path:
            print("No organization configuration: copy organization.example.json to organization.json.", file=sys.stderr)
            return 1
        found = problems(load())
        for problem in found:
            print(f"{path}: {problem}", file=sys.stderr)
        if not found:
            print(f"{path}: OK")
        return 1 if found else 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
