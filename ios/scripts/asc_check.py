#!/usr/bin/env python3
"""Read-only App Store Connect check: does an app record exist for the bundle id, and what builds does it have?
Needs PyJWT, cryptography, requests (pip install pyjwt cryptography requests). Never prints the key.
Usage: asc_check.py [bundle_id]"""
import os, sys, time, json
import jwt, requests

def org(key):
    """Value from the organization config ($TT_ORGANIZATION_FILE, else <repo root>/organization.json), or ""."""
    path = os.environ.get("TT_ORGANIZATION_FILE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "organization.json")
    try:
        value = json.load(open(path))
        for part in key.split("."):
            value = value[part]
        return value if isinstance(value, str) else ""
    except Exception:
        return ""

KEY_ID = os.environ.get("ASC_KEY_ID") or org("apple.notaryKeyId")
ISSUER = os.environ.get("ASC_ISSUER_ID") or org("apple.ascIssuerId")
if not KEY_ID or not ISSUER:
    sys.exit("Set ASC_KEY_ID (or apple.notaryKeyId in the organization config) and ASC_ISSUER_ID (or apple.ascIssuerId).")
KEY_PATH = os.environ.get("ASC_KEY_PATH", os.path.expanduser(f"~/.appstoreconnect/private_keys/AuthKey_{KEY_ID}.p8"))
BUNDLE = sys.argv[1] if len(sys.argv) > 1 else (os.environ.get("TT_BUNDLE_ID") or org("apple.bundleId") or "com.example.timetracker")

def token():
    now = int(time.time())
    return jwt.encode({"iss": ISSUER, "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"},
                      open(KEY_PATH).read(), algorithm="ES256", headers={"kid": KEY_ID, "typ": "JWT"})

def get(path, **params):
    r = requests.get("https://api.appstoreconnect.apple.com" + path, params=params, headers={"Authorization": "Bearer " + token()}, timeout=30)
    return r.status_code, r.json() if r.content else {}

st, apps = get("/v1/apps", **{"filter[bundleId]": BUNDLE})
print("apps status", st)
if st != 200: print(json.dumps(apps.get("errors", apps))[:500]); sys.exit(2)
data = apps.get("data", [])
if not data:
    print(f"NO App Store Connect app record for {BUNDLE}"); sys.exit(1)
app = data[0]
print("app record:", app["id"], app["attributes"]["name"], "sku:", app["attributes"].get("sku"))
st, b = get(f"/v1/apps/{app['id']}/builds", limit=5, sort="-uploadedDate")
for x in b.get("data", []):
    a = x["attributes"]; print("build", a["version"], a["processingState"], a["uploadedDate"], "expired" if a.get("expired") else "")
if not b.get("data"): print("no builds uploaded yet")
