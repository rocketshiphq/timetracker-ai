# Organization configuration

Each deployment serves one company workspace for one verified email domain. Everything specific to that
deployment is read from a single JSON file, so the source tree itself carries no organization's values.

```sh
cp organization.example.json organization.json
# Edit organization.json with your deployment's values.
scripts/organization.py check
```

The file is `organization.json` at the repository root (gitignored), or the path in `TT_ORGANIZATION_FILE`.
Every build and deploy script, the backend and the test helpers read it from there. The example uses
reserved `example.com` names and placeholder identifiers.

## Fields

| Field | Used by | Value |
|---|---|---|
| `organizationName` | backend, web, Mac, Android, extension | Shown in sign-in and admin copy, and given to the AI insights assistant. |
| `allowedEmailDomain` | backend, deploy | Verified accounts at exactly this domain join the company workspace on first sign-in. `scripts/deploy.sh` also grants this domain access through IAP. Empty or missing: no company sign-in. |
| `defaultWorkspaceId` | backend, tools | Id of the company workspace that new company accounts join. `tools/bootstrap.py` creates it; a Toggl import keeps Toggl's workspace id, so set this to that id. |
| `defaultTimezone` | backend | Timezone for accounts created on first sign-in (IANA name). |
| `apiBaseURL` | desktop, mobile, extension, Slack | Origin of the token API service (`timetracker-api`). Becomes the default server in every client. |
| `webBaseURL` | desktop, mobile, extension | URL people open for the web app. Desktop sign-in uses `<webBaseURL>/app/desktop-sign-in`. |
| `leaveURL` | web | Optional https link to your leave-request page, shown next to the hours reminders. |
| `mailFrom` | backend | Mailbox that sends scheduled reports (Gmail API with domain-wide delegation; see `backend/app/mailer.py`). |
| `portal.name`, `portal.issuer`, `portal.pathPrefixes` | backend, web | Optional single sign-on portal that serves the web app under a path prefix and signs each request with `TIMETRACKER_BRIDGE_SECRET` (header `X-TimeTracker-Actor`, issuer must equal `portal.issuer`). Leave empty when the web service is used directly behind IAP. |
| `gcp.project`, `gcp.region`, `gcp.firestoreDatabase` | backend, deploy, tools | Google Cloud project, Cloud Run region and Firestore database. All collections are prefixed `timetracker_`. |
| `toggl.workspaceId` | tools | Only for a Toggl import: the Toggl workspace to read. |
| `apple.bundleId`, `apple.teamId` | Mac, iPhone | Bundle identifier (the iPhone widgets and tests append `.widgets` and `.tests`, the app group is `group.<bundleId>`) and Apple Developer team. Keychain items are stored under the bundle identifier. |
| `apple.appcastURL`, `apple.sparklePublicKey` | Mac | Sparkle update feed and its EdDSA public key. Both empty: automatic updates are off. |
| `apple.notaryProfile`, `apple.notaryKeyId`, `apple.ascIssuerId` | Mac, iPhone release scripts | `notarytool` keychain profile, App Store Connect API key id and issuer id. Environment variables (`TT_NOTARY_PROFILE`, `TT_NOTARY_KEY_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`) override them. |
| `apple.copyright`, `windows.copyright`, `windows.author` | Mac, Windows | Copyright and author strings in the packaged apps. |
| `windows.appId`, `windows.updateURL` | Windows | electron-builder app id (also the Windows AppUserModelId) and the generic update feed. No feed: auto-update is off. |
| `android.applicationId` | Android | Android application id. |

Keep identifiers stable once people have installed a build: changing a bundle id, application id, update
feed or signing key strands existing installs and their stored tokens.

## Precedence

Backend settings read environment variables first (`TT_ALLOWED_DOMAIN`, `TT_FIRESTORE_PROJECT`,
`TT_FIRESTORE_DATABASE`, `TT_DEFAULT_WORKSPACE_ID`, `TT_DEFAULT_TIMEZONE`, `TT_ORGANIZATION_NAME`,
`TT_LEAVE_URL`, `TT_MAIL_FROM`, `TT_PORTAL_NAME`, `TT_PORTAL_ISSUER`,
`TT_PORTAL_PATH_PREFIXES`), then the file, then neutral defaults. The container image includes
`organization.json` when it exists at build time (`.gcloudignore` uploads it to Cloud Build even though Git
ignores it). Shell scripts use `scripts/organization.py get <field>`; `PROJECT`, `REGION` and `DOMAIN` in the
environment override the deploy scripts.

## What is not in this file

Secrets never belong here: API tokens, OAuth client secrets, the portal bridge secret, the Sparkle private
key, signing certificates and keystores go in your secret store (Secret Manager, the login Keychain,
`~/.timetracker-android/keystore.properties`). The generated client values are readable by anyone who has
the apps.
