// Page integrations: where a "start timer" button appears and how the task/description is derived.
// Everything here works on a minimal DOM surface (querySelectorAll, textContent, value, title) so it can be unit tested
// with HTML fixtures. Selectors are best effort and tried in order because these sites change their markup often.
import { buildClickUpDescription, extractClickUpTaskId } from './core.js';
import { findTitleElement, readTitle, readContextNames } from './clickup-dom.js';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function textOf(el) {
  if (!el) return '';
  return clean(typeof el.value === 'string' && el.value ? el.value : el.textContent);
}

function firstMatch(doc, selectors) {
  for (const sel of selectors) {
    let nodes;
    try { nodes = doc.querySelectorAll(sel); } catch { continue; }
    for (const el of nodes) if (textOf(el)) return el;
  }
  return null;
}

function stripSuffix(title, patterns) {
  let t = clean(title);
  for (const p of patterns) t = t.replace(p, '');
  return clean(t);
}

function pathOf(url) {
  try { return new URL(url); } catch { return null; }
}

// ---------- ClickUp ----------
const clickup = {
  id: 'clickup',
  label: 'ClickUp',
  origins: ['https://app.clickup.com/*'],
  placement: 'after',
  defaultEnabled: true,
  matches: (url) => pathOf(url)?.hostname === 'app.clickup.com',
  extract(doc, url) {
    const key = extractClickUpTaskId(url);
    if (!key) return null;
    const el = findTitleElement(doc);
    if (!el) return null;
    const title = readTitle(el);
    return { key, title, description: buildClickUpDescription(key, title), matchPrefix: `[${key}]`, context: readContextNames(doc), anchor: el };
  },
};

// ---------- Notion ----------
const NOTION_TITLE = ['h1.notion-page-block', '.notion-page-block h1', '.notion-header-block h1', '[data-content-editable-root] h1', 'h1'];
const notion = {
  id: 'notion',
  label: 'Notion',
  origins: ['https://www.notion.so/*', 'https://notion.so/*'],
  placement: 'floating',
  matches: (url) => /(^|\.)notion\.so$/.test(pathOf(url)?.hostname || ''),
  extract(doc, url) {
    const u = pathOf(url);
    if (!u) return null;
    const m = (u.searchParams.get('p') || u.pathname).match(/([0-9a-f]{32})\/?$/i);
    if (!m) return null;
    const el = firstMatch(doc, NOTION_TITLE);
    const title = el ? textOf(el) : stripSuffix(doc.title, [/\s*\|\s*Notion\s*$/i]);
    if (!title || /^notion$/i.test(title)) return null;
    return { key: m[1].toLowerCase(), title, description: title, matchPrefix: null, context: [], anchor: el };
  },
};

// ---------- Google Docs / Sheets / Slides ----------
const GOOGLE_TITLE = ['input.docs-title-input', '#docs-title-widget input', '.docs-title-input-label-inner', '[aria-label="Rename"]'];
const GOOGLE_SUFFIX = [/\s*[-–]\s*Google\s+(Docs|Sheets|Slides)\s*$/i];
const google = {
  id: 'google',
  label: 'Google Docs, Sheets and Slides',
  origins: ['https://docs.google.com/*'],
  placement: 'floating',
  matches: (url) => {
    const u = pathOf(url);
    return !!u && u.hostname === 'docs.google.com' && /^\/(document|spreadsheets|presentation)\/d\//.test(u.pathname);
  },
  extract(doc, url) {
    const u = pathOf(url);
    const m = u?.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)/);
    if (!m) return null;
    const el = firstMatch(doc, GOOGLE_TITLE);
    const title = el ? textOf(el) : stripSuffix(doc.title, GOOGLE_SUFFIX);
    if (!title) return null;
    return { key: m[2], title, description: title, matchPrefix: null, context: [], anchor: el };
  },
};

