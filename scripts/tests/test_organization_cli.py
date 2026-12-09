import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "scripts" / "organization.py"


def run(*args, config=None):
    env = {**os.environ, "TT_ORGANIZATION_FILE": str(config) if config is not None else ""}
    return subprocess.run([sys.executable, str(CLI), *args], capture_output=True, text=True, env=env)


def test_the_example_is_valid_and_readable():
    example = ROOT / "organization.example.json"
    assert run("check", config=example).returncode == 0
    assert run("get", "gcp.region", config=example).stdout.strip() == "us-central1"
    assert run("get", "toggl.workspaceId", "", config=example).stdout == "\n"
    assert run("get", "toggl.workspaceId", config=example).returncode == 1


def test_check_reports_unsafe_values(tmp_path):
    bad = tmp_path / "organization.json"
    bad.write_text(json.dumps({"allowedEmailDomain": "Example.com", "apiBaseURL": "http://api.example.com",
                               "webBaseURL": "https://web.example.com", "apple": {"appcastURL": "https://u.example.com/a.xml"},
                               "portal": {"pathPrefixes": ["time-tracker"]}}))
    result = run("check", config=bad)
    assert result.returncode == 1
    for key in ("allowedEmailDomain", "apiBaseURL", "apple.sparklePublicKey", "portal.pathPrefixes"):
        assert key in result.stderr


def test_unconfigured_checkout_is_reported_and_render_fills_the_api_url(tmp_path):
    assert run("check").returncode == 1
    template = tmp_path / "manifest.yml"
    template.write_text("url: __API_BASE_URL__/tt/v1/slack/command\n")
    rendered = run("render", str(template), config=ROOT / "organization.example.json").stdout
    assert rendered == "url: https://timetracker-api.example.com/tt/v1/slack/command\n"
