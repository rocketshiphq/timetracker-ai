#!/bin/zsh
# Runs the iPhone unit tests on an iOS Simulator, then the shared TimeTrackerCore tests (swift test).
#   scripts/test.sh [simulator name or UDID]      (default: first available iPhone)
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/org-env.sh
SIM=${1:-$(xcrun simctl list devices available | grep -m1 -E "iPhone" | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')}
[[ -n "$SIM" ]] || { echo "No iPhone simulator available (xcrun simctl list devices available)" >&2; exit 1; }
DEST="platform=iOS Simulator,id=$SIM"
scripts/generate.sh >/dev/null
echo "==> iPhone app tests on $SIM"
xcodebuild -project TimeTracker.xcodeproj -scheme TimeTracker -destination "$DEST" -derivedDataPath build/dd test | grep -E "error:|Executed [0-9]+ tests|TEST (SUCCEEDED|FAILED)" | tail -5
echo "==> TimeTrackerCore tests (shared package, host)"
(cd ../mac && swift test 2>&1 | grep -E "error:|Executed [0-9]+ tests" | tail -2)
