#!/usr/bin/env bash
# Builds a distributable Time Tracker: Developer ID signed, notarized, stapled DMG plus a Sparkle appcast.
#
#   scripts/release.sh 1.0.0                 # full release  -> dist/TimeTracker-1.0.0.dmg, dist/updates/appcast.xml
#   scripts/release.sh 1.1.0-beta1           # pre-release: DMG TimeTracker-1.1.0-beta1.dmg, appcast channel "beta"
#   scripts/release.sh --channel beta 1.1.0  # same, but force the appcast channel
#   scripts/release.sh --test 1.0.0          # internal test build: Apple Development signature,
#                                            # NO notarization -> dist/TimeTracker-1.0.0-test.dmg
#
# Environment:
#   TT_RELEASE_IDENTITY   Developer ID Application identity (default: auto-detected in the keychain)
#   TT_ORGANIZATION_FILE  organization config JSON (default: <repo root>/organization.json); supplies apple.appcastURL,
#                             apple.sparklePublicKey, apple.notaryProfile and apple.notaryKeyId
#   TT_NOTARY_PROFILE     notarytool keychain profile (created with `xcrun notarytool store-credentials`; default:
#                             apple.notaryProfile if that profile exists); if set, the three variables below are not needed
#   TT_NOTARY_ISSUER      App Store Connect Issuer ID (UUID) - App Store Connect > Users and Access >
#                             Integrations > App Store Connect API
#   TT_NOTARY_KEY         path to the .p8 API key (default: ~/.appstoreconnect/private_keys/AuthKey_<id>.p8)
#   TT_NOTARY_KEY_ID      API key ID (default: apple.notaryKeyId in the organization config)
#   TT_APPCAST_URL        feed URL baked into the app (SUFeedURL); default is apple.appcastURL
#   TT_DOWNLOAD_URL_PREFIX  where the DMG will be hosted (default: the appcast URL's folder)
#   TT_SPARKLE_KEY_FILE   exported Sparkle private key file to sign with instead of the Keychain (see docs/RELEASING.md)
#   TT_BUILD_NUMBER       CFBundleVersion (default: previous value + 1)
# See docs/RELEASING.md.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
source "$ROOT/scripts/org-config.sh"
DEFAULT_KEY_ID="$(org_get apple.notaryKeyId)"
ORG_NOTARY_PROFILE="$(org_get apple.notaryProfile)"
# Time Tracker has its OWN Sparkle EdDSA key, stored under this Keychain account (not the default account).
SPARKLE_ACCOUNT="${TT_SPARKLE_ACCOUNT:-timetracker}"

die() { echo "error: $*" >&2; exit 1; }
step() { echo; echo "==> $*"; }

# ---------------------------------------------------------------- arguments
TEST=0
CHANNEL=""
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --test) TEST=1 ;;
    --channel) shift; CHANNEL="${1:-}"; [[ -n "$CHANNEL" ]] || die "--channel needs a name (for example: beta)" ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [[ -z "$VERSION" ]] || die "unexpected argument $1"; VERSION="$1" ;;
  esac
  shift
done
[[ -z "$CHANNEL" && "$VERSION" == *beta* ]] && CHANNEL=beta
[[ -n "$VERSION" ]] || die "usage: scripts/release.sh [--test] [--channel beta] VERSION   (for example 0.2.0)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?([.-]?[A-Za-z0-9]+)?$ ]] || die "VERSION '$VERSION' should look like 1.2.3"

PLIST="$ROOT/Resources/Info.plist"
PB=/usr/libexec/PlistBuddy
OLD_BUILD="$($PB -c 'Print :CFBundleVersion' "$PLIST")"
BUILD_NUMBER="${TT_BUILD_NUMBER:-$((OLD_BUILD + 1))}"
[[ "$BUILD_NUMBER" =~ ^[0-9]+$ ]] || die "build number '$BUILD_NUMBER' must be an integer"

DIST="$ROOT/dist"
STAGE="$ROOT/build/release-stage"
APP="$ROOT/build/Time Tracker.app"
SUFFIX=""; [[ $TEST == 1 ]] && SUFFIX="-test"
DMG="$DIST/TimeTracker-$VERSION$SUFFIX.dmg"

# ---------------------------------------------------------------- identity & notary preflight
find_identity() {
  security find-identity -v -p codesigning 2>/dev/null | awk -F'"' -v kind="$1" 'index($2, kind) {print $2; exit}'
}

