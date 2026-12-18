# Time Tracker for Windows

The Windows companion of the Time Tracker web app and Mac app: tray icon with the running time, a resizable desktop workspace, idle detection, reminders, Pomodoro, global shortcuts, an offline queue and live updates. It talks to the same API as everything else (`docs/API.md`: Toggl v9 compatible plus `/tt/v1`, HTTP Basic `<api_token>:api_token`).

**Status: 1.1.0 verified on Windows 11 ARM64 using x64 emulation.** The NSIS installer launched the app and created desktop and Start menu shortcuts. A native tray test stopped a running timer and synced the entry. The installed app passed 35 smoke checks against a demo backend, including live sync, offline replay and encrypted token storage. The updater installed 1.1.0 over 1.0.0 on quit using a private test feed. The checklist below records remaining platform checks.

## Stack

- Electron 45 (Chromium, Node), plain JavaScript, no bundler. Only runtime dependency: `electron-updater`.
- `electron-builder` 26 builds a per-user NSIS x64 installer (`TimeTracker-Setup-<version>.exe`) from macOS without Wine.
- Pure logic lives in `src/core/` (no Electron imports) and is unit-tested with Node's test runner. It is ported from the Mac app (`mac/Sources/TimeTrackerCore`): idle decisions, offline queue with temp ids, reminders incl. leave-policy deadlines, Pomodoro.

```
src/core/      duration, idle, queue (+ApiError, _base), reminders, pomodoro, sse, api client, entries, connect-url, tz
src/main/      main.js (tray, windows, shortcuts, protocol, updater, IPC), controller.js (state + sync), services.js (idle, reminders, pomodoro), store.js (settings, queue, token), preload.js
src/renderer/  index.html, app.js, styles.css, idle.html
scripts/smoke.js   end-to-end smoke test that drives the real UI over the DevTools protocol
test/          node:test unit tests
electron-builder.config.js
```

## Develop

Needs Node 20+ (tested with Node 26).

```bash
cd windows
npm install
# Electron's binary download is a postinstall script; if npm skipped it (allow-scripts policy):
node node_modules/electron/install.js

npm test                   # unit tests (62)
npm start                  # run the app (works on macOS/Linux/Windows)
```

Local backend with fake demo data (use any free port; demo member token below):

```bash
cd backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port 8811
cd windows && npm start     # Connect: server http://127.0.0.1:8811, token demo-member-token-000000000000000
```

Plain `http://` server URLs are accepted only for `localhost` / `127.0.0.1`; everything else must be `https://`.

### Smoke test

```bash
# against a freshly started local backend (see above)
node scripts/smoke.js --api http://127.0.0.1:8811 --token demo-member-token-000000000000000 [--shots ../docs/screenshots] [--plaintext]
```

For an installed Windows check, quit Time Tracker first and append `--installed "C:\absolute\path\to\Time Tracker.exe"` to the smoke command. Use the installed executable, not the setup program. The test checks the packaged version against `package.json`. When prompted, confirm the local demo server in the app within 90 seconds.

It launches Electron with a throw-away user-data directory, drives the real UI (connect with a wrong then the right token, start/stop, manual entry, edit, delete, live update from another client, offline queue + replay + `_base` merge through a proxy it switches off and on, `timetracker://connect` link via a second launch, settings), confirms every result through the API, and writes `windows-*.png` screenshots (demo data only). Pass `--plaintext` only if macOS blocks `safeStorage` (sets `TT_DEV_PLAINTEXT_TOKEN=1`, dev builds only). Start from a fresh backend: leftover running entries change what the UI shows.

Dev-only environment variables: `TT_USER_DATA` (user-data dir), `TT_TEST_AUTOCONFIRM=1` (skip the confirm dialog for connect links, ignored in packaged builds), `TT_DEV_PLAINTEXT_TOKEN=1`, `TT_UPDATE_URL` (override the update feed).

## Build the Windows installer (from macOS or Windows)

```bash
cd windows
npm install
npm test
npm run dist:win
```

## Organization configuration

Everything specific to your deployment comes from one JSON file: `TT_ORGANIZATION_FILE` if set, else `organization.json` at the repository root (copy `organization.example.json` and edit it). The Windows app uses these keys:

| Key | Used for |
|---|---|
| `apiBaseURL` | Default server URL pre-filled on the connect screen, and the API used by "Sign in with your work account". |
| `webBaseURL` | Web app opened by Reports / Profile / tray, and the browser sign-in page. |
| `organizationName` | Display name. |
| `windows.appId` | Windows AppUserModelId and installer app id (default `com.example.timetracker`). |
| `windows.updateURL` | Auto-update feed (`latest.yml` location). Empty: auto-update disabled. `TT_UPDATE_URL` overrides at run time. |
| `windows.author`, `windows.copyright` | Installer metadata. |

`npm run dist:win` and `npm run pack:win` first run `scripts/prepare-organization.js`, which writes `windows/organization.json` (git-ignored) so the values are packaged with the app. `npm start` reads the repo-root file directly. With no file, the app has no default server (users type it or paste a token), no work sign-in button and no update feed.

