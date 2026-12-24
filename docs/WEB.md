# Time Tracker web app

The web app is the browser client for the Time Tracker backend. It doubles as the mobile and Windows client (installable as a PWA) and works offline for the timer. It is plain HTML, CSS and ES modules: no build step, no npm dependencies, no CDN.

## Run it

```
cd backend
TT_STORE=memory TT_SEED=demo TT_MODE=web TT_ORGANIZATION_FILE=tests/organization.json TT_DEV_USER_EMAIL=admin@example.com \
  ../.venv/bin/uvicorn app.main:app --port 8765
# open http://localhost:8765/   (member@... for the non-admin view, india@... for an IST user)
```

The backend serves `web/` as `/static/*`, `/` and `/app/*` as `index.html`, plus `/sw.js` and `/manifest.webmanifest`. Calls are same-origin. In production the web service sits behind Google IAP, so there is no login screen: `GET /tt/v1/session` returns the user, and a 403 shows the reason workspace access was denied. Demo entries are in the week of 2026-09-14 (`/app/track?view=week&date=2026-09-16`).

A verified email at the configured company domain (`allowedEmailDomain`, through IAP or the optional sign-in portal) grants member access to the company Time Tracker workspace on first use, including for previously inactive members. Time Tracker records the first company sign-in on the tracker profile and reuses an existing matching profile for historical entries. External guests still need an invitation.

Before deploying to Firestore, run `scripts/firestore-indexes.sh` and check that the carry-in and project-total indexes are ready. The script submits index creation asynchronously.

Tests: `node --test web/tests` (pure logic only; `web/tests/index.js` loads every `*.test.mjs` so the directory form works on current Node, which no longer recurses into directories by itself).

## Architecture

```
web/index.html        shell (top bar, #view, #toasts, #banners)
web/sw.js             service worker: app shell cache, network-first for /static, never caches API calls
web/css/              app.css (tokens, light/dark, components) + tracker.css, reports.css, admin.css
web/js/app.js         boot: session -> prefs -> meta -> services -> router
web/js/router.js      History API router for /app/<section>/<sub>; views export mount(el, info) -> cleanup
web/js/api.js         fetch wrapper (JSON-string errors -> ApiError, network failures flagged), file downloads
web/js/state.js       session, workspace, preferences, projects/clients/tags/tasks/favourites, boot cache
web/js/ui.js          h() DOM builder, dialogs (<dialog>, never alert/confirm/prompt), toasts, popovers, menus
web/js/data.js        time entry cache + optimistic mutations + offline queue + sync
web/js/views/         tracker (timer page), settings, reports, dashboard, admin
```

Pure, DOM-free modules (unit tested): `time.js` (zone-aware day/week maths, DST safe), `duration.js`, `entries.js` (grouping, autocomplete, quick search, validation), `layout.js` (calendar columns, overlaps, drag snapping), `queue.js` (offline queue + replay with temporary ids), `reminders.js`, `shortcuts.js`, `idle.js`, `pomodoro.js`, `reports/*.js`, `admin/logic.js`.

All "local day" maths uses the user's profile time zone (not the browser's), so lists, calendar, reminders and reports agree with the server.

### Offline and sync

- Timer start/stop, manual entries, edits and deletes made offline are applied locally with temporary ids (`tmp-*`) and stored in IndexedDB (localStorage fallback). They replay in order when the connection returns; ids are mapped as creates succeed. A failed operation (for example a lock error) is dropped with a toast so it cannot block the rest.
- The last session, preferences, projects/clients/tags and recent entries are cached in localStorage, so the app can start with no network.
- The top bar shows Offline (n queued) / Syncing / Synced.
- While the tab is visible the app polls `GET /api/v9/me/time_entries?since=<epoch>` every 15 s (also on focus), so a timer started on the Mac shows up here, including deletions.

## Features