NOTARY_AUTH=()
if [[ $TEST == 1 ]]; then
  IDENTITY="${TT_RELEASE_IDENTITY:-$(find_identity "Apple Development")}"
  [[ -n "$IDENTITY" ]] || die "no 'Apple Development' identity in the keychain. Install one (Xcode > Settings > Accounts > Manage Certificates) or set TT_RELEASE_IDENTITY."
  TS_FLAG=0
else
  IDENTITY="${TT_RELEASE_IDENTITY:-$(find_identity "Developer ID Application")}"
  if [[ -z "$IDENTITY" ]]; then
    cat >&2 <<'MSG'
error: no "Developer ID Application" signing identity found in the keychain.

  Notarized builds must be signed with a Developer ID Application certificate
  ("Apple Development" and "Apple Distribution" certificates cannot be notarized for download).
  The Apple Developer account holder creates it once:
    developer.apple.com > Certificates, Identifiers & Profiles > Certificates > + > Developer ID Application
  then downloads the .cer and installs it (with its private key) on this Mac.
  Details: docs/RELEASING.md, "One-time setup".
  For an internal build without notarization, run:  scripts/release.sh --test VERSION
  To use a specific identity:  TT_RELEASE_IDENTITY="Developer ID Application: Name (TEAMID)"
MSG
    exit 2
  fi
  TS_FLAG=1
  # Shared team profile (stored once with `xcrun notarytool store-credentials <profile> ...`).
  if [[ -z "${TT_NOTARY_PROFILE:-}" && -n "$ORG_NOTARY_PROFILE" ]] && xcrun notarytool history --keychain-profile "$ORG_NOTARY_PROFILE" >/dev/null 2>&1; then
    TT_NOTARY_PROFILE="$ORG_NOTARY_PROFILE"
  fi
  if [[ -n "${TT_NOTARY_PROFILE:-}" ]]; then
    NOTARY_AUTH=(--keychain-profile "$TT_NOTARY_PROFILE")
  else
    KEY_ID="${TT_NOTARY_KEY_ID:-$DEFAULT_KEY_ID}"
    [[ -n "$KEY_ID" ]] || die "no notarization credentials: set TT_NOTARY_PROFILE, or TT_NOTARY_KEY_ID (and TT_NOTARY_KEY/TT_NOTARY_ISSUER), or apple.notaryProfile / apple.notaryKeyId in the organization config."
    KEY_FILE="${TT_NOTARY_KEY:-}"
    if [[ -z "$KEY_FILE" ]]; then
      for dir in "$HOME/.appstoreconnect/private_keys" "$HOME/.private_keys" "$HOME/private_keys"; do
        [[ -f "$dir/AuthKey_$KEY_ID.p8" ]] && KEY_FILE="$dir/AuthKey_$KEY_ID.p8" && break
      done
    fi
    [[ -n "$KEY_FILE" && -f "$KEY_FILE" ]] || die "App Store Connect API key AuthKey_$KEY_ID.p8 not found. Set TT_NOTARY_KEY=/path/to/AuthKey_XXXX.p8 (and TT_NOTARY_KEY_ID), or use TT_NOTARY_PROFILE."
    if [[ -z "${TT_NOTARY_ISSUER:-}" ]]; then
      cat >&2 <<MSG
error: TT_NOTARY_ISSUER is not set.

  The Issuer ID is the UUID shown at the top of App Store Connect > Users and Access >
  Integrations > App Store Connect API (Team Keys). Then run, for example:
    TT_NOTARY_ISSUER=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx scripts/release.sh $VERSION
  Alternatively store credentials once with 'xcrun notarytool store-credentials' and set TT_NOTARY_PROFILE.
MSG
      exit 2
    fi
    NOTARY_AUTH=(--key "$KEY_FILE" --key-id "$KEY_ID" --issuer "$TT_NOTARY_ISSUER")
  fi
fi

# Sparkle's tools (generate_appcast) ship in the SwiftPM artifact; the EdDSA private key lives in the login Keychain.
find_sparkle_bin() {
  for dir in "$ROOT/.build/artifacts/sparkle/Sparkle/bin"; do
    [[ -x "$dir/generate_appcast" ]] && echo "$dir" && return
  done
}
SPARKLE_BIN="$(find_sparkle_bin)"
if [[ -z "$SPARKLE_BIN" ]]; then
  step "Resolving Swift packages (for Sparkle's tools)"
  swift package resolve >/dev/null
  SPARKLE_BIN="$(find_sparkle_bin)"
