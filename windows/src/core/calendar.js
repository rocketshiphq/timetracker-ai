'use strict';

// Assign parallel entries to separate columns within each overlapping group.
function calendarBlocks(entries, dayStart, dayEnd, now) {
  const blocks = entries.filter((e) => !e.server_deleted_at).map((entry) => ({
    entry, start: Math.max(Date.parse(entry.start), dayStart),
    end: Math.min(entry.stop ? Date.parse(entry.stop) : now, dayEnd),
  })).filter((b) => b.end > b.start).sort((a, b) => a.start - b.start || b.end - a.end);
  let group = [], lanes = [];
  function finishGroup() {
    for (const block of group) block.columns = lanes.length;
    group = []; lanes = [];
  }
  for (const block of blocks) {
    if (lanes.every((end) => end <= block.start)) finishGroup();
    const free = lanes.findIndex((end) => end <= block.start);
    block.column = free < 0 ? lanes.length : free;
    lanes[block.column] = block.end;
    group.push(block);
  }
  finishGroup();
  return blocks;
}

function splitBounds(entry, now) {
  const first = (Math.floor(Date.parse(entry.start) / 60000) + 1) * 60000;
  const last = (Math.ceil((entry.stop ? Date.parse(entry.stop) : now) / 60000) - 1) * 60000;
  return first <= last ? { first, last } : null;
}

module.exports = { calendarBlocks, splitBounds };