// ---------- Gmail ----------
const GMAIL_SUBJECT = ['h2.hP', 'h2[data-thread-perm-id]', 'h2[data-legacy-thread-id]', '[role="main"] h2'];
const gmail = {
  id: 'gmail',
  label: 'Gmail',
  origins: ['https://mail.google.com/*'],
  placement: 'floating',
  matches: (url) => pathOf(url)?.hostname === 'mail.google.com',
  extract(doc, url) {
    const u = pathOf(url);
    if (!u) return null;
    // Thread view: #inbox/<threadId>, #label/Foo/<threadId>, #search/query/<threadId>
    const seg = decodeURIComponent(u.hash.replace(/^#/, '').split('?')[0]).split('/').filter(Boolean);
    const id = seg.length >= 2 ? seg[seg.length - 1] : null;
    if (!id || !/^[A-Za-z0-9]{12,}$/.test(id)) return null;
    const el = firstMatch(doc, GMAIL_SUBJECT);
    const title = el ? textOf(el) : stripSuffix(doc.title, [/\s+-\s+\S+@\S+\s+-\s+.*$/i, /\s+-\s+Gmail\s*$/i]);
    if (!title) return null;
    return { key: id, title, description: title, matchPrefix: null, context: [], anchor: el };
  },
};

// ---------- GitHub ----------
const GITHUB_TITLE = ['bdi.js-issue-title', '.gh-header-title .js-issue-title', 'h1.gh-header-title bdi', '[data-testid="issue-title"]', 'h1 bdi'];
const github = {
  id: 'github',
  label: 'GitHub issues and pull requests',
  origins: ['https://github.com/*'],
  placement: 'after',
  matches: (url) => pathOf(url)?.hostname === 'github.com',
  extract(doc, url) {
    const u = pathOf(url);
    const m = u?.pathname.match(/^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/);
    if (!m) return null;
    const [, owner, repo, , num] = m;
    const el = firstMatch(doc, GITHUB_TITLE);
    const title = el ? textOf(el) : stripSuffix(doc.title, [/\s*[·|]\s*(Issue|Pull Request)\s*#\d+.*$/i]);
    if (!title) return null;
    const ref = `${owner}/${repo}#${num}`;
    return {
      key: ref, title, description: `[${ref}] ${title}`, matchPrefix: `[${ref}]`,
      context: [repo, owner], anchor: el,
    };
  },
};

// ---------- Declarative integrations ----------
// spec.parse(URL) -> { key, ref?, context? } | null decides whether the page is an item view (and its stable key);
// spec.selectors are tried for the title element, then spec.fromTitle(cleanedDocumentTitle, parsed) is the fallback.
function make(spec) {
  return {
    id: spec.id, label: spec.label, origins: spec.origins, placement: spec.placement || 'floating',
    matches: (url) => { const u = pathOf(url); return !!u && spec.host(u.hostname); },
    extract(doc, url) {
      const u = pathOf(url);
      const p = u && spec.parse(u);
      if (!p) return null;
      const el = spec.selectors ? firstMatch(doc, spec.selectors) : null;
      let title = el ? textOf(el) : (spec.fromTitle ? clean(spec.fromTitle(clean(doc.title), p)) : '');
      if (!title && spec.defaultTitle) title = spec.defaultTitle(p);
      if (!title) return null;
      const ref = p.ref || null;
      return {
        key: p.key, title, description: ref ? `[${ref}] ${title}` : title,
        matchPrefix: ref ? `[${ref}]` : null, context: p.context || [], anchor: el,
      };
    },
  };
}
const endsWithHost = (...hosts) => (h) => hosts.some((x) => h === x || h.endsWith('.' + x));
const strip = (...res) => (t) => stripSuffix(t, res);

const gcal = make({
  id: 'gcal', label: 'Google Calendar (event title)', origins: ['https://calendar.google.com/*'],
  host: (h) => h === 'calendar.google.com',
  parse: (u) => {
    const id = u.searchParams.get('eid') || (u.pathname.match(/\/eventedit\/([^/]+)/) || [])[1];
    return id ? { key: id } : { key: 'open-event' };
  },
  // Only when an event dialog or editor is open; the page title alone is just the date range.
  selectors: ['input[aria-label="Title"]', '[role="dialog"] [data-eventid] [role="heading"]', '[role="dialog"] #rAECCd', '[role="dialog"] [role="heading"]'],
});

const outlook = make({
  id: 'outlook', label: 'Outlook on the web (subject)',
  origins: ['https://outlook.office.com/*', 'https://outlook.office365.com/*', 'https://outlook.live.com/*'],
  host: endsWithHost('outlook.office.com', 'outlook.office365.com', 'outlook.live.com'),
  parse: (u) => {
    const id = (u.pathname.match(/\/(?:id|item)\/([^/?]+)/) || [])[1] || u.searchParams.get('ItemID');
    return id ? { key: decodeURIComponent(id) } : null;
  },
  selectors: ['[data-app-section="ConversationContainer"] [role="heading"]', '[aria-label="Message subject"]', 'div[role="heading"][aria-level="2"]', '[id^="ConversationReadingPaneContainer"] [role="heading"]'],
});

const gitlab = make({
  id: 'gitlab', label: 'GitLab issues and merge requests', origins: ['https://gitlab.com/*'],
  host: (h) => h === 'gitlab.com', placement: 'after',
  parse: (u) => {
    const m = u.pathname.match(/^\/(.+?)\/-\/(issues|merge_requests)\/(\d+)/);
    if (!m) return null;
    const path = m[1];
    const ref = `${path}${m[2] === 'issues' ? '#' : '!'}${m[3]}`;
    const parts = path.split('/');
    return { key: ref, ref, context: [parts[parts.length - 1], parts[0]] };
  },
  selectors: ['[data-testid="issue-title"]', 'h1[data-testid="title-content"]', 'h1.title', 'h1.gl-heading-1'],
  fromTitle: strip(/\s*\(([#!])\d+\).*$/, /\s+[·|-]\s+(Issues|Merge requests).*$/i),
});

const slack = make({
  id: 'slack', label: 'Slack on the web (channel or thread)', origins: ['https://app.slack.com/*'],
  host: (h) => h === 'app.slack.com',
  parse: (u) => {
    const m = u.pathname.match(/^\/client\/([^/]+)\/([^/]+)(?:\/thread\/([^/]+))?/);
    if (!m) return null;
    return { key: m[3] ? `${m[2]}/${m[3]}` : m[2], context: [], thread: !!m[3] };
  },
  selectors: ['[data-qa="channel_name"]', '.p-view_header__channel_title', '[data-qa="inline_channel_entity__name"]'],
  // Title looks like "general (Channel) - Workspace - Slack" or "Alice (DM) - Workspace - Slack".
  fromTitle: (t) => t.replace(/^\*?\s*/, '').replace(/\s*\((Channel|Direct Message|DM|Private channel)\)\s*-.*$/i, '').replace(/\s+-\s+.*Slack\s*$/i, ''),
});

const figma = make({
  id: 'figma', label: 'Figma (file name)', origins: ['https://www.figma.com/*', 'https://figma.com/*'],
  host: endsWithHost('figma.com'),
  parse: (u) => {
    const m = u.pathname.match(/^\/(?:file|design|proto|board|slides|make)\/([A-Za-z0-9]+)(?:\/([^/?]+))?/);
    if (!m) return null;
    return { key: m[1], slug: m[2] ? decodeURIComponent(m[2]).replace(/-/g, ' ') : '' };
  },
  selectors: ['[data-testid="filename"]', '[data-testid="file-name-input"]'],
  fromTitle: (t, p) => strip(/\s*[–|-]\s*Figma\s*$/i)(t) || p.slug,
});

const airtable = make({
  id: 'airtable', label: 'Airtable (base or record)', origins: ['https://airtable.com/*'],
  host: (h) => h === 'airtable.com',
  parse: (u) => {
    const m = u.pathname.match(/^\/(app[A-Za-z0-9]+)(?:\/(tbl[A-Za-z0-9]+))?(?:\/(viw[A-Za-z0-9]+))?(?:\/(rec[A-Za-z0-9]+))?/);
    if (!m) return null;
    return { key: m[4] || m[1] };
  },
  selectors: ['[data-testid="expanded-record-title"]', '[data-testid="expandedRecord"] h1', '.expandedRecord h1'],
  // Page title is "Base name: Table - Airtable".
  fromTitle: (t) => t.replace(/\s*[-–]\s*Airtable\s*$/i, '').replace(/:.*$/, ''),
});

const pipedrive = make({
  id: 'pipedrive', label: 'Pipedrive (deal, person, organization)', origins: ['https://*.pipedrive.com/*'],
  host: endsWithHost('pipedrive.com'),
  parse: (u) => {
    const m = u.pathname.match(/^\/(deal|person|organization|lead)\/([A-Za-z0-9-]+)/);
    if (!m) return null;
    const kind = m[1][0].toUpperCase() + m[1].slice(1);
    return { key: `${m[1]}/${m[2]}`, ref: `${kind} ${m[2]}` };
  },
  selectors: ['[data-test="deal-title"]', '[data-test="detail-view-title"]', '[data-test="person-name"]', 'h1'],
  fromTitle: (t) => t.replace(/\s*[-–|]\s*(Deals|Contacts|People|Organizations|Leads)?\s*[-–|]?\s*Pipedrive\s*$/i, ''),
});

const linear = make({
  id: 'linear', label: 'Linear issues', origins: ['https://linear.app/*'],
  host: (h) => h === 'linear.app', placement: 'floating',
  parse: (u) => {
    const m = u.pathname.match(/^\/([^/]+)\/issue\/([A-Za-z0-9]+-\d+)/);
    if (!m) return null;
    const team = m[2].split('-')[0];
    return { key: m[2], ref: m[2], context: [team, m[1]] };
  },
  selectors: ['[data-testid="issue-title"]', 'h1[contenteditable]'],
  // Title looks like "ENG-12 Fix login - Linear" or "Fix login - ENG-12".
  fromTitle: (t, p) => t.replace(/\s*[–-]\s*Linear\s*$/i, '').replace(new RegExp(`^\\[?${p.ref}\\]?\\s*[:-]?\\s*`, 'i'), '').replace(new RegExp(`\\s*[-\\u2013]\\s*${p.ref}\\s*$`, 'i'), ''),
});

const jira = make({
  id: 'jira', label: 'Jira issues', origins: ['https://*.atlassian.net/*'],
  host: endsWithHost('atlassian.net'), placement: 'after',
  parse: (u) => {
    const key = (u.pathname.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/) || [])[1] || (u.searchParams.get('selectedIssue') || '').match(/^[A-Z][A-Z0-9_]+-\d+$/)?.[0];
    return key ? { key, ref: key, context: [key.split('-')[0]], browse: /\/browse\//.test(u.pathname) } : null;
  },
  selectors: ['[data-testid="issue.views.issue-base.foundation.summary.heading"]', 'h1[data-testid*="summary"]', '#summary-val', 'h1'],
  // Title looks like "[KEY-1] Summary - Jira".
  fromTitle: (t, p) => (p.browse ? t.replace(/\s+[-–]\s+(?:[^-–]+\s+[-–]\s+)?Jira\s*$/i, '').replace(new RegExp(`^\\[?${p.ref}\\]?\\s*`), '') : ''),
});

const asana = make({
  id: 'asana', label: 'Asana tasks', origins: ['https://app.asana.com/*'],
  host: (h) => h === 'app.asana.com',
  parse: (u) => {
    const seg = u.pathname.split('/').filter(Boolean).filter((x) => /^\d+$/.test(x));
    // /0/<project>/<task>, /1/<workspace>/project/<project>/task/<task>
    const m = u.pathname.match(/\/task\/(\d+)/) || u.pathname.match(/^\/0\/\d+\/(\d+)/);
    const id = m ? m[1] : (seg.length >= 3 ? seg[seg.length - 1] : null);
    return id && id !== '0' ? { key: id } : null;
  },
  selectors: ['textarea.TaskPaneTitle-textarea', '.TaskPaneTitle textarea', 'textarea[aria-label="Task Name"]', '[aria-label="Task Name"]'],
  // Page title is "Project: Task name - Asana" or "Task name - Asana".
  fromTitle: (t) => t.replace(/\s*[-–]\s*Asana\s*$/i, '').replace(/^[^:]*:\s+/, ''),
});

const trello = make({
  id: 'trello', label: 'Trello cards', origins: ['https://trello.com/*'],
  host: (h) => h === 'trello.com',
  parse: (u) => {
    const m = u.pathname.match(/^\/c\/([A-Za-z0-9]+)/);
    return m ? { key: m[1] } : null;
  },
  selectors: ['[data-testid="card-back-title-input"]', '.window-title h2', 'textarea.mod-card-back-title'],
  // Page title is "Card name on Board name | Trello".
  fromTitle: (t) => { const x = t.replace(/\s*\|\s*Trello\s*$/i, ''); const i = x.lastIndexOf(' on '); return i > 0 ? x.slice(0, i) : x; },
});

const todoist = make({
  id: 'todoist', label: 'Todoist tasks', origins: ['https://app.todoist.com/*', 'https://todoist.com/*'],
  host: endsWithHost('todoist.com'),
  parse: (u) => {
    const m = u.pathname.match(/\/task\/(?:[^/]*-)?([A-Za-z0-9]+)\/?$/);
    return m ? { key: m[1] } : null;
  },
  selectors: ['[data-testid="task-detail-content"]', '.task_content', '[aria-label="Task name"]', '.task-overview-content'],
});

const monday = make({
  id: 'monday', label: 'monday.com items', origins: ['https://*.monday.com/*'],
  host: endsWithHost('monday.com'),
  parse: (u) => {
    const m = u.pathname.match(/\/boards\/(\d+)\/pulses\/(\d+)/);
    return m ? { key: `${m[1]}/${m[2]}`, context: [] } : null;
  },
  selectors: ['[data-testid="pulse-page-name"]', '.pulse-page-name-wrapper', '.pulse-page-header-component .ds-text-component', '[data-testid="item-name"]'],
});

const HUBSPOT_TYPES = { '0-1': 'Contact', '0-2': 'Company', '0-3': 'Deal', '0-5': 'Ticket' };
const hubspot = make({
  id: 'hubspot', label: 'HubSpot records', origins: ['https://app.hubspot.com/*', 'https://app-eu1.hubspot.com/*'],
  host: (h) => /^app(-[a-z0-9]+)?\.hubspot\.com$/.test(h),
  parse: (u) => {
    const m = u.pathname.match(/\/(?:contacts|record)\/(\d+)\/(?:record\/)?(0-\d+)\/(\d+)/);
    if (!m) return null;
    return { key: `${m[2]}/${m[3]}`, ref: `HubSpot ${HUBSPOT_TYPES[m[2]] || m[2]} ${m[3]}` };
  },
  selectors: ['[data-selenium-test="highlightTitle"]', '[data-test-id="highlight-title"]', '[data-selenium-test="profile-header-title"]'],
  fromTitle: (t) => t.replace(/\s*[-–|]\s*(Contacts?|Companies|Deals?|Tickets?|HubSpot).*$/i, ''),
});

const zendesk = make({
  id: 'zendesk', label: 'Zendesk tickets', origins: ['https://*.zendesk.com/*'],
  host: endsWithHost('zendesk.com'), placement: 'floating',
  parse: (u) => {
    const m = u.pathname.match(/\/agent\/tickets\/(\d+)/);
    return m ? { key: m[1], ref: `Zendesk #${m[1]}` } : null;
  },
  selectors: ['[data-test-id="ticket-pane-subject"]', '[data-test-id="omni-header-subject"]', 'input[data-test-id="ticket-pane-subject"]'],
  // Title looks like "Subject - #123 - Zendesk" or "#123 Subject".
  fromTitle: (t, p) => t.replace(/\s*[-–]\s*[^-]*Zendesk[^-]*$/i, '').replace(/\s*[-–]\s*#\d+\s*$/, '').replace(/^#\d+\s*[-:]?\s*/, ''),
  defaultTitle: (p) => 'Support ticket',
});

const intercom = make({
  id: 'intercom', label: 'Intercom conversations', origins: ['https://app.intercom.com/*', 'https://app.eu.intercom.com/*'],
  host: endsWithHost('intercom.com'),
  parse: (u) => {
    const m = u.pathname.match(/\/conversation\/(?:conversation\/)?(\d+)/) || u.pathname.match(/\/conversations?\/(\d+)/);
    return m ? { key: m[1], ref: `Intercom #${m[1]}` } : null;
  },
  selectors: ['[data-testid="conversation-title"]', '[data-testid="conversation-subject"]', '.conversation__title'],
  defaultTitle: () => 'Conversation',
});

const miro = make({
  id: 'miro', label: 'Miro boards', origins: ['https://miro.com/*'],
  host: endsWithHost('miro.com'),
  parse: (u) => {
    const m = u.pathname.match(/^\/app\/board\/([^/]+)/);
    return m ? { key: decodeURIComponent(m[1]) } : null;
  },
  selectors: ['[data-testid="board-name"]', '[data-testid="board-info__board-name"]', 'input[aria-label="Board name"]'],
  fromTitle: (t) => t.replace(/\s*[|–-]\s*Miro\s*$/i, ''),
});

const canva = make({
  id: 'canva', label: 'Canva designs', origins: ['https://www.canva.com/*'],
  host: endsWithHost('canva.com'),
  parse: (u) => {
    const m = u.pathname.match(/^\/design\/([A-Za-z0-9_-]+)/);
    return m ? { key: m[1] } : null;
  },
  selectors: ['input[aria-label="Design title"]', '[data-testid="design-title"]', 'input[aria-label*="title" i]'],
  fromTitle: (t) => t.replace(/\s*[-–|]\s*Canva\s*$/i, '').replace(/\s*[-–]\s*(Presentation|Instagram Post|Poster|Video|Document|Logo)[^-]*$/i, ''),
});

const basecamp = make({
  id: 'basecamp', label: 'Basecamp to-dos', origins: ['https://3.basecamp.com/*'],
  host: (h) => h === '3.basecamp.com',
  parse: (u) => {
    const m = u.pathname.match(/^\/(\d+)\/buckets\/(\d+)\/todos\/(\d+)/);
    return m ? { key: `${m[2]}/${m[3]}` } : null;
  },
  selectors: ['[data-role="todo-title"]', '.todo__title', 'article.todo h1', 'h1.todo-title'],
  // Page title is "To-do title - Project name - Basecamp".
  fromTitle: (t) => t.replace(/\s*[-–]\s*Basecamp\s*$/i, '').split(/\s+[-–]\s+/)[0],
});

export const INTEGRATIONS = [
  clickup, notion, google, gcal, gmail, outlook, github, gitlab, slack, figma, airtable, pipedrive, linear, jira,
  asana, trello, todoist, monday, hubspot, zendesk, intercom, miro, canva, basecamp,
];
export const OPTIONAL_INTEGRATIONS = INTEGRATIONS.filter((i) => !i.defaultEnabled);

export function findIntegration(url) {
  return INTEGRATIONS.find((i) => i.matches(url)) || null;
}

export function defaultIntegrationSettings() {
  return Object.fromEntries(INTEGRATIONS.map((i) => [i.id, !!i.defaultEnabled]));
}

/** Does this running entry belong to the page's item? */
export function entryMatchesInfo(entry, info) {
  if (!entry || !info) return false;
  const d = String(entry.description || '');
  return info.matchPrefix ? d.startsWith(info.matchPrefix) : d === info.description;
}

/** Which optional integrations should have a registered content script, given settings and granted origins. */
export function integrationsToRegister(enabledMap, grantedOrigins) {
  const granted = new Set(grantedOrigins || []);
  return OPTIONAL_INTEGRATIONS
    .filter((i) => enabledMap?.[i.id] && i.origins.every((o) => granted.has(o)))
    .map((i) => i.id);
}
