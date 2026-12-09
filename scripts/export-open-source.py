#!/usr/bin/env python3
"""Materialize the public source files from a committed Time Tracker revision.

    scripts/export-open-source.py origin/main /path/to/new/empty/directory

Only allowlisted paths are copied from Git objects. Lines between a PRIVATE-EDITION-{BEGIN} marker and the
next PRIVATE-EDITION-{END} marker (in any comment syntax) are private-edition features and are removed,
markers included; every other byte is copied unchanged. The export then refuses to finish if any copied file
contains a value from the revision's private organization.json or a term from the private
scripts/export-denylist.txt, so deployment values cannot leak through a newly added file.
"""

import argparse
import io
import json
import re
import subprocess
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent.parent

# Individual public files outside the client and service trees.
FILES = set("""
.env.example
.gcloudignore
.github/workflows/open-source-ci.yml
.gitignore
Dockerfile
LICENSE
README.md
THIRD_PARTY_NOTICES.md
organization.example.json
docs/API.md
docs/WEB.md
docs/organization-configuration.md
docs/self-hosting.md
scripts/deploy.sh
scripts/export-open-source.py
scripts/firestore-indexes.sh
scripts/organization.py
scripts/test-all.sh
scripts/tests/test_export.py
scripts/tests/test_organization_cli.py
slack/manifest.yml
tools/bootstrap.py
tools/import_saved_reports.py
tools/issue_token.py
tools/link_toggl_owner.py
tools/migrate.py
tools/reconcile.py
tools/smoke.py
tools/tests/conftest.py
tools/tests/test_bootstrap.py
tools/tests/test_migrate.py
tools/toggl_owners.py
tools/toggl_source.py
""".split())

# Source trees exported whole, except for the paths in EXCLUDED.
TREES = ("android/", "backend/app/", "backend/requirements", "backend/tests/", "extension/", "ios/", "mac/", "web/",
         "windows/")

# Inside TREES but private: recordings of a real Toggl workspace (real ids and project hours) and their test;
# private-edition features (Launcher sign-in, the Toggl parallel-run jobs and shadow weekly aggregates).
EXCLUDED_PREFIXES = ("backend/tests/contract/",)
EXCLUDED = {
    "backend/tests/test_contract.py",
    "backend/app/personal_time.py", "backend/tests/test_personal_time.py",
    "backend/app/jobs.py", "backend/app/aggregates.py", "backend/tests/test_aggregates.py",
}

# Never exported, even if a future allowlist entry would match them.
PRIVATE = {"organization.json", "scripts/export-denylist.txt"}
BUILD_DIRS = {"dist", "build", ".build", "DerivedData", "node_modules", ".gradle", ".kotlin", "state", "private"}
SECRET_SUFFIXES = (".jks", ".keystore", ".p8", ".p12", ".pem", ".mobileprovision", ".token", ".bak", ".orig")

# Values in organization.json that are generic enough to appear in public code.
GENERIC_KEYS = {"gcp.region", "gcp.firestoreDatabase", "defaultTimezone", "portal.pathPrefixes"}
# LICENSE names the copyright holder (the MIT text is otherwise fixed).
ALLOWED_MARKERS = {"LICENSE": {"organizationName", "apple.copyright", "windows.copyright", "denylist"}}


def included(name):
    path = PurePosixPath(name)
    if (name in PRIVATE or BUILD_DIRS.intersection(path.parts[:-1]) or path.suffix in SECRET_SUFFIXES
            or (path.name.startswith(".env") and name != ".env.example") or path.name == "local.properties"):
        return False
    if name in FILES:
        return True
    if name in EXCLUDED or name.startswith(EXCLUDED_PREFIXES):
        return False
    return name.startswith(TREES)


# Spelled in two parts so this file does not mark itself.
BEGIN, END = b"PRIVATE-EDITION-" + b"BEGIN", b"PRIVATE-EDITION-" + b"END"


def strip_private(name, data):
    """Remove private-edition blocks; fail on unbalanced or nested markers."""
    if BEGIN not in data and END not in data:
        return data
    kept, inside = [], False
    for number, line in enumerate(data.splitlines(keepends=True), 1):
        if BEGIN in line:
            if inside:
                raise ValueError(f"{name}:{number}: nested {BEGIN.decode()}")
            inside = True
        elif END in line:
            if not inside:
                raise ValueError(f"{name}:{number}: {END.decode()} without a matching begin")
            inside = False
        elif not inside:
            kept.append(line)
    if inside:
        raise ValueError(f"{name}: {BEGIN.decode()} is never closed")
    return b"".join(kept)


