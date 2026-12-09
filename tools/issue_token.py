"""Issue a Time Tracker API token for a user (stores only its hash in Firestore).

    .venv/bin/python tools/issue_token.py admin@example.com --label jobs [--secret timetracker-api-token]

The plaintext goes to tools/state/<email>.<label>.token (mode 600, gitignored) and, with --secret, into a NEW
Secret Manager secret version. It is never printed.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
os.environ.setdefault("TT_STORE", "firestore")

from app.auth import issue_token, revoke_tokens, user_by_email  # noqa: E402
from app.config import settings  # noqa: E402
from app.store import get_store  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("email")
    ap.add_argument("--label", default="jobs")
    ap.add_argument("--secret", help="Secret Manager secret to add the token to (created if missing)")
    ap.add_argument("--project", default=settings.firestore_project, help="GCP project for --secret")
    args = ap.parse_args()
    store = get_store()
    user = user_by_email(store, args.email)
    if not user:
        raise SystemExit(f"no Time Tracker user with email {args.email}")
    revoke_tokens(store, user["id"], args.label)
    token = issue_token(store, user["id"], args.label)
    out = ROOT / "tools/state" / f"{args.email}.{args.label}.token"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.touch(mode=0o600)
    out.write_text(token)
    os.chmod(out, 0o600)
    print(f"token for user {user['id']} written to {out}")
    if args.secret:
        exists = subprocess.run(["gcloud", "secrets", "describe", args.secret, "--project", args.project],
                                capture_output=True).returncode == 0
        if not exists:
            subprocess.run(["gcloud", "secrets", "create", args.secret, "--project", args.project,
                            "--replication-policy", "automatic"], check=True, capture_output=True)
        subprocess.run(["gcloud", "secrets", "versions", "add", args.secret, "--project", args.project,
                        "--data-file", str(out)], check=True, capture_output=True)
        print(f"added a version to secret {args.secret}")


if __name__ == "__main__":
    main()