fi
[[ -n "$SPARKLE_BIN" ]] || die "Sparkle's generate_appcast not found. Run 'swift package resolve' in mac/."
if [[ $TEST == 0 ]]; then
  PUBLIC_KEY="$(org_get apple.sparklePublicKey)"
  [[ -n "$PUBLIC_KEY" ]] || die "apple.sparklePublicKey is not set in the organization config ($ORG_FILE); release builds need it for Sparkle updates."
  KEYCHAIN_KEY="$("$SPARKLE_BIN/generate_keys" --account "$SPARKLE_ACCOUNT" -p 2>/dev/null || true)"
  [[ -n "$KEYCHAIN_KEY" ]] || die "no Sparkle EdDSA private key in this Mac's login Keychain. Restore the backup (generate_keys --account $SPARKLE_ACCOUNT -f <file>) - see docs/RELEASING.md. Do NOT generate a new one unless you also ship a build with the new SUPublicEDKey."
  [[ "$KEYCHAIN_KEY" == "$PUBLIC_KEY" ]] || die "the Keychain's Sparkle key ($KEYCHAIN_KEY) does not match apple.sparklePublicKey in the organization config ($PUBLIC_KEY). Updates signed with it would be rejected."
fi

echo "Time Tracker $VERSION (build $BUILD_NUMBER) - $([[ $TEST == 1 ]] && echo 'TEST build, not notarized' || echo 'release')"
echo "Signing identity: $IDENTITY"

# ---------------------------------------------------------------- build
step "Building and signing"
if [[ $TEST == 0 ]]; then
  # Record the version in the source plist so the repo matches what shipped (commit it).
  $PB -c "Set :CFBundleShortVersionString $VERSION" -c "Set :CFBundleVersion $BUILD_NUMBER" "$PLIST"
fi
TT_SIGN_IDENTITY="$IDENTITY" TT_TIMESTAMP="$TS_FLAG" TT_BUILD_DIR="$ROOT/build" TT_ARCHS="${TT_ARCHS:-arm64 x86_64}" \
  TT_VERSION="$VERSION" TT_BUILD_NUMBER="$BUILD_NUMBER" "$ROOT/scripts/build.sh"

# ---------------------------------------------------------------- verify signature
verify_app() {
  step "Verifying the app signature"
  codesign --verify --deep --strict --verbose=2 "$APP"
  local info; info="$(codesign -dvv "$APP" 2>&1)"
  grep -q "flags=0x[0-9a-f]*(.*runtime" <<<"$info" || die "hardened runtime is not enabled on the app"
  if [[ $TEST == 0 ]]; then
    grep -q "^Timestamp=" <<<"$info" || die "the app signature has no secure timestamp (notarization requires one)"
    grep -q "Authority=Developer ID Application" <<<"$info" || die "the app is not signed with a Developer ID Application certificate"
  fi
  echo "$info" | grep -E "^(Identifier|Authority|TeamIdentifier|Timestamp)|flags=" || true
}
verify_app

notarize() { # notarize <file>
  local file="$1" out status id
  step "Notarizing $(basename "$file") (usually 2-10 minutes)"
  out="$(xcrun notarytool submit "$file" "${NOTARY_AUTH[@]}" --wait --output-format json)" || { echo "$out" >&2; die "notarytool submit failed (check the Issuer ID, key and network)"; }
  status="$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' <<<"$out")"
  id="$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' <<<"$out")"
  if [[ "$status" != "Accepted" ]]; then
    echo "notarization status: $status (submission $id)" >&2
    xcrun notarytool log "$id" "${NOTARY_AUTH[@]}" >&2 || true
    die "notarization was not accepted; the log above lists the problems"
  fi
  echo "Accepted (submission $id)"
}

# ---------------------------------------------------------------- notarize + staple the app
rm -rf "$STAGE"; mkdir -p "$STAGE" "$DIST"
if [[ $TEST == 0 ]]; then
  ditto -c -k --keepParent "$APP" "$STAGE/TimeTracker-app.zip"
  notarize "$STAGE/TimeTracker-app.zip"
  step "Stapling the app"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  spctl -a -t exec -vv "$APP"
