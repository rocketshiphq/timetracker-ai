# Self-hosting Time Tracker

This guide deploys the backend and web app to Google Cloud (Cloud Run, Firestore, Identity-Aware Proxy) and
points the native apps and the browser extension at it. Configure your organization first
([organization-configuration.md](organization-configuration.md)); every step below reads `organization.json`.

## 1. Google Cloud project

You need a project with billing, the `gcloud` CLI signed in as a project owner, and:

- a Firestore database in Native mode (`gcp.firestoreDatabase`, `(default)` unless you created a named one);
- an Artifact Registry Docker repository named `cloud-run-source-deploy` in `gcp.region`;
- these Secret Manager secrets, which `scripts/deploy.sh` attaches to both services:

| Secret | Value |
|---|---|
| `timetracker-anthropic-api-key` | Anthropic API key for the optional AI insights (any placeholder disables them). |
| `timetracker-state-secret` | Random string for signing OAuth state (`openssl rand -hex 32`). |
| `timetracker-token-enc-key` | Fernet key for stored calendar refresh tokens (`python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`). |
| `timetracker-google-oauth-client-id`, `timetracker-google-oauth-client-secret` | Optional Google Calendar integration (Web OAuth client, redirect `<web>/tt/v1/calendar/google/callback`). |
| `timetracker-slack-signing-secret` | Optional `/timer` Slack command (render `slack/manifest.yml` with `scripts/organization.py render slack/manifest.yml`). |

## 2. Deploy

```sh
scripts/firestore-indexes.sh   # once; index builds run asynchronously
scripts/deploy.sh              # builds the image, deploys timetracker-api (public, token auth) and timetracker-web (IAP)
```

`timetracker-web` sits behind IAP and admits `domain:<allowedEmailDomain>`. Open the printed web URL and
sign in with a company account. Put the two service URLs into `apiBaseURL` and `webBaseURL` (a custom domain
mapped to the services also works) before building the clients.

The optional portal mode (`portal.*` and the `TIMETRACKER_BRIDGE_SECRET` environment variable) lets an
existing single sign-on site mount the web app under a path and sign each request instead of IAP.

## 3. Create the workspace

A new database is empty. Create the company workspace and its first admin:

```sh
TT_STORE=firestore .venv/bin/python tools/bootstrap.py --admin-email you@example.com
```

Colleagues at the same domain join as members on their first sign-in; admins manage people, projects,
clients and rates in the web app's admin pages. External guests need an invitation.

### Moving from Toggl Track instead

`tools/migrate.py` copies a Toggl workspace's full history (read-only on Toggl, quota-aware, resumable):

```sh
export TOGGL_API_TOKEN=...            # an admin's Toggl API token (or TOGGL_ENV_FILE=/path/to/.env)
# set toggl.workspaceId, and defaultWorkspaceId to the same id, in organization.json
TT_STORE=firestore .venv/bin/python tools/migrate.py metadata
TT_STORE=firestore .venv/bin/python tools/migrate.py entries
.venv/bin/python tools/reconcile.py --tt-token-file /path/to/token   # compare per user, project and month
```

Import once, at cutover. Imported ids are Toggl's, so existing Toggl API clients keep working against `apiBaseURL` with a Time Tracker
token (`tools/issue_token.py <email>`, or the web app's Profile page).

## 4. Clients

Each client reads `organization.json` when you build it; see the README in each folder.

| Client | Build | Notes |
|---|---|---|
| Mac | `mac/scripts/build.sh`, `mac/scripts/release.sh VERSION` | Developer ID signing and notarization need your team's certificate and `apple.notary*`. Updates need `apple.appcastURL` and `apple.sparklePublicKey` (generate the key pair with Sparkle's `generate_keys`). |
| Windows | `cd windows && npm ci && npm run dist:win` | Publishes `latest.yml` and the installer to whatever host serves `windows.updateURL`. Unsigned unless you add a certificate (see `windows/README.md`). |
| Android | `cd android && ./gradlew assembleRelease` | Release signing from `~/.timetracker-android/keystore.properties` (`android/docs/SIGNING_KEYSTORE.md`). |
| iPhone | `cd ios && scripts/generate.sh`, `scripts/testflight.sh` | Needs `apple.teamId`, the app group `group.<bundleId>` and App Store Connect API credentials. |
| Chrome extension | `python3 extension/scripts/package.py --output extension.zip` | The image built by `scripts/deploy.sh` already serves a configured copy from the web app's download link. |

## 5. Verify

```sh
.venv/bin/python tools/smoke.py <apiBaseURL> /path/to/token-file
```

The smoke test checks health, authentication, projects and the report endpoints with your own token, which it
reads from a file and never prints.

## Policies you may want to change

- Hourly rates are hidden from every app user by default (`TT_HIDE_HOURLY_RATES`).
