# Time Tracker for Android

Native Android client for a self-hosted Time Tracker server. Kotlin, Jetpack Compose, Material 3, kotlinx.serialization, OkHttp, WorkManager, Glance. Source package `app.timetracker`, minSdk 26, compileSdk/targetSdk 36.

## Organization configuration

The build reads the organization file named by `TT_ORGANIZATION_FILE`, else `<repo root>/organization.json` (see `organization.example.json`):

- `android.applicationId` becomes the Android application id (default `com.example.timetracker`)
- `apiBaseURL` becomes `BuildConfig.DEFAULT_API_BASE`, the pre-filled server URL (default empty, so the user types it)
- `webBaseURL` becomes `BuildConfig.WEB_BASE`
- `organizationName` becomes `BuildConfig.ORGANIZATION_NAME`, shown on the connect and About screens (default `Time Tracker`)

The file is optional: without it the app builds with the neutral defaults above.

## Features

- Connect with the `timetracker://connect?token=...&base=...` link from the web Profile page (the app asks for confirmation first) or paste server URL + token. The token is stored in EncryptedSharedPreferences (Android Keystore).
- Timer: description autocomplete from past entries, project picker grouped by client with colours, tags, billable, start / stop / continue.
- Day-grouped list with totals, week view with daily bars and older-week loading, manual and back-dated entries, edit, delete, favourites.
- Offline-first: every change is applied locally (negative temp ids), queued in DataStore and replayed in order by WorkManager when the network returns. Edits send `_base` for per-field merge (docs/API.md).
- Live updates over SSE (`/tt/v1/stream`) while the app is in the foreground, plus a 15-minute periodic WorkManager sync.
- Ongoing notification with chronometer and a Stop action while a timer runs.
- Home-screen widget (Glance): running timer with live chronometer, today's total, Start / Stop.
- Reminders (WorkManager + notifications): leave-policy deadline from `/tt/v1/reminders/status` (next working day deadline set by your server's leave policy) and the "don't forget to track" window from your web preferences.
- Pomodoro state machine ported from the Mac core (logic and tests only; no UI yet).

## Build

```
cd android
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
cp local.properties.example local.properties   # sdk.dir, gitignored
./gradlew assembleDebug
```

## Test

```
./gradlew testDebugUnitTest          # 76 JVM tests (logic, API client with MockWebServer, repository, view model)
```

Optional contract test against a real backend (demo data only):

```
(cd ../backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8813) &
TT_LIVE_URL=http://localhost:8813 TT_LIVE_TOKEN=demo-member-token-000000000000000 ./gradlew testDebugUnitTest --tests '*LiveBackendTest*'
```

Emulator smoke run (headless AVD `TimeTrackerAVD`, API 35 arm64; local demo backend on :8813; writes `docs/screenshots/android-*.png`):

```
./gradlew assembleRelease -PREQUIRE_RELEASE_SIGNING=true
scripts/android-smoke.sh
```

It installs the APK, opens the connect deep link, confirms, starts and stops a timer through the UI, and checks the result through the API. From the emulator the host is `http://10.0.2.2:8813` (cleartext is allowed only for 10.0.2.2 and localhost).

## Release

1. Bump `versionCode` / `versionName` in `app/build.gradle.kts`.
2. `./gradlew testDebugUnitTest assembleRelease -PREQUIRE_RELEASE_SIGNING=true` (needs the keystore, see `docs/SIGNING_KEYSTORE.md`).
3. `mkdir -p dist && cp app/build/outputs/apk/release/app-release.apk dist/TimeTracker-<version>.apk` (`dist/` is gitignored).
4. `apksigner verify --print-certs dist/TimeTracker-<version>.apk` and compare the SHA-256 digest.

Distribution: host the signed APK wherever your organization distributes apps. Nothing is uploaded by this repo.

## Layout

- `app/src/main/kotlin/.../data` models, API client, offline queue, repository, reminder and totals logic (no Android types, JVM-testable)
- `.../ui` Compose screens and `MainViewModel`; `.../work` WorkManager workers and notifications; `.../widget` Glance widget
- `scripts/` emulator smoke test; `docs/` signing notes
