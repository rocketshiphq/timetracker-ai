# Sourced by generate.sh / testflight.sh / test.sh. Exports the organization settings that XcodeGen expands in project.yml:
#   TT_BUNDLE_ID, TT_TEAM_ID, TT_API_BASE_URL, TT_WEB_BASE_URL, TT_ASC_KEY_ID, TT_ASC_ISSUER_ID
# Source: $TT_ORGANIZATION_FILE, else <repo root>/organization.json. Absent file -> neutral defaults
# (com.example.timetracker, no team, no default server). Already-exported TT_* variables win.
_tt_ios_dir="${0:A:h}"
_tt_org_file="${TT_ORGANIZATION_FILE:-${_tt_ios_dir:h:h}/organization.json}"
_tt_org_get() {
  /usr/bin/python3 -c '
import json, sys
path, key = sys.argv[1:3]
try:
    value = json.load(open(path))
    for part in key.split("."):
        value = value[part]
    print(value.strip() if isinstance(value, str) else "")
except Exception:
    print("")
' "$_tt_org_file" "$1"
}
_tt_v="$(_tt_org_get apple.bundleId)";      export TT_BUNDLE_ID="${TT_BUNDLE_ID:-${_tt_v:-com.example.timetracker}}"
_tt_v="$(_tt_org_get apple.teamId)";        export TT_TEAM_ID="${TT_TEAM_ID-$_tt_v}"
_tt_v="$(_tt_org_get apiBaseURL)";          export TT_API_BASE_URL="${TT_API_BASE_URL-$_tt_v}"
_tt_v="$(_tt_org_get webBaseURL)";          export TT_WEB_BASE_URL="${TT_WEB_BASE_URL-$_tt_v}"
_tt_v="$(_tt_org_get apple.notaryKeyId)";   export TT_ASC_KEY_ID="${TT_ASC_KEY_ID-$_tt_v}"
_tt_v="$(_tt_org_get apple.ascIssuerId)";   export TT_ASC_ISSUER_ID="${TT_ASC_ISSUER_ID-$_tt_v}"
unset _tt_v
