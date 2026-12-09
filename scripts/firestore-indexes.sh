#!/usr/bin/env bash
# Composite indexes for Time Tracker's own collections (additive; other collections untouched).
set -euo pipefail
ORG="$(cd "$(dirname "$0")" && pwd)/organization.py"
PROJECT="${PROJECT:-$(python3 "$ORG" get gcp.project)}"; DB="${DB:-$(python3 "$ORG" get gcp.firestoreDatabase '(default)')}"; P="${PREFIX:-timetracker_}"
idx() {
  local collection="$1" field output; shift
  local fields=()
  for field in "$@"; do fields+=(--field-config "field-path=$field,order=ascending"); done
  if output=$(gcloud firestore indexes composite create --project "$PROJECT" --database "$DB" --async --quiet \
      --collection-group "$collection" "${fields[@]}" 2>&1); then
    printf '%s\n' "$output"
  elif ! grep -qi "already exists" <<< "$output"; then
    printf '%s\n' "$output" >&2
    return 1
  fi
}
idx "${P}time_entries" user_id start_ts
idx "${P}time_entries" user_id stop_ts start_ts
idx "${P}time_entries" deleted_ts project_id running workspace_id start_ts duration
idx "${P}time_entries" workspace_id start_ts
idx "${P}time_entries" user_id at_ts
idx "${P}audit_log" workspace_id at_ts
gcloud firestore indexes composite list --project "$PROJECT" --database "$DB" --format="table(name.basename(),state)" | grep -i -E "state|READY|CREATING" | head -20
