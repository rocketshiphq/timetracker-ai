# Time Tracker API

Two Cloud Run services run the same image:

| Service | Mode | Auth | Used by |
|---|---|---|---|
| `timetracker-api` | `TT_MODE=api` | HTTP Basic `<api_token>:api_token` (Toggl style) | scripts, Cloud Run jobs, Mac app, Chrome extension |
| `timetracker-web` | `TT_MODE=web` | Google IAP (company accounts) + the same token auth | web app (same-origin) |

Errors are JSON strings with an HTTP status, like Toggl: `403 "Incorrect username and/or password"`.
Times are RFC 3339. Running entries have negative `duration` (`-start_epoch`) and `stop: null`.

## Toggl-compatible surface (drop-in for existing consumers)

Base URL replaces `https://api.track.toggl.com`; paths are identical.

| Method & path | Notes |
|---|---|
| `GET /api/v9/me` | `?with_related_data=true` adds workspaces, projects, clients, tags, time_entries |
| `PUT /api/v9/me` | fullname, timezone, beginning_of_week, default_workspace_id |
| `GET /api/v9/me/time_entries` | `start_date`+`end_date` (RFC3339; bare dates are whole days in the user's zone), `include_overlaps=true` (opt in to entries that start before an explicit range and continue into it), `since=<epoch>` (changes incl. deletions, for sync), `before`, `meta=true`. Newest first. |
| `GET /api/v9/me/time_entries/current` | running entry or `null` |
| `GET /api/v9/me/workspaces`, `/me/organizations`, `/me/projects`, `/me/clients`, `/me/tags`, `/me/tasks` | |
| `GET/POST /api/v9/me/preferences` | free-form per-user settings (see below) |
| `GET/POST/PUT /api/v9/me/favorites`, `DELETE /api/v9/me/favorites/{id}` | `{workspace_id, description, project_id, task_id, tag_ids, billable, rank}` |
| `POST /api/v9/workspaces/{wid}/time_entries` | `{start, duration (-1 = start timer), stop?, description, project_id, task_id, tag_ids or tags (names), billable, user_id (admins), created_with}`. Starting a timer stops the running one at the new start. |
| `GET/PUT/DELETE /api/v9/workspaces/{wid}/time_entries/{id}` | PUT moving `start` keeps duration; `stop` or `duration` changes length |
| `PATCH /api/v9/workspaces/{wid}/time_entries/{id}/stop` | |
| `PATCH /api/v9/workspaces/{wid}/time_entries/{id1},{id2}` | JSON-patch array `[{op:"replace", path:"/project_id", value:1}]`; returns `{success, failure}` |
| `GET/PUT /api/v9/workspaces/{wid}` | PUT (admin): settings incl. `report_locked_at` (lock date) and `required_fields` (["project","description","tags","task"], enforced when an entry is completed; error 400 "Fill out the required fields: …") |
| `GET /api/v9/workspaces/{wid}/users`, `/workspace_users`, `PUT /workspace_users/{id}` | role (`admin`), `rate`, `labor_cost`, `inactive` (deactivate) |
| `GET/POST/PUT/DELETE /api/v9/workspaces/{wid}/projects[/{pid}]` | `active=true|false|both`, `per_page`, `page`, `with_actual=true`; fields: name, client_id, color, is_private, billable, template, template_id, estimated_hours, rate, fixed_fee |
| `GET/POST/PUT/DELETE /api/v9/workspaces/{wid}/project_users[/{id}]` | project members, `manager`, per-member `rate`/`labor_cost` |
| `.../clients`, `.../clients/{id}/archive`, `.../tags`, `.../groups`, `.../projects/{pid}/tasks` | CRUD |
| `POST /api/v9/organizations/{org}/invitations` | records invitations (no email sent); the invitee is admitted at first Google sign-in. List/revoke: `GET /tt/v1/workspaces/{wid}/invitations`, `DELETE /tt/v1/workspaces/{wid}/invitations/{id}` |
| `POST /reports/api/v3/workspace/{wid}/summary/time_entries[.csv|.xlsx|.pdf]` | `grouping` projects/users/clients/tasks/tags, `sub_grouping`, filters below |
| `POST /reports/api/v3/workspace/{wid}/search/time_entries[.csv|.xlsx|.pdf]` | detailed; `page_size` ≤1000, cursor headers `X-Next-Id`/`X-Next-Row-Number` → `first_id`/`first_row_number`; `grouped`, `order_by`, `order_dir` |
| `POST /reports/api/v3/workspace/{wid}/weekly/time_entries[.csv|.xlsx|.pdf]` | 7 daily columns per user×project |
| `GET /reports/api/v2/details` | `workspace_id, since, until, page`, optional Time Tracker `per_page` (default 50, max 500), `dur` in ms |
| `GET/POST/PUT/DELETE /webhooks/api/v1/subscriptions/{wid}[/{id}]`, `POST /webhooks/api/v1/ping/{wid}/{id}` | signed with `X-Webhook-Signature-256: sha256=<hmac>` |

Report filters: `start_date`, `end_date` (inclusive, in the requester's timezone), `user_ids`, `group_ids`,
`project_ids` (`null`/0 = without project), `client_ids`, `task_ids`, `tag_ids`, `billable`, `description`
(contains), `min_duration_seconds`, `max_duration_seconds`, `rounding` (1 up, -1 down, 0 nearest) with
`rounding_minutes`. Running entries are excluded. Members see only their own entries unless the workspace
allows team visibility.

Parallel testing can store the same work once in Toggl and once locally. Reports, dashboards and the web
timer count a stopped, exact, unambiguous import/native pair once without changing either record. Match
fields include workspace, user, project, task, description, tags, billable state, start, stop and duration.
Near matches and ambiguous groups remain separate; explicit Duplicate actions always add time.

The v9 entry feed keeps raw snapshots and incremental changes by default for existing sync clients.
`include_import_mirrors=false` requests a complete snapshot with matching copies counted once; it cannot be
combined with `since`. `meta=true` and the proprietary `/tt/v1/stream` include `source` and a narrow
`created_with` marker (`duplicate` or null), so
the web cache can retain original records while projecting the same totals across updates and Undo.

## Time Tracker extensions (`/tt/v1`)

| Method & path | Purpose |
|---|---|
| `GET /tt/v1/session` | user, workspaces (with `admin`, `report_locked_at`), `api_base_url`, `web_base_url` |
| `POST /tt/v1/api_token` `{label}` | new personal token (shown once); returns `mac_connect_url` (`timetracker://connect?token=…&base=…`) |
| `GET /tt/v1/api_tokens` | labels and dates only |
| `GET /tt/v1/reminders/status` | Leave-policy reminder with previous working day hours and exact `logged_seconds`, allocated at local midnight. Includes `state` ok/due/overdue/on_leave, deadline (12:00 CET / 14:00 IST next working day), today's hours, workspace alerts, and `current_event` (calendar event happening now while no timer runs). |
| `GET /tt/v1/workspaces/{wid}/reminders/team` | admin: everyone's reminder state |
| `GET/POST/DELETE /tt/v1/workspaces/{wid}/alerts` | tracking alerts: `{threshold_hours, frequency: 1|7, user_ids, group_ids}` |
| `GET/POST /tt/v1/workspaces/{wid}/timesheets`, `POST .../{id}/approve`, `.../{id}/reject` | weekly approvals; approved weeks are locked |
| `GET /tt/v1/workspaces/{wid}/audit_log` | admin; filters `entity`, `entity_id`, `user_id` |
| `POST /tt/v1/workspaces/{wid}/import/csv?dry_run=` | body: Toggl detailed CSV |
| `GET/POST/DELETE /tt/v1/workspaces/{wid}/saved_reports`, `GET .../{id}/run?format=json|csv|xlsx|pdf`, `POST .../{id}/share` | saved reports, relative `period` (this_week, last_week, this_month, last_month, this_year) |
| `GET /tt/v1/shared/{token}?format=` | public shared report |
| `POST /tt/v1/workspaces/{wid}/reports/{search|summary|weekly}/export?format=` | exports |
| `GET /tt/v1/workspaces/{wid}/dashboard?start_date&end_date` | totals, by day/project/user, who is running |
| `GET /tt/v1/workspaces/{wid}/profitability?start_date&end_date` | admin: hours and project/client financials; rate-derived amounts are withheld when TT_HIDE_HOURLY_RATES is enabled (including all exports) |
| `GET /tt/v1/workspaces/{wid}/projects/{pid}/dashboard` | estimate vs actual, by user/task/week |
| `GET /tt/v1/workspaces/{wid}/team_activity` | who is tracking now, today's hours |
| `POST /tt/v1/workspaces/{wid}/time_entries/{id}/split` `{at}` / `.../duplicate` `{start?}` | |
| `GET /tt/v1/me/overlaps?start_date&end_date` | overlapping entry pairs |
| `GET /tt/v1/calendar/events?start&end` | events from the user's ICS feeds (`preferences.calendar_ics_urls`, up to 10 MB each). A feed that cannot be read is skipped; when nothing can be shown the response is `422` with a message naming the reason |
| `GET /tt/v1/me/entry_invitations`, `POST /tt/v1/me/entry_invitations/{id}/accept|decline`, `POST /tt/v1/workspaces/{wid}/time_entries/{id}/share` `{user_ids}` | shared time entries (also `shared_with_user_ids` on create) |
| `GET/POST /tt/v1/me/goals`, `DELETE /tt/v1/me/goals/{id}` | `{name, target_seconds, recurrence: daily|weekly, comparison: more_than|less_than, project_ids, tag_ids, billable}` with progress |
| `GET /tt/v1/stream?since=<epoch>` | server-sent events `time_entries` with changed entries (incl. deletions); reconnect with the last `id` |
| `PUT /tt/v1/workspaces/{wid}/saved_reports/{id}/schedule` `{frequency: daily|weekly|monthly, weekday, day}`; `POST /tt/v1/jobs/scheduled_reports` | scheduled reports: snapshot + `saved_report.delivered` webhook (email off until cutover) |
| `POST /tt/v1/slack/command` | Slack slash command (`/timer start …@project`, `stop`, `status`, `today`, `link <token>`); disabled until a signing secret is configured |

## Preferences keys (`/api/v9/me/preferences`)

`date_format`, `time_format` (`H:mm` / `h:mm A`), `duration_format` (`improved` h:mm:ss, `decimal`),
`first_day_of_week`, `idle_detection` (bool), `idle_minutes` (default 5), `reminder_enabled` (bool),
`default_timer_view` (`remember`, `list`, `week`, `day`, `timesheet`; explicit Timer view URLs take precedence),
`reminder_interval_minutes` (60), `reminder_from`/`reminder_to` ("09:00"/"17:00"), `reminder_weekdays` ([1..5]),
`pomodoro_enabled`, `pomodoro_focus_minutes` (25), `pomodoro_break_minutes` (5), `pomodoro_track_breaks`,
`stop_at_day_end` + `day_end_time`, `running_entry_warning` (`all`/`pomodoro`/`never`), `calendar_ics_urls`,
`leave_dates` (["YYYY-MM-DD"]), `default_project_id`, `keyboard_shortcuts` (bool), `autotracker_rules`
([{keyword, project_id, description}]), `timeline_enabled`.

## Phase 2 additions

### Per-field offline merge
`PUT /api/v9/workspaces/{wid}/time_entries/{id}` accepts an optional `_base` object: the values the client last
saw from the server for the fields it sends (`description, project_id, task_id, billable, tag_ids, tags, start,
stop, duration, user_id`). Fields whose value equals `_base` are treated as untouched and do not overwrite a newer
server value; changed fields are applied. Response headers `X-TT-Merge-Applied` and `X-TT-Merge-Kept-Server` list
the fields. Without `_base` the behaviour and response are Toggl-identical. Offline queues should record `_base`
when the user edits an entry and send it on replay.

### Google Calendar (direct OAuth)
| Method & path | Purpose |
|---|---|
| `GET /tt/v1/calendar/google/status` | `{configured, connected, email, calendars:[{id, summary, selected, color}]}` |
| `POST /tt/v1/calendar/google/connect` | `{auth_url}`; open it in a browser (web service). Google redirects to `/tt/v1/calendar/google/callback`, which returns to `/app/settings?calendar=connected` |
| `PUT /tt/v1/calendar/google/calendars` `{selected_ids}` | choose calendars |
| `DELETE /tt/v1/calendar/google` | disconnect (revokes the refresh token) |
| `GET /tt/v1/calendar/events?start&end` | events from Google (when connected) and ICS feeds: `{id, title, start, end, location, source: google|ics, calendar}` |
| `POST /tt/v1/calendar/events/to_entry` `{title, start, end, project_id?, description?}` | create a time entry from an event |

### AI insights (Claude; role-gated: members see only their own data, admins the workspace)
| Method & path | Purpose |
|---|---|
| `POST /tt/v1/workspaces/{wid}/insights/ask` `{question}` | natural-language question answered with tool calls over reports; `{answer, model, tools_used, scope}` |
| `GET /tt/v1/workspaces/{wid}/insights/summary?start_date&end_date` | narrative summary + anomalies `{narrative, anomalies:[{kind, severity, subject, detail}], stats, model}` |
| `GET /tt/v1/workspaces/{wid}/insights/anomalies?start_date&end_date` | anomaly flags only (deterministic, no LLM): over/under hours vs capacity, project budget burn, profitability drop (admins), long or overlapping entries, untracked days |
| `POST /tt/v1/me/suggest` `{text?, window_title?, app?}` | suggested descriptions/projects `{suggestions:[{description, project_id, score, source}]}` |
| `GET /tt/v1/workspaces/{wid}/insights/digests` | stored weekly digests visible to the caller |
| `POST /tt/v1/jobs/weekly_digests` | admin/job: build last week's digests (email delivery gated, see below) |

### Email delivery (scheduled reports, digests)
Disabled unless `TT_EMAIL_ENABLED=true`; recipients are additionally restricted to `TT_EMAIL_ALLOWLIST`
(comma-separated) while testing. Otherwise deliveries are stored with `status: "not_sent"`.