- Timer bar: description autocomplete from earlier entries (fills project, tags, billable), searchable project picker grouped by client with tasks, `@` opens projects and `#` opens tags, billable toggle, live duration in the bar and `document.title`, discard with undo, continue any entry, optional confirmation when a timer is already running (preference `running_entry_warning`).
- Manual mode (`m`): date, start, end or duration (`1h 30m`, `1:30`, `1.5`, `90`), "Last stop" helper, validation, server error text (for example lock messages) shown inline. Past midnight ends roll to the next day.
- List view by day with day and week totals, inline editing (description, project, tags, billable, times, duration), delete with undo toast, duplicate, split, favourites, bulk select with bulk project/tags/billable/delete, overlap warnings, and "Submit week" for approval.
- Calendar week and day views (`v` cycles list/week/day): drag to create, drag to move (also across days), drag edges to resize, 15 minute snap, click to edit, today line, working week toggle, optional calendar event overlay (dashed blocks, "Copy as time entry").
- Shortcuts (can be turned off in Settings): `n s c m v 1-9 t ? ArrowLeft/Right`, `Ctrl/Cmd+K` quick search of entries, projects and actions.
- Favourites bar (add from an entry menu, start with a click or `1-9`, reorder, remove).
- Reminders: hours reminder from `/tt/v1/reminders/status`, a dated Add time link and a link to the configured leave page (`leaveURL`), optional browser notifications on the configured weekdays and hours when no timer runs.
- Idle detection: Idle Detection API when the browser permits it, otherwise no input/tab inactivity for `idle_minutes`. On return: Keep, Discard (stop at idle start), Discard and continue, or Add idle time as a new entry (split at idle start; the idle part becomes its own stopped entry).
- Pomodoro widget (top bar): focus session starts a timer, notifies at the end, optional break entries.
- Reports: Summary (bar chart by day, donut and table by project/user/client/task/tag with sub-grouping), Detailed (paged, group similar, ordering), Weekly grid; filters (presets, custom range, users, groups, projects, clients, tags, billable, description) kept in the URL; CSV/XLSX/PDF export; saved reports, run, share link and stop sharing. Charts are hand-written SVG.
- Dashboard: totals, by day, by project, by user, who is tracking now, team today.
- Admin (only for workspace admins): members, invite by email (no email is sent; the person signs in with Google), groups, projects (templates, archive, members with rates, tasks with estimates, project dashboard), clients, tags, workspace settings (lock date, team visibility, defaults, rounding), approvals, tracking alerts, profitability, team reminders, webhooks, audit log, CSV import with dry run.
- Settings: time zone, formats, first day of week, theme, shortcuts, idle, reminders and days of leave, Pomodoro, calendar feeds (explains Google Calendar's "Secret address in iCal format"), API token (shown once, copy), Connect Mac app (opens the returned `timetracker://connect?...` URL) and Connect Chrome extension (token labelled `extension`).

## Verified in a real browser (headless Chrome driven over CDP, demo data)

Timer start/stop (title and bar tick), `s`/`m`/`1`/`?`/`Ctrl+K` shortcuts, autocomplete filling project and tags, `@` project picker and `#` tag picker, manual back-dated entry and its validation errors, list inline edit, delete and undo, favourites, bulk edit, overlap markers, split dialog, week view with drag create, drag move and drag resize (snapping), calendar event overlay (with a stubbed events response) and copy to entry, idle dialog (add as new entry path, server verified), Pomodoro focus to break transition with break tracking, offline start/stop queued and replayed on reconnect (server verified), offline reload from the service worker and boot cache, 403 page, member and India-user views, no console errors on every route, no horizontal scroll at 390px. Screenshots are in `docs/screenshots/web-*.png`.

## Not verified / known gaps

- The Idle Detection API itself (needs a real permission prompt and OS idle state); only the fallback and the dialog paths were exercised.
- Browser notifications (reminders, Pomodoro): the permission flow and delivery were not exercised in headless Chrome.
- Calendar feeds were tested only with a stubbed events response; the backend fetches the real ICS over HTTPS.
- Drag on touch screens is intentionally disabled in the calendar (tap to edit, use the list or manual mode on phones); mouse drag only.
- Installing as a PWA and the `timetracker://` hand-off to the Mac app were not exercised.
- Safari and Firefox were not tested; Chrome only.
- Offline edits of entries that were created on the server by another device while offline are last-write-wins.

## Feature-parity additions

- **Live updates:** `EventSource` on `/tt/v1/stream?since=`; changed entries (and deletions) are merged immediately. Hidden tabs close the stream without stopping timers. Visible tabs resume from the last event ID and sync missed entries. If the connection fails, the tab retries after 5 s and polls every 15 s while visible and online.
- **Shared entries:** "Share" in the calendar entry editor picks teammates and calls `.../time_entries/{id}/share`. Incoming invitations (`/tt/v1/me/entry_invitations`, refreshed every minute) appear as banners with Accept / Decline.
- **Goals:** panel above the toolbar with progress bars (daily/weekly, at least/at most, optional projects, tags, billable); create and delete.
- **Required fields:** Admin > Workspace settings has Project / Description / Tags / Task checkboxes (`required_fields`). The session's `required_fields` drives inline validation on stop and manual add (message `Fill out the required fields: ...`); other server 400s are shown as-is.
- **Timesheet view:** a fourth view (List / Week / Day / Timesheet) with rows of project + description and one column per day. Typing a duration in an empty cell creates an entry (09:00, or after the day's last stop); a cell with one entry changes its length (0 deletes, with undo); cells with several entries or a running timer are read-only. Row, day and grand totals; "Add row".
- **Scheduled reports:** Reports > Saved reports > Schedule (daily / weekly + weekday / monthly + day), shows last run, and states that deliveries are snapshots and webhook events (email is off until cutover).
- **Smart reminder:** when `/tt/v1/reminders/status` returns `current_event` and no timer runs, a banner offers one-click start using the event title (checked every minute when calendar feeds are set).
- **Invitations (Admin > Members):** pending invitations come from `GET /tt/v1/workspaces/{wid}/invitations`, with Revoke.

Browser-verified for these: required-field block then success, timesheet create and update, goal create, invite then revoke, schedule save (server value checked), share to a second user (token-authenticated tab) then Accept, stream delivery of an entry created behind the app's back (3 s), smart reminder start (with a stubbed status response, since real ICS feeds need HTTPS network access).

## Phase 2 additions

- **Offline merge:** edits record `_base` (the server values last seen for the fields being changed; for several offline edits of one entry, the original server snapshot) and send it online and on replay. If `X-TT-Merge-Kept-Server` lists fields, a notice says a newer change from another device was kept. Note the server's rule: a field whose value equals `_base` counts as untouched, so the web app (which only sends fields the user changed) only sees "kept" when an edit sets a field back to the value it last saw; two devices changing the same field is still last writer wins.
- **Google Calendar:** Settings card (status, Connect opens `auth_url` in the same tab and the callback returns to `/app/settings?calendar=connected`, calendar picker, Disconnect). Week and day views show events from Google and ICS feeds whenever either is configured, and "Create entry" posts to `/tt/v1/calendar/events/to_entry`.
- **Insights page** (nav: Insights; members see their own data, admins the workspace): Ask box with answer and tools used, period summary with narrative, stats and anomaly cards (kind, severity, subject, detail), and past weekly digests. If the server has no insights it says so. Timer description autocomplete merges `POST /tt/v1/me/suggest` results (debounced, marked "suggested", silently disabled on 404/501/503).
- **Device setup** (Settings): each connection creates a new credential and keeps existing devices connected. iPhone, Android and Windows show a QR code and a connection link. The QR encoder is `web/js/qr.js` (pure JS, byte mode, level M, versions 1-15, up to 412 bytes); its unit test compares the module matrices of 12 symbols (versions 1, 6, 7 and 13, three masks each) with the independent python-qrcode encoder, and the rendered code in Chrome was decoded with OpenCV back to the exact link.
- **Scheduled reports:** the schedule dialog has an email recipients field (validated), with the note that email is off until enabled and only allowlisted addresses receive mail while testing. Sent as `schedule.recipients`.

Verification caveat for phase 2: the Google Calendar, insights and suggest endpoints were not live when this was built, so those screens were verified against stubbed responses that follow `docs/API.md` (request payloads were checked); the 404 fallback was checked against the real server. Digest objects are rendered defensively because their exact shape is not documented.

## Backend observations

- `report_locked_at` is intentionally absent from the v9 workspace shape; the Admin page reads it from `/tt/v1/session`.
- Earlier findings (group membership sync, nearest rounding, tag grouping, CSV date errors, member-local today) were fixed by the backend owner.

