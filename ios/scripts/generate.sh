#!/bin/zsh
# Generates ios/TimeTracker.xcodeproj from ios/project.yml (XcodeGen: brew install xcodegen).
set -euo pipefail
cd "$(dirname "$0")/.."
command -v xcodegen >/dev/null || { echo "xcodegen not found: brew install xcodegen" >&2; exit 1; }
source scripts/org-env.sh
xcodegen generate --spec project.yml
