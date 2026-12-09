# Time Tracker for Mac

Menu bar app for your self-hosted Time Tracker (a replacement for Toggl Track). Swift package, macOS 14+, AppKit + SwiftUI, Sparkle 2 updates. It talks to the Toggl v9 compatible API plus the `/tt/v1` extensions described in [`../docs/API.md`](../docs/API.md).

Install (teammates): [`../docs/INSTALL.md`](../docs/INSTALL.md). Shipping a release: [`../docs/RELEASING.md`](../docs/RELEASING.md).

## Layout

| Path | What |
|---|---|
| `Sources/TimeTrackerCore` | Pure logic (Foundation only): models, API client, duration formatting/parsing, offline queue with temp-id remapping, idle detector + resolver, reminder schedule and leave-policy deadlines, pomodoro state machine, AutoTracker rules, timeline aggregation/store, SSE parser |
| `Sources/TimeTracker` | The app: status item + popover, windows, services (idle, shortcuts, notifications, timeline recorder, calendar, Sparkle) |
| `Tests/TimeTrackerCoreTests` | Unit tests, JSON fixtures (sanitized backend shapes) and live-backend integration tests |
| `Resources` | `Info.plist` (neutral placeholders; `timetracker://` URL scheme), entitlements |
| `scripts` | `build.sh` (dev build), `release.sh` (signed, notarized DMG + appcast), `integration-test.sh`, `make-icon.swift` |

## Organization configuration

Everything organization-specific comes from one JSON file: `$TT_ORGANIZATION_FILE`, else `organization.json` at the repo root (see `../organization.example.json`). `scripts/build.sh` copies the values into the built app's `Info.plist`; the source `Info.plist` stays neutral. The file is optional: without it the app builds as `com.example.timetracker`, with no default server and automatic updates off.

| Key | Used for |
|---|---|
| `apple.bundleId` | `CFBundleIdentifier` (also the Keychain service, so changing it signs users out) |
| `apple.copyright` | `NSHumanReadableCopyright` |
| `apple.appcastURL`, `apple.sparklePublicKey` | `SUFeedURL`, `SUPublicEDKey`. Both must be set, otherwise Sparkle is disabled. `TT_APPCAST_URL` overrides the URL |
| `apiBaseURL`, `webBaseURL` | `TTAPIBaseURL`, `TTWebBaseURL`: browser sign-in (`<webBaseURL>/app/desktop-sign-in`). Unset hides it; manual server + token connect always works |
| `organizationName` | `TTOrganizationName`, shown on the sign-in button |
| `apple.notaryProfile`, `apple.notaryKeyId` | `scripts/release.sh` notarization (`TT_NOTARY_PROFILE` / `TT_NOTARY_KEY_ID` override) |

## Build and run

```bash
cd mac
swift build && swift test            # unit tests (+ integration tests if a backend is running, else skipped)
scripts/build.sh                     # -> dist/Time Tracker.app (Apple Development signed, else ad hoc)
open "dist/Time Tracker.app"
```

Local backend for testing (fake demo data, token `demo-member-token-000000000000000`):

```bash
cd backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port 8765
cd mac && scripts/integration-test.sh          # TT_INTEGRATION_BASE=http://127.0.0.1:PORT to use another port
```

Connect the app to it: `open "timetracker://connect?token=demo-member-token-000000000000000&base=http://127.0.0.1:8765"` and confirm the dialog. Other debug links: `timetracker://settings`, `://entries`, `://timeline`, `://show`.

## Features

- **Sign-in**: no passwords. `timetracker://connect?token=…&base=…` (from the web Profile page) or paste a token and server URL in Settings. The token lives in the Keychain; `GET /api/v9/me` provides the name.
- **Menu bar**: stopwatch plus running time (h:mm, optionally the description). The window has description autocomplete from recent entries, a project picker (search, client grouping, colour dots), tags, billable, Start/Stop, Continue latest, favorites, today's entries with continue buttons, today and week totals, goals progress, shared-entry invitations (Accept/Decline), calendar events, Pomodoro controls, Open web app, Settings, Check for Updates, Quit. Right-click the icon for a quick menu.
- **Manual entries**: date, start/end or duration, project, tags, billable, "set start to last stop time"; edit and delete the last 7 days. If the workspace requires fields (HTTP 400 "Fill out the required fields…") the message is shown and the timer keeps running / the form stays open.
- **Idle detection**: system idle time, sleep/wake and screen lock. After the threshold (default 5 min) the return dialog offers Keep, Discard, Discard and continue, or Start a new entry for the idle time (split). Sleep behavior: treat as idle (default), ignore, or stop the timer at sleep. Decision logic: `IdleDetector` / `IdleResolver` in Core.
- **Sync**: polls `/me/time_entries/current` and `?since=` every 15 s while running (60 s idle), immediately on wake and network change, and listens to the `/tt/v1/stream` server-sent events while the window is open or a timer runs (polling remains the fallback).
- **Offline**: start/stop/create/update/delete are applied locally, queued in `~/Library/Application Support/Time Tracker/offline-queue.json` with temp ids and replayed in order; status Synced / Syncing / Offline / Sync failed (retry or discard the blocking change).
- **Reminders**: "Don't forget to track" (interval, hours, weekdays; Start / Continue latest / Snooze actions), leave-policy deadline reminders from `/tt/v1/reminders/status` (when due, and one hour before, with the 12 PM CET / 2 PM IST label), and a "Start tracking <event>?" reminder when a calendar event starts with no timer running. Preferences sync via `/api/v9/me/preferences`.
- **Shortcuts**: toggle timer (⌃⌥T) and show window (⌃⌥⇧T), configurable, through an Accessibility-gated event tap (as in Jot).
- **Pomodoro**: focus/break (25/5), auto-start options, system sounds, optional break tracking.
- **Timeline + AutoTracker** (opt-in, local only): frontmost app and window title every 30 s, 14 days kept, select a span and create an entry. Rules (`autotracker_rules`) post "Start tracking <project>?" when a window matches and no timer runs.
- **Calendar** (opt-in, EventKit): today's events with Start / Add entry.
- **Settings**: account, idle, reminders, shortcuts, Pomodoro, timeline/AutoTracker, calendar, start at login, show in Dock, Sparkle (automatic checks, beta channel).

## Privacy

Timeline samples never leave the Mac. Calendar events are read locally and only become entries when you ask. The only network peer is your Time Tracker server (and the update feed).

## Not covered by automated tests

Physical delivery of global shortcuts (needs Accessibility), real idle/sleep/lock transitions, notification actions, and EventKit prompts were exercised only through unit tests of their logic.