def git(*args, input_bytes=None):
    return subprocess.check_output(("git", *args), cwd=ROOT, input=input_bytes)


def blob(commit, name):
    try:
        return git("show", f"{commit}:{name}")
    except subprocess.CalledProcessError:
        return None


def leaves(node, prefix=""):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from leaves(value, f"{prefix}{key}." if isinstance(value, dict) else f"{prefix}{key}")
    elif isinstance(node, list):
        for value in node:
            yield prefix, value
    elif node not in (None, "", True, False):
        yield prefix, node


def markers(commit):
    """(key, compiled pattern) pairs for private values that must not appear in exported files."""
    found = []
    config = blob(commit, "organization.json")
    if config:
        for key, value in leaves(json.loads(config)):
            if key in GENERIC_KEYS or len(str(value)) < 5:
                continue
            text = str(value).rstrip("/")
            if text.startswith("https://"):
                found.append((key, re.compile(re.escape(text.split("/")[2]), re.IGNORECASE)))
            found.append((key, re.compile(r"(?<![\w.])" + re.escape(text) + r"(?![\w])", re.IGNORECASE)))
    terms = blob(commit, "scripts/export-denylist.txt")
    for line in (terms or b"").decode("utf-8").splitlines():
        term = line.split("#", 1)[0].strip()
        if term:
            found.append(("denylist", re.compile(r"\b" + re.escape(term) + r"\b", re.IGNORECASE)))
    return found


def export(ref, destination):
    if destination.is_symlink():
        raise ValueError("destination must be a regular directory")
    destination = destination.resolve()
    if destination.is_relative_to(ROOT):
        raise ValueError("destination must be outside the source checkout")
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise ValueError("destination must be a new or empty directory")

    commit = git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").decode().strip()
    files = {}
    for entry in git("ls-tree", "-r", "-z", "--full-tree", commit).split(b"\0"):
        if not entry:
            continue
        metadata, raw_name = entry.split(b"\t", 1)
        name = raw_name.decode("utf-8")
        if not included(name):
            continue
        mode, kind, oid = metadata.split()
        if kind != b"blob" or mode not in (b"100644", b"100755"):
            raise ValueError(f"public path must be a regular file: {name}")
        files[name] = (oid, int(mode, 8) & 0o777)

    missing = FILES - files.keys()
    if missing:
        raise ValueError("committed revision lacks public files: " + ", ".join(sorted(missing)))

    # Read raw objects so worktree filters and archive substitutions cannot alter the export.
    requests = b"".join(oid + b"\n" for oid, _ in files.values())
    contents = io.BytesIO(git("cat-file", "--batch", input_bytes=requests))
    blobs = {}
    for name, (oid, mode) in files.items():
        header = contents.readline().split()
        if len(header) != 3 or header[:2] != [oid, b"blob"]:
            raise ValueError(f"unexpected Git object for {name}")
        size = int(header[2])
        data = contents.read(size)
        if len(data) != size or contents.read(1) != b"\n":
            raise ValueError(f"incomplete Git object for {name}")
        blobs[name] = (strip_private(name, data), mode)

    leaks = []
    for name, (data, _) in blobs.items():
        text = data.decode("utf-8", errors="ignore")
        for key, pattern in markers_cache(commit):
            if key in ALLOWED_MARKERS.get(name, ()):
                continue
            if pattern.search(text) or pattern.search(name):
                leaks.append(f"{name}: {key}")
                break
    if leaks:
        raise ValueError("private values in public files:\n  " + "\n  ".join(sorted(leaks)))

    destination.mkdir(parents=True, exist_ok=True)
    for name, (data, mode) in blobs.items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as output:
            output.write(data)
        target.chmod(mode)
    return len(blobs), commit


_markers = {}


def markers_cache(commit):
    if commit not in _markers:
        _markers[commit] = markers(commit)
    return _markers[commit]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ref", help="Committed source revision to export")
    parser.add_argument("destination", type=Path, help="New or empty directory outside the source checkout")
    args = parser.parse_args()
    try:
        count, commit = export(args.ref, args.destination)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Export failed: {error}\n")
    print(f"Exported {count} files from {commit} to {args.destination}")


if __name__ == "__main__":
    main()
