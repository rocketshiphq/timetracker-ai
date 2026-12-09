# Release signing (Time Tracker for Android)

Release APKs are signed with a dedicated upload/release key that lives OUTSIDE the repository:

| File | Purpose |
|---|---|
| `~/.timetracker-android/timetracker-release.jks` | PKCS12 keystore, alias `timetracker-upload`, RSA 4096, 30 years |
| `~/.timetracker-android/keystore.properties` | `STORE_FILE`, `STORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD` (chmod 600) |

Neither file is ever committed, printed or uploaded by the build. The passwords are random and exist only in that properties file.

## How Gradle finds the credentials

`app/build.gradle.kts` reads, in order:

1. Gradle properties `RELEASE_STORE_FILE`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_KEY_PASSWORD` (CI: `ORG_GRADLE_PROJECT_RELEASE_*` env vars);
2. the properties file named by `TT_KEYSTORE_PROPERTIES`, default `~/.timetracker-android/keystore.properties`.

Without a keystore the release build falls back to debug signing (compile proof only, never distribute it). Pass `-PREQUIRE_RELEASE_SIGNING=true` (the release script does) to fail instead.

## BACK THIS UP

Losing the keystore means users can no longer update the installed app: Android refuses an update signed by a different key. Copy both files into your organization's secret manager (example with GCP Secret Manager):

```
gcloud secrets create timetracker-android-keystore --data-file=$HOME/.timetracker-android/timetracker-release.jks
gcloud secrets create timetracker-android-keystore-properties --data-file=$HOME/.timetracker-android/keystore.properties
```

(The properties file contains an absolute `STORE_FILE`; rewrite it on restore as below.)

## Restore on a new machine

```
mkdir -p ~/.timetracker-android && chmod 700 ~/.timetracker-android
gcloud secrets versions access latest --secret=timetracker-android-keystore > ~/.timetracker-android/timetracker-release.jks
gcloud secrets versions access latest --secret=timetracker-android-keystore-properties > ~/.timetracker-android/keystore.properties
chmod 600 ~/.timetracker-android/*
sed -i.bak "s#^STORE_FILE=.*#STORE_FILE=$HOME/.timetracker-android/timetracker-release.jks#" ~/.timetracker-android/keystore.properties && rm ~/.timetracker-android/keystore.properties.bak
```

Then `./gradlew assembleRelease -PREQUIRE_RELEASE_SIGNING=true` and compare the certificate digest below.

## Verify an APK

```
apksigner verify --print-certs dist/TimeTracker-1.0.0.apk | grep SHA-256
```

Expected signer certificate SHA-256 (1.0.0):
`<your signer certificate SHA-256>` (record it after the first release build)

Never paste the passwords into tickets, chat or logs.
