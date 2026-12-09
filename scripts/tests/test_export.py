import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("export", Path(__file__).resolve().parents[1] / "export-open-source.py")
export = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export)


def test_allowlist_keeps_private_material_out():
    for name in ("organization.json", "scripts/export-denylist.txt", "reports/parity-2026-09.json", "docs/HANDOFF.md",
                 "VERIFICATION.md", "research/TOGGL_SPEC.md", "backend/tests/test_contract.py",
                 "backend/tests/contract/fixtures/v9_users.json", "tools/parity.py", "docs/screenshots/web-list.png", "backend/app/jobs.py", "backend/app/personal_time.py",
                 "mac/dist/Time Tracker.app", ".env", "web/js/qr.js.bak"):
        assert not export.included(name), name
    for name in ("README.md", "LICENSE", "organization.example.json", "backend/app/main.py", "web/js/app.js",
                 "android/app/build.gradle.kts", "tools/migrate.py"):
        assert export.included(name), name


def test_markers_cover_every_configured_value(monkeypatch):
    config = b'{"allowedEmailDomain": "corp.example", "apiBaseURL": "https://api.corp.example/", "gcp": {"region": "us-central1"},' \
             b' "defaultWorkspaceId": 987654, "portal": {"pathPrefixes": ["/tt"]}}'
    monkeypatch.setattr(export, "blob", lambda commit, name: {"organization.json": config,
                                                               "scripts/export-denylist.txt": b"# people\nAlice\n"}.get(name))
    found = export.markers("HEAD")
    hits = lambda text: {key for key, pattern in found if pattern.search(text)}
    assert hits("mail me at a@corp.example") == {"allowedEmailDomain"}
    assert "apiBaseURL" in hits("see api.corp.example")
    assert hits("workspace 987654") == {"defaultWorkspaceId"} and not hits("workspace 9876543")
    assert hits("Thanks, alice!") == {"denylist"}
    assert not hits("region us-central1, mounted at /tt")


def test_private_edition_blocks_are_removed_and_markers_must_balance():
    begin, end = "PRIVATE-EDITION-" + "BEGIN", "PRIVATE-EDITION-" + "END"
    source = f"keep\n# {begin} feature\nsecret()\n# {end}\nalso keep\n".encode()
    assert export.strip_private("a.py", source) == b"keep\nalso keep\n"
    assert export.strip_private("a.py", b"untouched\r\n") == b"untouched\r\n"
    for broken in (f"# {begin}\nx\n", f"# {end}\n", f"# {begin}\n# {begin}\n# {end}\n"):
        try:
            export.strip_private("a.py", broken.encode())
        except ValueError:
            continue
        raise AssertionError(broken)
