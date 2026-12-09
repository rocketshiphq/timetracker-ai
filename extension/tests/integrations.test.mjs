import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseHTML } from './helpers/mini-dom.mjs';
import * as I from '../lib/integrations.js';
import { DEFAULT_SETTINGS, integrationEnabled } from '../lib/core.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => parseHTML(readFileSync(join(dir, name), 'utf8'));
const get = (id) => I.INTEGRATIONS.find((i) => i.id === id);

test('mini DOM selectors behave', () => {
  const d = load('github-issue.html');
  assert.equal(d.title.startsWith('Crash on startup'), true);
  assert.equal(d.querySelectorAll('h1.gh-header-title bdi').length, 1);
  assert.equal(d.querySelectorAll('.gh-header-title .js-issue-title').length, 1);
  assert.equal(d.querySelectorAll('bdi.nope').length, 0);
});

test('findIntegration routes by host', () => {
  assert.equal(I.findIntegration('https://app.clickup.com/t/86abc').id, 'clickup');
  assert.equal(I.findIntegration('https://www.notion.so/Q4-Roadmap-0123456789abcdef0123456789abcdef').id, 'notion');
  assert.equal(I.findIntegration('https://docs.google.com/document/d/abc123/edit').id, 'google');
  assert.equal(I.findIntegration('https://docs.google.com/forms/d/abc/edit'), null);
  assert.equal(I.findIntegration('https://mail.google.com/mail/u/0/#inbox').id, 'gmail');
  assert.equal(I.findIntegration('https://github.com/a/b/issues/1').id, 'github');
  assert.equal(I.findIntegration('https://example.com/'), null);
  assert.equal(I.findIntegration('https://evilnotion.so.example.com/'), null);
});

test('ClickUp: description, context and prefix matching', () => {
  const info = get('clickup').extract(load('clickup-task.html'), 'https://app.clickup.com/t/86abc');
  assert.equal(info.description, '[86abc] Fix login redirect bug');
  assert.deepEqual(info.context, ['Sprint 12', 'Q4 Folder', 'Acme Apps']);
  assert.equal(I.entryMatchesInfo({ description: '[86abc] Something older' }, info), true);
  assert.equal(I.entryMatchesInfo({ description: '[86abcd] x' }, info), false);
  assert.equal(get('clickup').extract(load('clickup-task.html'), 'https://app.clickup.com/home'), null);
});

test('Notion: title from page DOM, falls back to document title, id from URL', () => {
  const url = 'https://www.notion.so/acme/Q4-Roadmap-0123456789ABCDEF0123456789abcdef';
  const a = get('notion').extract(load('notion-page.html'), url);
  assert.equal(a.title, 'Q4 Roadmap');
  assert.equal(a.description, 'Q4 Roadmap');
  assert.equal(a.key, '0123456789abcdef0123456789abcdef');
  const b = get('notion').extract(load('notion-no-dom-title.html'), 'https://www.notion.so/0123456789abcdef0123456789abcdef');
  assert.equal(b.title, 'Weekly Notes');
  assert.equal(get('notion').extract(load('notion-page.html'), 'https://www.notion.so/acme'), null);
  const peek = get('notion').extract(load('notion-page.html'), 'https://www.notion.so/db?p=0123456789abcdef0123456789abcdef&pm=s');
  assert.equal(peek.key, '0123456789abcdef0123456789abcdef');
});

test('Google Docs/Sheets/Slides: title input, then document title with suffix stripped', () => {
  const a = get('google').extract(load('gdoc.html'), 'https://docs.google.com/document/d/1AbC_d-9/edit');
  assert.equal(a.title, 'Client Proposal');
  assert.equal(a.key, '1AbC_d-9');
  const b = get('google').extract(load('gsheet-title-only.html'), 'https://docs.google.com/spreadsheets/d/XYZ123/edit#gid=0');
  assert.equal(b.title, 'Budget 2026');
  assert.equal(b.description, 'Budget 2026');
  assert.equal(get('google').extract(load('gdoc.html'), 'https://docs.google.com/document/u/0/'), null);
});

test('Gmail: subject only in thread view', () => {
  const doc = load('gmail-thread.html');
  const t = get('gmail').extract(doc, 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQbdkjHhZZZ');
  assert.equal(t.title, 'Re: Invoice for October');
  assert.equal(t.key, 'FMfcgzQbdkjHhZZZ');
  assert.ok(get('gmail').extract(doc, 'https://mail.google.com/mail/u/0/#label/Clients/FMfcgzQbdkjHhZZZ'));
  assert.equal(get('gmail').extract(doc, 'https://mail.google.com/mail/u/0/#inbox'), null);
  assert.equal(get('gmail').extract(doc, 'https://mail.google.com/mail/u/0/#search/foo'), null);
  const fallback = get('gmail').extract(parseHTML('<title>Quarterly plan - me@x.com - Company Mail - Gmail</title>'), 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQbdkjHhZZZ');
  assert.equal(fallback.title, 'Quarterly plan');
});

test('GitHub: issue and PR, [owner/repo#n] prefix, repo as project context', () => {
  const a = get('github').extract(load('github-issue.html'), 'https://github.com/octo-org/time-tracker/issues/42');
  assert.equal(a.description, '[octo-org/time-tracker#42] Crash on startup');
  assert.deepEqual(a.context, ['time-tracker', 'octo-org']);
  assert.equal(I.entryMatchesInfo({ description: '[octo-org/time-tracker#42] Crash on startup' }, a), true);
  assert.equal(I.entryMatchesInfo({ description: '[octo-org/time-tracker#4] x' }, a), false);
  const pr = get('github').extract(load('github-pr-title-only.html'), 'https://github.com/octo-org/time-tracker/pull/7/files');
  assert.equal(pr.title, 'Add reminders by octocat');
  assert.equal(pr.key, 'octo-org/time-tracker#7');
  assert.equal(get('github').extract(load('github-issue.html'), 'https://github.com/octo-org/time-tracker'), null);
});

test('entryMatchesInfo without prefix needs an exact description', () => {
  const info = { description: 'Budget 2026', matchPrefix: null };
  assert.equal(I.entryMatchesInfo({ description: 'Budget 2026' }, info), true);
  assert.equal(I.entryMatchesInfo({ description: 'Budget 2026 v2' }, info), false);
  assert.equal(I.entryMatchesInfo(null, info), false);
});

test('defaults: only ClickUp is on; optional integrations register only with permission', () => {
  const d = I.defaultIntegrationSettings();
  assert.equal(d.clickup, true);
  assert.deepEqual(Object.keys(d).filter((k) => d[k]), ['clickup']);
  assert.ok(Object.keys(d).length >= 24);
  assert.equal(integrationEnabled(DEFAULT_SETTINGS, 'clickup'), true);
  assert.equal(integrationEnabled({ integrations: { clickup: false } }, 'clickup'), false);
  assert.equal(integrationEnabled({}, 'github'), false);
  const on = { notion: true, github: true, gmail: true };
  assert.deepEqual(I.integrationsToRegister(on, []), []);
  assert.deepEqual(I.integrationsToRegister(on, ['https://github.com/*']), ['github']);
  assert.deepEqual(I.integrationsToRegister(on, ['https://www.notion.so/*', 'https://notion.so/*', 'https://mail.google.com/*']), ['notion', 'gmail']);
  assert.deepEqual(I.integrationsToRegister({ github: false }, ['https://github.com/*']), []);
  assert.ok(I.OPTIONAL_INTEGRATIONS.every((i) => i.id !== 'clickup'));
});