fi

# ---------------------------------------------------------------- DMG
step "Creating $(basename "$DMG")"
mkdir -p "$STAGE/dmg"
ditto "$APP" "$STAGE/dmg/Time Tracker.app"
ln -s /Applications "$STAGE/dmg/Applications"
rm -f "$DMG"
hdiutil create -volname "Time Tracker" -srcfolder "$STAGE/dmg" -fs HFS+ -format UDZO -imagekey zlib-level=9 -ov "$DMG" >/dev/null
if [[ $TEST == 0 ]]; then
  codesign --force --sign "$IDENTITY" --timestamp "$DMG"
else
  codesign --force --sign "$IDENTITY" "$DMG"
fi
codesign --verify --verbose=2 "$DMG"

if [[ $TEST == 0 ]]; then
  notarize "$DMG"
  step "Stapling and validating the DMG"
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl -a -t open --context context:primary-signature -vv "$DMG"
else
  echo "Test build: skipping notarization. Gatekeeper will say the app can't be checked for malware:"
  spctl -a -t open --context context:primary-signature -vv "$DMG" 2>&1 | sed 's/^/    /' || true
fi

# ---------------------------------------------------------------- appcast
APPCAST_URL="${TT_APPCAST_URL:-$(org_get apple.appcastURL)}"
[[ $TEST == 1 || -n "$APPCAST_URL" ]] || die "no appcast URL: set TT_APPCAST_URL or apple.appcastURL in the organization config."
URL_PREFIX="${TT_DOWNLOAD_URL_PREFIX:-${APPCAST_URL%/*}/}"
[[ "$URL_PREFIX" == */ ]] || URL_PREFIX="$URL_PREFIX/"
if [[ $TEST == 1 ]]; then
  UPDATES="$STAGE/appcast-dryrun"   # exercises generate_appcast + EdDSA signing without touching dist/updates
else
  UPDATES="$DIST/updates"
fi
if [[ $TEST == 0 || ( -n "$APPCAST_URL" && -n "$("$SPARKLE_BIN/generate_keys" --account "$SPARKLE_ACCOUNT" -p 2>/dev/null || true)" ) ]]; then
  step "Generating appcast.xml ($([[ $TEST == 1 ]] && echo dry run || echo "$UPDATES"))"
  mkdir -p "$UPDATES"
  cp "$DMG" "$UPDATES/TimeTracker-$VERSION.dmg"
  [[ -f "$ROOT/../docs/release-notes/$VERSION.md" ]] && cp "$ROOT/../docs/release-notes/$VERSION.md" "$UPDATES/TimeTracker-$VERSION.md"
  SIGN_ARGS=(--account "$SPARKLE_ACCOUNT")
  # Non-interactive runs (no Keychain prompt possible): export the key with generate_keys -x to a private temp file,
  # point TT_SPARKLE_KEY_FILE at it, and delete it afterwards.
  [[ -n "${TT_SPARKLE_KEY_FILE:-}" ]] && SIGN_ARGS=(--ed-key-file "$TT_SPARKLE_KEY_FILE")
  ARGS=("${SIGN_ARGS[@]}" --download-url-prefix "$URL_PREFIX" --embed-release-notes)
  [[ -n "$CHANNEL" ]] && ARGS+=(--channel "$CHANNEL")
  "$SPARKLE_BIN/generate_appcast" "${ARGS[@]}" "$UPDATES"
  grep -q "sparkle:edSignature" "$UPDATES/appcast.xml" || die "appcast.xml has no EdDSA signature"
  [[ $TEST == 1 ]] && grep -E "enclosure|shortVersionString|<sparkle:version>" "$UPDATES/appcast.xml" | sed 's/^/    /'
fi

step "Done"
ls -lh "$DMG"
if [[ $TEST == 1 ]]; then
  echo "Internal test build (not notarized). Testers: open the DMG, drag Time Tracker to Applications, then on first launch"
  echo "go to System Settings > Privacy & Security > Open Anyway. See docs/RELEASING.md."
else
  echo "Upload $DMG and everything in $UPDATES/ (appcast.xml included) to your release host. See docs/RELEASING.md."
  echo "Commit the version bump in Resources/Info.plist and tag it:  git tag v$VERSION"
fi
