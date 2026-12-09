'use strict';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

function canRestartUpdate(entries) {
  return !entries.some((entry) => !entry.stop);
}

module.exports = { canRestartUpdate, UPDATE_CHECK_INTERVAL_MS };
