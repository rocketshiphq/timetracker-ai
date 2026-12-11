#!/usr/bin/env bash
# Builds "Time Tracker.app" from the Swift package.
#   scripts/build.sh                 # release build -> dist/Time Tracker.app (Apple Development signed, else ad hoc)
#   CONFIG=debug scripts/build.sh
#   TT_SIGN_IDENTITY="Apple Development: ..." scripts/build.sh
#       Sign with a real identity so macOS keeps TCC permissions (Accessibility, Calendars) across rebuilds.
#   TT_ARCHS="arm64 x86_64"          # architectures (default: the host architecture only; release.sh builds both)
#   TT_ORGANIZATION_FILE=/path/organization.json  # organization config (default: <repo root>/organization.json; optional).
#       Supplies bundle id, copyright, appcast URL, Sparkle public key, API/web URLs and organization name for the BUILT app.
#       Without it the build uses neutral values (com.example.timetracker) and automatic updates are disabled.
#   TT_APPCAST_URL=https://host/appcast.xml   # override SUFeedURL in the built app only (wins over the organization file)
#   TT_TIMESTAMP=1                   # secure timestamp when signing (release.sh sets this; needs network)
#   TT_BUILD_DIR                     # output folder (default: mac/dist)
#   TT_VERSION / TT_BUILD_NUMBER     # override CFBundleShortVersionString / CFBundleVersion in the built app only
# scripts/release.sh wraps this for Developer ID signed, notarized DMG releases.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
source "$ROOT/scripts/org-config.sh"
CONFIG="${CONFIG:-release}"
case "$CONFIG" in debug|Debug) SWIFT_CONFIG=debug ;; *) SWIFT_CONFIG=release ;; esac
BUILD="${TT_BUILD_DIR:-$ROOT/dist}"
APP="$BUILD/Time Tracker.app"
ARCHS="${TT_ARCHS:-$(uname -m)}"

# Default to the first "Apple Development" identity so TCC grants survive rebuilds; else ad hoc ("-").
if [[ -z "${TT_SIGN_IDENTITY:-}" ]]; then
  TT_SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development/ {print $2; exit}')"
fi
IDENTITY="${TT_SIGN_IDENTITY:--}"
echo "==> Signing with: $IDENTITY"

ARCH_FLAGS=()
for a in $ARCHS; do ARCH_FLAGS+=(--arch "$a"); done
echo "==> swift build ($SWIFT_CONFIG, archs: $ARCHS)"
swift build -c "$SWIFT_CONFIG" --product TimeTracker "${ARCH_FLAGS[@]}"
BIN_DIR="$(swift build -c "$SWIFT_CONFIG" "${ARCH_FLAGS[@]}" --show-bin-path)"

echo "==> Assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
cp "$BIN_DIR/TimeTracker" "$APP/Contents/MacOS/TimeTracker"
ditto "$BIN_DIR/TimeTracker_TimeTracker.bundle" "$APP/Contents/Resources/TimeTracker_TimeTracker.bundle"
cp "$ROOT/Resources/Info.plist" "$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
PLIST_OUT="$APP/Contents/Info.plist"
pb_set() { $PB -c "Set :$1 $2" "$PLIST_OUT"; }
pb_set CFBundleIdentifier "$(org_get apple.bundleId com.example.timetracker)"
pb_set CFBundleURLTypes:0:CFBundleURLName "$(org_get apple.bundleId com.example.timetracker)"
COPYRIGHT="$(org_get apple.copyright)"
[[ -n "$COPYRIGHT" ]] && pb_set NSHumanReadableCopyright "$COPYRIGHT"
pb_set TTAPIBaseURL "$(org_get apiBaseURL)"
pb_set TTWebBaseURL "$(org_get webBaseURL)"
pb_set TTOrganizationName "$(org_get organizationName)"
FEED_URL="${TT_APPCAST_URL:-$(org_get apple.appcastURL)}"
SPARKLE_KEY="$(org_get apple.sparklePublicKey)"
if [[ -n "$FEED_URL" && -n "$SPARKLE_KEY" ]]; then
  pb_set SUFeedURL "$FEED_URL"
  pb_set SUPublicEDKey "$SPARKLE_KEY"
else
  # No update feed or signing key configured: updates are off.
  $PB -c "Delete :SUFeedURL" -c "Delete :SUPublicEDKey" -c "Set :SUEnableAutomaticChecks false" "$PLIST_OUT"
fi
[[ -n "${TT_VERSION:-}" ]] && $PB -c "Set :CFBundleShortVersionString $TT_VERSION" "$APP/Contents/Info.plist"
[[ -n "${TT_BUILD_NUMBER:-}" ]] && $PB -c "Set :CFBundleVersion $TT_BUILD_NUMBER" "$APP/Contents/Info.plist"
echo "==> Update feed: $($PB -c 'Print :SUFeedURL' "$APP/Contents/Info.plist" 2>/dev/null || echo 'none (automatic updates disabled)')"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# Sparkle.framework (binary SwiftPM target) is embedded next to the executable; the link step adds
# @executable_path/../Frameworks to the rpath.
SPARKLE_SRC=""
for candidate in "$BIN_DIR/Sparkle.framework" "$BIN_DIR/PackageFrameworks/Sparkle.framework"; do
  [[ -d "$candidate" ]] && SPARKLE_SRC="$candidate" && break
done
[[ -n "$SPARKLE_SRC" ]] || SPARKLE_SRC="$(find "$ROOT/.build/artifacts" -type d -name Sparkle.framework -path '*macos-arm64_x86_64*' 2>/dev/null | head -1)"
[[ -n "$SPARKLE_SRC" ]] || { echo "error: Sparkle.framework not found in the build products" >&2; exit 1; }
ditto "$SPARKLE_SRC" "$APP/Contents/Frameworks/Sparkle.framework"

ICON_CACHE="$ROOT/build/AppIcon.icns"
if [[ ! -f "$ICON_CACHE" ]]; then
  echo "==> Rendering app icon"
  mkdir -p "$ROOT/build"
  swift "$ROOT/scripts/make-icon.swift" "$ICON_CACHE" || echo "warning: icon generation failed (continuing)"
fi
[[ -f "$ICON_CACHE" ]] && cp "$ICON_CACHE" "$APP/Contents/Resources/AppIcon.icns"

echo "==> Codesigning (identity: $IDENTITY)"
if [[ "${TT_TIMESTAMP:-0}" == "1" ]]; then TS="--timestamp"; else TS="--timestamp=none"; fi
# Sign inside-out, never with --deep: Sparkle's helpers first, then the framework, then the app.
SPARKLE="$APP/Contents/Frameworks/Sparkle.framework/Versions/B"
sign() { codesign --force --options runtime "$TS" --sign "$IDENTITY" "$@"; }
for nested in \
  "$SPARKLE/XPCServices/Installer.xpc" \
  "$SPARKLE/XPCServices/Downloader.xpc" \
  "$SPARKLE/Autoupdate" \
  "$SPARKLE/Updater.app"; do
  [[ -e "$nested" ]] && sign "$nested"
done
sign "$APP/Contents/Frameworks/Sparkle.framework"
sign --entitlements "$ROOT/Resources/TimeTracker.entitlements" "$APP"
codesign --verify --deep --strict --verbose=1 "$APP"

echo "==> Built $APP"
