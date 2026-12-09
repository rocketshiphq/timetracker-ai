# Time Tracker for iPhone

Native SwiftUI app for your self-hosted Time Tracker (a Toggl replacement). It shares one implementation of the models,
API client, offline queue, reminders and duration maths with the Mac app by depending on the `TimeTrackerCore`
library of the local Swift package in `../mac` (iOS 17 platform added to `mac/Package.swift`).

- Bundle ids: `<bundleId>` (app), `<bundleId>.widgets` (widgets + Live Activity), `<bundleId>.tests`
- App Group: `group.<bundleId>` (running entry, offline queue and cache shared with the widgets)
- iOS 17+, iPhone only

`<bundleId>` and the rest come from the organization config (`$TT_ORGANIZATION_FILE`, else `organization.json` at the repo
root; see `../organization.example.json`). `scripts/generate.sh` exports them for XcodeGen (`scripts/org-env.sh`):

| Config key | Becomes |
|---|---|
| `apple.bundleId` | `TT_BUNDLE_ID`: bundle ids, App Group, Keychain service (default `com.example.timetracker`) |
| `apple.teamId` | `TT_TEAM_ID`: `DEVELOPMENT_TEAM` (empty: pick a team in Xcode) |
| `apiBaseURL` | `TT_API_BASE_URL`: prefilled server in the Connect screen (empty: the user types it) |
| `webBaseURL` | `TT_WEB_BASE_URL`: "Open web app to connect" button (`<webBaseURL>/app/settings`; hidden when empty) |
| `apple.notaryKeyId` | `TT_ASC_KEY_ID`: default App Store Connect API key id for `testflight.sh` / `asc_check.py` |

The values are written into the generated project and Info.plists (`TTAppGroup`, `TTKeychainService`, `TTAPIBaseURL`,
`TTWebBaseURL`). Changing the bundle id after users have signed in signs them out (new Keychain service).

## Features

- **Connect**: open the web app, Profile, *Connect phone* (a `timetracker://connect?token=…&base=…` link opens the app and
  signs in), or paste a server URL + API token. The token is stored in the Keychain (shared access group for widgets).
- **Timer**: description autocomplete from past entries, project picker (search, grouped by client, colour dots), tags,
  billable, start / stop / continue, favourites, today's total.
- **Entries**: grouped by day with day totals, swipe to continue / delete / favourite, tap to edit, `+` for manual or
  back-dated entries (duration field accepts `1:30`, `45m`, `1.5`).
- **Week**: 7-day bar chart with hours, week navigation, tap a day to list its entries.
- **Offline**: every change is applied locally first and recorded in a persisted queue (App Group container) that replays
  in order with temp-id remapping; edits send `_base` (per-field merge, see `docs/API.md`). Live updates come from SSE
  (`/tt/v1/stream`) while the app is in the foreground, plus a full refresh each time it becomes active and when the
  network returns.
- **Widgets** (WidgetKit, small and medium): running timer with live `Text(timerInterval:)`, today's total that keeps
  counting, and an interactive Start / Stop button (App Intents).
- **Live Activity** (ActivityKit): lock screen banner and Dynamic Island (compact, minimal, expanded) with a Stop button
  (`LiveActivityIntent`). Started whenever the app sees a running timer.
- **Reminders** (local notifications): "don't forget to track" slots from the shared `reminder_*` preferences (none while
  a timer runs; re-planned when it starts or stops) and the leave-policy reminder from `/tt/v1/reminders/status`
  (heads-up when hours are missing, plus one hour before the deadline). Reminders are scheduled from the app, so they update
  whenever the app has been opened; there is no push or background refresh yet.

## Layout

```
project.yml          XcodeGen spec (the .xcodeproj is generated and git-ignored)
TimeTracker/         app: App/ (AppModel sync engine, services), Logic/ (pure, tested), Views/
Shared/              compiled into app and widgets: credentials, snapshot, intents, Live Activity attributes
Widgets/             widget + Live Activity UI
Tests/               iPhone unit tests (36)
scripts/             generate.sh, test.sh, testflight.sh, asc_check.py, seed-demo.py, make-icon.swift
```

## Build and test

```sh
brew install xcodegen          # once
cd ios
scripts/generate.sh            # writes TimeTracker.xcodeproj
open TimeTracker.xcodeproj     # or:
xcodebuild -project TimeTracker.xcodeproj -scheme TimeTracker -destination 'platform=iOS Simulator,name=<an iPhone>' build
scripts/test.sh [simulator udid]   # 36 iPhone tests on a simulator + the shared core tests (swift test, mac/)
```

Against a local backend:

```sh
cd ../backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port 8812 &
ios/scripts/seed-demo.py                       # demo entries for screenshots
xcrun simctl openurl <udid> 'timetracker://connect?token=demo-member-token-000000000000000&base=http://localhost:8812'
```

The simulator asks "Open in Time Tracker?" for custom URL schemes; confirm it (headless: `axe touch`). Local `http://`
servers work because the app allows local networking only (ATS `NSAllowsLocalNetworking`); production uses https.

## Release and TestFlight

Signing is automatic with an App Store Connect API key (`~/.appstoreconnect/private_keys/AuthKey_<keyId>.p8`; never
copy it into the repo). Set `ASC_ISSUER_ID` (and `ASC_KEY_ID` unless `apple.notaryKeyId` is configured).

1. One-time, developer.apple.com > Certificates, IDs & Profiles (API keys cannot do this):
   - Identifiers > "+" > **App Groups** > `group.<bundleId>`.
   - Open App IDs `<bundleId>` and `<bundleId>.widgets` (already registered, App Groups
     capability on) > App Groups > Configure > tick the group > Save.
2. One-time, App Store Connect > Apps > **+ New App**: platform iOS, name *Time Tracker*, bundle id
   `<bundleId>`, any SKU (for example `timetracker-ios`), primary language English (U.S.).
   `scripts/asc_check.py` reports whether the record exists (read-only; needs `pip install pyjwt cryptography requests`).
3. `scripts/testflight.sh` bumps the build number, archives and exports a signed `.ipa` into `build/export-<n>/`;
   `scripts/testflight.sh --upload` also uploads it (`xcodebuild -exportArchive` with `destination upload`). To upload an
   existing IPA instead:
   `xcrun altool --upload-app -f build/export-<n>/TimeTracker.ipa -t ios --apiKey <keyId> --apiIssuer <issuerId>`
4. Wait for processing (5-30 min) in App Store Connect > TestFlight. Internal testers can install straight away; external
   testing needs a beta review submission and a public link needs a group with that enabled, neither of which the scripts do.

Commit the build number bump (`CURRENT_PROJECT_VERSION` in `project.yml`) after each upload.
