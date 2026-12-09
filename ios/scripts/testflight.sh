#!/bin/zsh
# Archive TimeTracker for the App Store with cloud-managed signing, and optionally upload
# it to App Store Connect / TestFlight.
#
#   scripts/testflight.sh              # bump build number, archive, export a signed .ipa (no upload)
#   scripts/testflight.sh --upload     # same, then upload to App Store Connect (TestFlight)
#   scripts/testflight.sh --no-bump    # keep CURRENT_PROJECT_VERSION as it is in project.yml
#
# Signing uses the App Store Connect API key, so no local distribution certificate or Xcode account
# is needed: xcodebuild -allowProvisioningUpdates creates/updates the certificates, App IDs' App Group
# assignment and profiles. Override with ASC_KEY_PATH / ASC_KEY_ID / ASC_ISSUER_ID.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/org-env.sh

UPLOAD=0
BUMP=1
for arg in "$@"; do
  case "$arg" in
    --upload) UPLOAD=1 ;;
    --no-bump) BUMP=0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

ASC_KEY_ID=${ASC_KEY_ID:-$TT_ASC_KEY_ID}
[[ -n "$ASC_KEY_ID" ]] || { echo "Set ASC_KEY_ID (or apple.notaryKeyId in the organization config)" >&2; exit 1; }
ASC_ISSUER_ID=${ASC_ISSUER_ID:-$TT_ASC_ISSUER_ID}
[[ -n "$ASC_ISSUER_ID" ]] || { echo "Set ASC_ISSUER_ID (or apple.ascIssuerId in the organization config)" >&2; exit 1; }
[[ -n "$TT_TEAM_ID" ]] || { echo "No team ID: set apple.teamId in the organization config (or TT_TEAM_ID)" >&2; exit 1; }
ASC_KEY_PATH=${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}
[[ -f "$ASC_KEY_PATH" ]] || { echo "App Store Connect API key not found: $ASC_KEY_PATH" >&2; exit 1; }
AUTH=(-allowProvisioningUpdates
      -authenticationKeyPath "$ASC_KEY_PATH"
      -authenticationKeyID "$ASC_KEY_ID"
      -authenticationKeyIssuerID "$ASC_ISSUER_ID")

# 1. Build number (CFBundleVersion) lives in project.yml.
BUILD=$(sed -nE 's/^ *CURRENT_PROJECT_VERSION: *"?([0-9]+)"?.*/\1/p' project.yml | head -1)
if (( BUMP )); then
  BUILD=$((BUILD + 1))
  sed -i '' -E "s/^( *CURRENT_PROJECT_VERSION: *)\"?[0-9]+\"?/\1\"$BUILD\"/" project.yml
fi
VERSION=$(sed -nE 's/^ *MARKETING_VERSION: *"?([0-9.]+)"?.*/\1/p' project.yml | head -1)
echo "==> TimeTracker $VERSION ($BUILD)"

# 2. Project
scripts/generate.sh

# 3. Archive (Release, generic iOS device)
ARCHIVE=build/TimeTracker-$BUILD.xcarchive
EXPORT=build/export-$BUILD
rm -rf "$ARCHIVE" "$EXPORT"
echo "==> Archiving to $ARCHIVE"
if ! xcodebuild -project TimeTracker.xcodeproj -scheme TimeTracker -configuration Release \
  -destination generic/platform=iOS -archivePath "$ARCHIVE" \
  "${AUTH[@]}" archive -quiet; then
  cat >&2 <<HINT
Archive failed. If the errors mention "Authentication failed" and "doesn't support the
group.$TT_BUNDLE_ID App Group": the App Group isn't registered/assigned yet. API keys
can't create App Groups. One-time fix in developer.apple.com > Certificates, IDs & Profiles > Identifiers:
  1. "+" > App Groups > identifier group.$TT_BUNDLE_ID (description "Time Tracker")
  2. App IDs $TT_BUNDLE_ID and $TT_BUNDLE_ID.widgets >
     App Groups > Configure > tick group.$TT_BUNDLE_ID > Save
Then rerun with --no-bump.
HINT
  exit 1
fi

# 4. Export: a signed .ipa locally, or straight to App Store Connect with --upload.
DESTINATION=export
(( UPLOAD )) && DESTINATION=upload
mkdir -p build
OPTIONS=build/ExportOptions-$DESTINATION.plist
cat > "$OPTIONS" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$DESTINATION</string>
  <key>teamID</key><string>$TT_TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
EOF
echo "==> Exporting ($DESTINATION)"
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportPath "$EXPORT" \
  -exportOptionsPlist "$OPTIONS" "${AUTH[@]}"

if (( UPLOAD )); then
  echo "==> Uploaded TimeTracker $VERSION ($BUILD). It appears in TestFlight after processing (usually 5-30 min)."
else
  echo "==> Signed .ipa: $(ls "$EXPORT"/*.ipa)"
  echo "    Upload this build with: scripts/testflight.sh --upload --no-bump"
fi
echo "    Commit the build number bump: git commit -m 'iOS build $BUILD' ios/project.yml"
