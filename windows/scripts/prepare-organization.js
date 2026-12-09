'use strict';
// Writes windows/organization.json (packaged with the app) from the organization configuration:
// TT_ORGANIZATION_FILE, else <repo root>/organization.json. Absent file -> neutral defaults.
const fs = require('fs');
const path = require('path');

const windowsRoot = path.join(__dirname, '..');

function readOrganization(env = process.env) {
  const file = env.TT_ORGANIZATION_FILE || path.join(windowsRoot, '..', 'organization.json');
  if (!fs.existsSync(file)) {
    if (env.TT_ORGANIZATION_FILE) throw new Error(`TT_ORGANIZATION_FILE not found: ${file}`);
    return {};
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function packagedSubset(org) {
  const w = (org && org.windows) || {};
  return {
    organizationName: org.organizationName || '',
    apiBaseURL: org.apiBaseURL || '',
    webBaseURL: org.webBaseURL || '',
    windows: { appId: w.appId || '', updateURL: w.updateURL || '' },
  };
}

if (require.main === module) {
  const out = path.join(windowsRoot, 'organization.json');
  fs.writeFileSync(out, JSON.stringify(packagedSubset(readOrganization()), null, 2) + '\n');
  console.log(`Wrote ${out}`);
}

module.exports = { readOrganization, packagedSubset };
