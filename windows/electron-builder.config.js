'use strict';
// electron-builder configuration. Organization-specific values (appId, copyright, update feed) come from the
// organization configuration (TT_ORGANIZATION_FILE, else <repo root>/organization.json); see README.md.
const { readOrganization } = require('./scripts/prepare-organization');

const org = readOrganization();
const w = org.windows || {};
const updateURL = (process.env.TT_UPDATE_URL || w.updateURL || '').trim();

const config = {
  appId: w.appId || 'com.example.timetracker',
  productName: 'Time Tracker',
  copyright: w.copyright || 'Copyright (c) Time Tracker contributors',
  directories: { output: 'dist', buildResources: 'build' },
  files: ['package.json', 'organization.json', 'src/**/*', 'assets/**/*', '!**/*.map'],
  // Keep the same relative font URL from src/renderer in the checkout and in app.asar.
  extraResources: [{ from: '../web/fonts', to: 'web/fonts' }],
  asar: true,
  compression: 'normal',
  protocols: [{ name: 'Time Tracker', schemes: ['timetracker'] }],
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'assets/icon.png',
    artifactName: 'TimeTracker-Setup-${version}.${ext}',
    // No code-signing certificate by default (see README.md, "Code signing"): build unsigned.
    signExecutable: false,
    verifyUpdateCodeSignature: false,
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    allowToChangeInstallationDirectory: false,
    deleteAppDataOnUninstall: false,
    runAfterFinish: true,
    shortcutName: 'Time Tracker',
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
  },
};
if (updateURL) config.publish = [{ provider: 'generic', url: updateURL }];

module.exports = config;
