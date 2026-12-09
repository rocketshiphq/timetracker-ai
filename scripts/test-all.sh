#!/usr/bin/env bash
# Run every test suite in the repo and print a one-line summary per suite.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
run() { local name="$1"; shift; echo "== $name"; if "$@"; then echo "-- $name: OK"; else echo "-- $name: FAILED"; fail=1; fi; }
run backend bash -c "cd '$ROOT/backend' && '$ROOT/.venv/bin/python' -m pytest -q tests 2>&1 | tail -1"
run tools bash -c "cd '$ROOT' && .venv/bin/python -m pytest -q tools/tests scripts/tests 2>&1 | tail -1"
[[ -d "$ROOT/web/tests" ]] && run web bash -c "cd '$ROOT' && node --test web/tests 2>&1 | grep -E '(tests|pass|fail) [0-9]+' && node --test web/tests 2>&1 | grep -q 'fail 0'"
[[ -d "$ROOT/extension/tests" ]] && run extension bash -c "cd '$ROOT' && node --test extension/tests 2>&1 | grep -E '(tests|pass|fail) [0-9]+' && node --test extension/tests 2>&1 | grep -q 'fail 0'"
[[ -d "$ROOT/windows/test" ]] && run windows bash -c "cd '$ROOT/windows' && node --test 'test/*.test.js' 2>&1 | grep -q '^ℹ fail 0'"
[[ -f "$ROOT/mac/Package.swift" ]] && run mac bash -c "cd '$ROOT/mac' && swift test 2>&1 | grep -E 'Executed|passed|failed' | tail -3"
exit $fail
