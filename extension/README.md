# Time Tracker browser extension

Chrome extension (Manifest V3, plain ES modules, no bundler, no remote code) for the self-hosted Time Tracker. It talks to the Toggl v9-compatible API documented in `../docs/API.md`.

## Install

In Time Tracker, open **Settings → Device setup → Download Chrome extension**. Unzip the
archive to a permanent folder. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click
**Load unpacked**, and select the unzipped folder.

For a development build, load the `extension/` folder directly or run `extension/scripts/package.sh` to create
a versioned ZIP. Distribute the ZIP to your team from your own Time Tracker web app.

## Configure

1. In the Time Tracker web app, open **Settings** and select **Connect Chrome extension** under **Device setup**.
2. Open the extension's Settings page from the toolbar icon's **Options** menu or the popup's **Settings** link.
3. Paste the token, select **Test connection** and then **Save**. If your build has an organization configuration, the server is filled in on a fresh install; otherwise also enter your server URL.

The token is kept in `chrome.storage.local` on this device.
For a custom server the options page asks Chrome for access to that origin. For a local backend use
`http://localhost:8765` (pre-approved in the manifest) or `http://127.0.0.1:8765`.

## Organization configuration

The default server comes from `lib/organization.js` (`apiBaseURL`, `webBaseURL`, `organizationName`), which is committed with empty values. `scripts/package.py` fills it in the packaged copy from the organization configuration (`TT_ORGANIZATION_FILE`, else `organization.json` at the repository root; see `../organization.example.json`) and adds the `apiBaseURL` origin to the packaged manifest's `host_permissions`. With no file, the extension asks users for the server URL in Settings.

## Features

- Popup: live running duration, description with autocomplete from recent entries, project picker (search, colours),
  tags, billable, start / stop / continue, today's entries and total, link to the web app. Edits to a running timer
  are saved straight away. The popup re-syncs with the server when opened and every 30 seconds.
- Toolbar badge with the running time (`1:05`), refreshed every minute by an alarm that also polls
  `/api/v9/me/time_entries/current`, so timers started on the web app, Mac app or another browser show up.
- Keyboard: Ctrl+Shift+E (Cmd+Shift+E on Mac) starts or stops the timer; Alt+Shift+T opens the popup. Rebind at
  `chrome://extensions/shortcuts`.
- Context menu on selected text: "Start timer: <selection>".
- Idle detection (off by default): after N minutes idle or a locked screen, and on return a notification offers
  "Discard idle time" (stops the entry at the moment you went idle) or "Continue" (stops it at that moment and starts a
  copy now).
- Reminders (off by default): when no timer is running, a notification every N minutes between From and To on the
  chosen weekdays, with a "Start timer" button.
- Stop at day end (off by default): stops a running timer at the configured time, once per day, using the day-end time as
  the stop time.
- Page integrations (24 tools, table below), each with an on/off switch in Settings. ClickUp is on by default. The
  others are off: switching one on makes Chrome ask for access to that site only, and the content script is then registered
  dynamically (`chrome.scripting.registerContentScripts`); switching it off removes the registration and the permission. The
  default install only has host access to ClickUp and your Time Tracker server. Selectors are best effort and tried in
  order, with the page title as fallback, and a MutationObserver re-injects the button when a site re-renders.
- Any other page: the context menu "Start timer for this page" and the shortcut Alt+Shift+S start a timer using the page
  title (counters like "(3)" and "- Site name" suffixes removed) and guess the project from the host (`www.acmeapps.com` matches
  a project called "Acme Apps"), else the default project. In the popup, "Show button on <host>" adds a floating button to
  that site after asking Chrome for that origin's permission (can be removed again the same way).
- Offline: if starting, stopping or editing fails because the server is unreachable (or answers 502/503/504), the change is
  queued in `chrome.storage.local`, applied optimistically (the popup shows an offline notice and the queued entries) and
  replayed in order when the network is back (popup open, `online` event, or the next minute tick). A start followed by a stop
  (or edits) made offline is folded into a single completed entry. Edits are sent as partial PUTs with `_base` (the values the
  server last had for the changed fields) for the per-field merge in `docs/API.md`. A rejected draft that needs correction stays
  queued in its saved workspace. Edit the draft to resume sync. Other rejected operations are recorded in `queueErrors`.
- Stopping an entry that the workspace rejects with HTTP 400 (required fields, usually a project) shows the server's message
  in the popup and opens the project picker; pick a project and press Stop again. The keyboard shortcut and page buttons
  surface the same message.

## Coverage

