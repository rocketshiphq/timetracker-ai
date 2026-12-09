#!/usr/bin/env bash
# Emulator smoke run against a LOCAL demo backend (never production):
#   cd backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8813
# Boots a headless emulator, installs the APK, connects via the deep link, starts and stops a timer,
# verifies the result through the API and saves screenshots to docs/screenshots/android-*.png.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/.." && pwd)"
SDK="${ANDROID_SDK_ROOT:-/opt/homebrew/share/android-commandlinetools}"
APK="${1:-$ROOT/app/build/outputs/apk/release/app-release.apk}"
AVD="${AVD:-TimeTrackerAVD}"
PORT="${EMU_PORT:-5580}"
TOKEN="${TT_TOKEN:-demo-member-token-000000000000000}"
LOCAL_API="${LOCAL_API:-http://localhost:8813}"
ORG_FILE="${TT_ORGANIZATION_FILE:-$REPO/organization.json}"
PKG="${TT_APPLICATION_ID:-$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["android"]["applicationId"])' "$ORG_FILE" 2>/dev/null || echo com.example.timetracker)}"
SHOTS="$REPO/docs/screenshots"
export ADB="$SDK/platform-tools/adb" ANDROID_SERIAL="emulator-$PORT"
UI="python3 -I $ROOT/scripts/ui.py"
mkdir -p "$SHOTS"

shot() { "$ADB" exec-out screencap -p > "$SHOTS/android-$1.png"; echo "screenshot android-$1.png"; }
api() { curl -sf -u "$TOKEN:api_token" "$LOCAL_API$1"; }
wait_for() { # wait_for <seconds> <label> <cmd...>
  local t=$1 label=$2; shift 2
  for _ in $(seq "$t"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "TIMEOUT waiting for $label" >&2; return 1
}

curl -sf "$LOCAL_API/healthz" >/dev/null 2>&1 || api /tt/v1/session >/dev/null || { echo "local backend not reachable at $LOCAL_API" >&2; exit 1; }

if ! "$ADB" get-state >/dev/null 2>&1; then
  echo "booting $AVD on $PORT (headless)"
  "$SDK/emulator/emulator" -avd "$AVD" -port "$PORT" -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect >/dev/null 2>&1 &
  wait_for 300 "emulator" "$ADB" get-state
fi
wait_for 300 "boot" bash -c "[ \"\$($ADB shell getprop sys.boot_completed | tr -d '\r')\" = 1 ]"
"$ADB" shell input keyevent KEYCODE_WAKEUP
"$ADB" shell wm dismiss-keyguard || true

"$ADB" uninstall $PKG >/dev/null 2>&1 || true
"$ADB" install -r "$APK"
"$ADB" shell pm grant $PKG android.permission.POST_NOTIFICATIONS
"$ADB" shell am start -W -n $PKG/.MainActivity >/dev/null
wait_for 20 "connect screen" $UI has "Connect"
shot 01-connect

# Deep link from the web app Profile page; the app asks for confirmation before using the token.
"$ADB" shell am start -W -a android.intent.action.VIEW \
  -d "'timetracker://connect?token=$TOKEN&base=http%3A%2F%2F10.0.2.2%3A8813'" $PKG >/dev/null
wait_for 20 "confirm dialog" $UI has "Connect Time Tracker?"
shot 02-confirm
$UI tap "Connect" --last   # the dialog button is the later window
wait_for 30 "timer screen" $UI has "What are you working on?" --contains
echo "connected"

DESC="Android smoke $(date +%H%M%S)"
$UI tap "What are you working on?" --contains
"$ADB" shell input text "${DESC// /%s}"
"$ADB" shell input keyevent KEYCODE_BACK   # hide the keyboard
sleep 1
$UI tap "Start"
wait_for 20 "running timer on server" bash -c "api() { curl -sf -u '$TOKEN:api_token' '$LOCAL_API'\$1; }; api /api/v9/me/time_entries/current | grep -q 'Android smoke'"
echo "server shows running entry: $(api /api/v9/me/time_entries/current | python3 -c 'import sys,json; e=json.load(sys.stdin); print(e["description"], e["duration"])')"
sleep 3
shot 03-running
$UI has "Stop" --contains
$UI tap "Stop" --contains
wait_for 20 "stopped on server" bash -c "curl -sf -u '$TOKEN:api_token' '$LOCAL_API/api/v9/me/time_entries/current' | grep -q '^null'"
echo "server entry stopped: $(api /api/v9/me/time_entries | python3 -c 'import sys,json; e=json.load(sys.stdin)[0]; print(e["description"], e["duration"], "s")')"
sleep 2
shot 04-list

for tab in Week Favourites Settings; do
  $UI tap "$tab"; sleep 2; shot "05-$(echo "$tab" | tr A-Z a-z)"
done
echo "SMOKE OK"
