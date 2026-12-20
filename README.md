# Time Tracker

A self-hosted team time tracker with a Toggl Track-compatible API. It keeps Toggl's data model, ids and
API shapes, so scripts and integrations written for Toggl can switch by changing a base URL and token, and a
team can import its full Toggl history.

| Part | Path | What |
|---|---|---|
| Backend | `backend/` | FastAPI service for Cloud Run (or any container host). Toggl-compatible API (v9, Reports v3 summary/search/weekly, Reports v2 details, webhooks) plus `/tt/v1` extensions. Firestore in production, an in-memory store for tests and local development. |
| Web app | `web/` | Responsive PWA (timer, manual and back-dated entries, list/week/day views, reports, dashboards, admin). Plain HTML, CSS and ES modules served by the backend. |
| Mac app | `mac/` | Menu bar timer with idle detection, reminders, Pomodoro, timeline and global shortcuts. Sparkle 2 updates. |
| Windows app | `windows/` | Electron tray app with offline queue, reminders and auto-update. |
| Android app | `android/` | Kotlin/Compose client with widget, notifications and offline queue. |
| iPhone app | `ios/` | SwiftUI client with widgets and Live Activities. |
| Chrome extension | `extension/` | Popup timer, idle detection, reminders and start buttons in common work tools. |
| Tools | `tools/` | Workspace bootstrap, Toggl history import (read-only on Toggl), API token issuing and a deployment smoke test. |

## Configure your organization

Every deployment-specific value (email domain, Cloud project, service URLs, app identifiers, update feeds,
signing settings) lives in one file:

```sh
cp organization.example.json organization.json   # then edit it
scripts/organization.py check
```

See [docs/organization-configuration.md](docs/organization-configuration.md) for every field. Without the
file, the code runs with neutral defaults: nobody can sign in through the company domain, apps have no default
server and automatic updates are off.

## Run locally

```sh
python3.12 -m venv .venv && .venv/bin/pip install -r backend/requirements-dev.txt
cd backend && TT_ORGANIZATION_FILE=tests/organization.json TT_STORE=memory TT_SEED=demo TT_MODE=web \
  TT_DEV_USER_EMAIL=admin@example.com TT_DEV_AUTH_ENABLED=true ../.venv/bin/uvicorn app.main:app --port 8765
# http://localhost:8765 (demo data; member@example.com shows the non-admin view)
```

Tests: `scripts/test-all.sh` (backend, tools and scripts pytest; web, extension and Windows `node --test`;
Mac `swift test`). Android: `cd android && ./gradlew testDebugUnitTest`.

## Deploy

[docs/self-hosting.md](docs/self-hosting.md) covers the Google Cloud deployment (Cloud Run, Firestore, IAP),
creating the first workspace, importing from Toggl, and building the desktop, mobile and browser clients
against your deployment.

## Licence

MIT, see [LICENSE](LICENSE). Bundled fonts and other third-party material are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Time Tracker is not affiliated with Toggl; "Toggl" is used
only to describe API compatibility and data import.