"Fixture" means the extraction was checked against HTML written for the tests (unit tests, plus the real content script in
Chrome on the fixture page). Nothing was run against the live sites; they need logins, which were not used. Selectors for the
live UIs are therefore unverified, and the page title or URL fallback does most of the work for several of them.

| Tool | What is captured | Placement | Verified |
|---|---|---|---|
| ClickUp | `[taskid] Title`; project from space/folder/list | after title | fixture |
| Notion | page title; key from page id | floating | fixture |
| Google Docs / Sheets / Slides | document title | floating | fixture |
| Google Calendar | event title (event dialog/editor open) | floating | fixture |
| Gmail | thread subject | floating | fixture |
| Outlook on the web | message subject | floating | fixture |
| GitHub | `[owner/repo#n] Title`; repo name for project | after title | fixture |
| GitLab | `[group/project#n]` or `!n` for merge requests | after title | fixture |
| Slack (web) | channel name or thread | floating | fixture |
| Figma | file name | floating | fixture |
| Airtable | record title, else base name | floating | fixture |
| Pipedrive | `[Deal 123] Title` (also person, organization, lead) | floating | fixture |
| Linear | `[ENG-12] Title`; team key for project | floating | fixture |
| Jira | `[KEY-1] Summary`; project key for project | after title | fixture |
| Asana | task name | floating | fixture |
| Trello | card name | floating | fixture |
| Todoist | task name (task dialog open) | floating | fixture |
| monday.com | item name | floating | fixture |
| HubSpot | `[HubSpot Deal 999] Name` (contact, company, deal, ticket) | floating | fixture |
| Zendesk | `[Zendesk #123] Subject` | floating | fixture |
| Intercom | `[Intercom #123] subject` | floating | fixture |
| Miro | board name | floating | fixture |
| Canva | design title | floating | fixture |
| Basecamp | to-do title | floating | fixture |
| Any page (opt-in per site) | cleaned page title, project from host | floating, or context menu / shortcut | in-browser on a stand-in page |

## Tests

```
node --test extension/tests        # pure logic: durations, ClickUp description/project matching,
                                   # reminder schedule maths, idle decision, day-end stop, DOM selectors
TT_API=http://127.0.0.1:8765 node extension/scripts/e2e.mjs "<Chrome for Testing binary>"   # real-browser check (backend must run with TT_SEED=demo)
```

## What was verified

Unit tests: `node --test extension/tests` (duration formatting, ClickUp description and project matching, reminder
schedule maths, idle decision, day-end stop, title/description extraction for ClickUp, Notion, Google Docs/Sheets/Slides,
Gmail and GitHub from HTML fixtures in `tests/fixtures/`, the other 19 tools from `tests/fixtures/sites.mjs`, generic title cleaning and host-to-project guessing, the offline queue folding rules, and manifest consistency using a small dependency-free DOM in `tests/helpers/`).
`node --test extension/tests/*.test.mjs` works too.

End-to-end in Chrome for Testing (headless=new, `--load-extension`, CDP) against the local backend (demo seed, demo
tokens), driven by `scripts/e2e.mjs`: options save and connection test; popup start / edit / stop and the backend's
`time_entries/current`; project and billable sent; live duration; badge text; remote stop picked up on refresh;
the keyboard-command code path; the real content script (`content/integration.js`) with the ClickUp fixture (inject, start,
`[id] Title`, project guessed from breadcrumb, Stop with duration, re-injection after re-render, switch-off) and the
fixture pages of all 24 tools (31 pages, button and key checked); the generic page path (cleaned title, host project guess, floating button start and stop); the offline queue (start and stop while the server is unreachable, queued entry listed in the popup, replay creating the completed entry, an offline edit sent with `_base` while another device's change to a different field survives); required-fields 400 on stop (popup message, picker, retry succeeds); no
content scripts registered without the optional host permission.

Not verified: the real UIs of all 24 tools; the generic page context-menu click, the Alt+Shift+S key press and the "Show button on this site" permission prompt (the worker functions behind them were exercised by message); real network loss (simulated with an unreachable server URL); the real ClickUp, Notion, Google and GitHub UIs (they need logins, deliberately not done, so their selectors
are untested against live markup); headless Chrome stalls on http(s) page navigations in this environment, so the content
script was run on an extension page with fixture markup and a URL test hook instead of being injected by the manifest or
by `registerContentScripts`; the permission prompt for optional sites; native notification display and button clicks, the
native context-menu click, the real Ctrl+Shift+E key press and real idle/lock events (the logic is unit tested and the APIs
were checked to be callable).

Note: in headless Chrome in this environment `localhost` hung for extension fetches while `127.0.0.1` worked, so tests use
`http://127.0.0.1:8765`.
