'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/core/duration');

test('format hms / hm / compact / decimal', () => {
  assert.equal(D.hms(3909), '1:05:09');
  assert.equal(D.hms(0), '0:00:00');
  assert.equal(D.hms(-5), '0:00:00');
  assert.equal(D.hm(3909), '1:05');
  assert.equal(D.compact(3909), '1h 05m');
  assert.equal(D.compact(2520), '42m');
  assert.equal(D.compact(0), '0m');
  assert.equal(D.decimalHours(4500), '1.25 h');
});

test('parse colon forms', () => {
  assert.equal(D.parse('1:30'), 5400);
  assert.equal(D.parse('1:30:15'), 5415);
  assert.equal(D.parse('0:45'), 2700);
  assert.equal(D.parse(':30'), 1800);
});

test('parse unit and decimal forms', () => {
  assert.equal(D.parse('1h 30m'), 5400);
  assert.equal(D.parse('1h30'), 5400);
  assert.equal(D.parse('90m'), 5400);
  assert.equal(D.parse('45min'), 2700);
  assert.equal(D.parse('2 hours'), 7200);
  assert.equal(D.parse('30s'), 30);
  assert.equal(D.parse('1.5'), 5400);
  assert.equal(D.parse('1,5'), 5400);
  assert.equal(D.parse('90'), 5400);
});

test('parse rejects junk', () => {
  for (const bad of ['', '  ', 'abc', '1:2:3:4', '1x', '1h foo', '1:a']) assert.equal(D.parse(bad), null, bad);
});

test('entrySeconds for stopped and running entries', () => {
  const start = '2026-10-22T08:00:00Z';
  assert.equal(D.entrySeconds({ start, stop: '2026-10-22T09:30:00Z' }), 5400);
  assert.equal(D.entrySeconds({ start, stop: null }, Date.parse('2026-10-22T08:01:05Z')), 65);
  assert.equal(D.entrySeconds(null, 0), 0);
});
