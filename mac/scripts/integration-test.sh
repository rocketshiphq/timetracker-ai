#!/usr/bin/env bash
# Runs the API integration tests (start/stop/current/manual entry/offline replay) against a local backend.
# Skips cleanly (exit 0) when no server is reachable.
#   scripts/integration-test.sh                       # uses http://127.0.0.1:8765 and the demo member token
#   TT_INTEGRATION_BASE=http://127.0.0.1:8791 scripts/integration-test.sh
#   TT_START_BACKEND=1 scripts/integration-test.sh    # start a throwaway in-memory backend on a free port
# Start a server yourself with:
#   cd backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port 8765
set -euo pipefail
cd "$(dirname "$0")/.."
export TT_INTEGRATION_BASE="${TT_INTEGRATION_BASE:-http://127.0.0.1:8765}"
SERVER_PID=""
if [[ "${TT_START_BACKEND:-0}" == "1" ]]; then
  PORT=$((20000 + RANDOM % 20000))
  export TT_INTEGRATION_BASE="http://127.0.0.1:$PORT"
  (cd ../backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port "$PORT" >/dev/null 2>&1) &
  SERVER_PID=$!
  trap '[[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null || true' EXIT
  for _ in $(seq 1 30); do curl -sf "$TT_INTEGRATION_BASE/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
fi
if ! curl -sf --max-time 2 "$TT_INTEGRATION_BASE/healthz" >/dev/null 2>&1; then
  echo "SKIP: no backend at $TT_INTEGRATION_BASE (see the header of this script to start one)"
  exit 0
fi
echo "Integration tests against $TT_INTEGRATION_BASE"
swift test --filter IntegrationTests