Output in `windows/dist/` (git-ignored):

| File | What |
|---|---|
| `TimeTracker-Setup-<version>.exe` | NSIS installer (a 32-bit installer stub; it installs the x64 app) |
| `TimeTracker-Setup-<version>.exe.blockmap` | block map for differential updates |
| `latest.yml` | update manifest: version, file name, size, sha512 |
| `win-unpacked/` | the unpacked x64 app (`Time Tracker.exe` is PE32+) |

Verify: `file dist/win-unpacked/"Time Tracker.exe"` says `PE32+ executable (GUI) x86-64`; `file dist/TimeTracker-Setup-*.exe` says `Nullsoft Installer self-extracting archive`; the `sha512` in `latest.yml` equals `openssl dgst -sha512 -binary dist/TimeTracker-Setup-<v>.exe | base64`.

Notes:

- `electron-builder.config.js` sets `win.signExecutable: false` (no certificate). The exe icon and version info are still applied without Wine. If you would rather skip all exe editing, use `signAndEditExecutable: false` (the exe then keeps Electron's icon).
- The one-click installer is per-user (`perMachine: false`). It installs to `%LOCALAPPDATA%\Programs\timetracker-windows`, creates Start menu and desktop shortcuts, and registers the `timetracker://` protocol for the current user.
- Electron and the NSIS tools are downloaded from GitHub on first build and cached in `~/Library/Caches/electron*`.

## Release

1. Bump `version` in `windows/package.json` (semver; the installer name and `latest.yml` follow it).
2. `npm test && npm run dist:win`.
3. Smoke-test the installer on a Windows machine (checklist below).
4. Upload (installer and blockmap first, `latest.yml` **last**, so clients never see a manifest that points to a missing file). **Do not run these until you intend to publish:**

```bash
cd windows/dist
V=1.0.0
# Example with Google Cloud Storage; any static host works.
gcloud storage cp "TimeTracker-Setup-$V.exe" "TimeTracker-Setup-$V.exe.blockmap" gs://<your-bucket>/<path>/
gcloud storage cp latest.yml gs://<your-bucket>/<path>/latest.yml --cache-control=no-cache
```

Keep older installers on the host: delta updates and rollbacks use them.

### Update feed

- The feed URL is `windows.updateURL` in the organization configuration (see above). It is baked into the app (`resources/app-update.yml`, from `publish`, which `electron-builder.config.js` adds only when a URL is set). It must serve `latest.yml` and the installer publicly (no login). After the first upload, check that `curl -sI <updateURL>latest.yml` returns 200 with `Cache-Control: no-cache`.
- With no `windows.updateURL`, the build has no update feed and automatic updates are disabled.
- The app checks 15 seconds after start, every hour, and shortly after the PC wakes (Settings > About & updates has the switch and a manual check; the tray menu has **Check for updates**). It downloads in the background, then offers **Restart now** or **Later**. Restart is disabled while a timer is running; the existing install-on-quit behavior remains. Updates are only checked in the installed app.
- To test updates without publishing: serve `dist/` with any static server and start a packaged build with `TT_UPDATE_URL=http://127.0.0.1:8000/`. Use a higher version number than the installed build.
- Unsigned builds update fine because `verifyUpdateCodeSignature` is `false`. **Remove that line once builds are signed** so updates are verified against the publisher name.

## Code signing

No Windows certificate exists, so builds are **unsigned**. `signtoolOptions` and `azureSignOptions` are deliberately absent from `electron-builder.config.js`.

Unsigned installers trigger Microsoft Defender SmartScreen ("Windows protected your PC"). Users click **More info**, then **Run anyway** (documented for the team in `docs/INSTALL.md`). SmartScreen reputation also applies to unsigned files and resets with every new file hash.

To sign, your organization needs one of:

1. **Azure Trusted Signing** (now called Artifact Signing; cheapest, no hardware token). Needs: an Azure subscription; a *Trusted Signing account* in a supported region; **identity validation** of the organization (legal entity details, a few days to weeks; organizations need roughly three years of verifiable history, otherwise use an OV certificate); a *certificate profile* (Public Trust); a service principal (app registration) with the role *Trusted Signing Certificate Profile Signer* on that account. Then in `electron-builder.config.js` replace `signExecutable: false` with:

   ```js
   win: {
     azureSignOptions: {
       publisherName: '<exact subject CN of the validated identity>',
       endpoint: 'https://eus.codesigning.azure.net', // region endpoint of the account
       certificateProfileName: '<certificate profile name>',
       codeSigningAccountName: '<trusted signing account name>',
     },
   }
   ```

   and export `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` while building. Signing needs the Azure/Windows signing tooling electron-builder downloads (`Invoke-TrustedSigning`), which runs on **Windows** (build the release on a Windows machine or a Windows CI runner; macOS cross-builds cannot sign with it).

2. **An OV or EV code-signing certificate** from a CA (DigiCert, Sectigo, SSL.com, ...). Since 2023 the CAs ship the private key on a hardware token or an HSM / cloud-signing service, so the certificate cannot simply be exported to a `.pfx` file. EV gives immediate SmartScreen reputation; OV builds reputation over time. With a `.pfx` (some cloud HSMs still provide one) use:

   ```js
   win: {
     signtoolOptions: {
       certificateFile: './secrets/timetracker.pfx', // never commit this
       // password via env CSC_KEY_PASSWORD
       signingHashAlgorithms: ['sha256'],
       publisherName: ['<your organization>'],
     },
   }
   ```

   For a token/HSM/cloud service use the CA's signtool integration via `signtoolOptions.sign: ./scripts/sign.js` (a custom sign hook that calls the vendor tool), and build on Windows.

After signing: delete `verifyUpdateCodeSignature: false`, set `publisherName` to the exact certificate subject, rebuild, and check with `Get-AuthenticodeSignature` (Windows) that Status is `Valid`.

## Features

| Area | Behaviour |
|---|---|
| Tray | Icon (red dot while running), tooltip `Time Tracker: 1:05:09 description` updated every second, menu: start / stop / continue, today's entries (click to continue), open window, open web app, settings, check for updates, quit. Left click toggles the window. Closing the window hides it to the tray. Opening from Start brings the Timer workspace forward. |
| Main window | Timer, Reports (opens in the browser), and Settings navigation. New timers and manual entries default to billable. Description autocomplete, project and tag selectors, clock, and start / stop. Running descriptions save in place. **Start another timer** opens a separate composer. Zoom in and drag across empty calendar time to add an entry with minute precision. Use **Split entry** to split a synced entry at a chosen minute, including a running timer. Day list (14 days back, `‹ ›`) with totals, continue, edit, delete. Manual / back-dated entry form (date, start, end, or a typed duration such as `1h 30m`). |
| Idle | `powerMonitor.getSystemIdleTime` every 5 s plus `suspend`, `resume`, `lock-screen`, `unlock-screen`. Threshold and on/off come from the account preferences (`idle_detection`, `idle_minutes`); sleep/lock behaviour (count as idle, ignore, stop at sleep) is local. On return a dialog offers: keep, discard, discard and continue, add idle time as a new entry (`<description> - Idle`). Logic: `src/core/idle.js`. |
| Reminders | Track reminder (`reminder_*` preferences: interval, window, weekdays) via native notifications when nothing runs. Leave-policy reminder from `GET /tt/v1/reminders/status` (every 10 min and on wake): "Log your time" when due, "One hour left" before the deadline (12 PM CET / 2 PM IST next working day), each shown once. |
| Shortcuts | Toggle timer `Ctrl+Alt+T` (stop, or continue the last entry), show window `Ctrl+Alt+Shift+T`; both configurable in Settings; conflicts are reported. |
| Pomodoro | Focus / break machine (`pomodoro_*` preferences), notifications and a beep, optional break tracking and auto-start. |
| Offline | Timer starts, stops and edits are applied locally, then queued in `%APPDATA%\Time Tracker\queue.json` and replayed in order (temp negative ids remapped, start+stop coalesced, edits send `_base` so a replay never overwrites newer server values). Status pill: Synced / Syncing / Offline · N queued / Sync failed with Retry and Discard. |
| Live updates | `GET /tt/v1/stream` (SSE), reconnecting with the last event id; falls back to polling every 30 s when the stream keeps failing; a 5 min safety refresh runs regardless. |
| Account | Connect by pasting server URL + token (Profile page), or via `timetracker://connect?token=…&base=…` (asks for confirmation). Token stored with Electron `safeStorage` (DPAPI on Windows) in `credentials.json`; if encryption is ever unavailable the token is kept in memory only. |
| Start at login | Settings > General (`--hidden` start to the tray). |

User data: `%APPDATA%\Time Tracker\` (`settings.json`, `queue.json`, `credentials.json`).

Not in this version: AutoTracker, Timeline, calendar integration, Windows-specific toast action buttons, a "running" overlay on the taskbar.

## Windows verification checklist

- [x] Installer runs, the app starts, and the desktop shortcut shows the stopwatch icon.
- [x] Closing the window keeps the timer running. The tray menu shows the running time, stops the timer and quits the app.
- [ ] Verify the tray tooltip and left-click toggle on Windows.
- [x] The app connects with a token. Windows opens `timetracker://connect?...` in the app and displays the connection confirmation.
- [x] `credentials.json` stores the token encrypted with Windows DPAPI.
- [ ] Notifications appear (track reminder, leave reminder, Pomodoro); clicking opens the window.
- [ ] Idle: leave the PC for the threshold, return, dialog appears; lock (Win+L) and sleep behave per setting.
- [ ] Ctrl+Alt+T toggles the timer from another app.
- [x] An interrupted connection queues start, stop and edit actions. When it returns, the app replays the queue and reconciles changes with the server.
- [ ] Start at login works; uninstall removes the app (user data stays).
- [x] Version 1.0.0 downloads 1.1.0 from a private feed and installs it on quit. The updated app opens from its Start menu shortcut.
