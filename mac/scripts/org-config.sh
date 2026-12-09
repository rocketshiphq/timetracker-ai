# Sourced by build.sh and release.sh. Reads the organization configuration JSON:
#   $TT_ORGANIZATION_FILE, else <repo root>/organization.json (absent in a plain public checkout -> neutral defaults).
# Usage: org_get apple.bundleId [default]   (prints the string value, or the default when missing/empty)
ORG_FILE="${TT_ORGANIZATION_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/organization.json}"
org_get() {
  /usr/bin/python3 -c '
import json, sys
path, key, default = sys.argv[1:4]
try:
    with open(path) as f:
        value = json.load(f)
    for part in key.split("."):
        value = value[part]
    value = value.strip() if isinstance(value, str) else ""
except Exception:
    value = ""
print(value or default)
' "$ORG_FILE" "$1" "${2:-}"
}
