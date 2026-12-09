#!/usr/bin/env bash
# Builds extension/dist/time-tracker-extension-<version>.zip containing only runtime files.
set -euo pipefail
exec python3 "$(dirname "$0")/package.py" "$@"
