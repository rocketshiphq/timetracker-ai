// CSV import: choose file -> dry run -> confirm -> import.
import { h, toast, toastError, icon, saveText } from '../ui.js';
import { state, loadMeta } from '../state.js';
import { api } from '../api.js';
import { todayKey } from '../fmt.js';
import { sectionHead, table, tableWrap, badge, tt, infoNote } from './common.js';
import { CSV_COLUMNS, csvTemplate, checkCsvHeader } from './logic.js';

export async function mount(el) {
  let text = '', fileName = '';
  const out = h('div', { 'aria-live': 'polite' });
  const input = h('input', { type: 'file', accept: '.csv,text/csv', class: 'sr-only', id: 'csv-file', onchange: (e) => pick(e.target.files[0]) });
  const drop = h('label.dropzone', { for: 'csv-file', tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } } },
    icon('plus', 20), h('strong', 'Choose a CSV file'), h('span.muted', 'or drag it here'));
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => pick(e.dataTransfer.files[0]));

  async function pick(file) {
    if (!file) return;
    out.replaceChildren();
    if (file.size > 10 * 1024 * 1024) { show(h('div.card.error-card', { role: 'alert' }, 'This file is larger than 10 MB. Split it into smaller files.')); return; }
    fileName = file.name;
    text = await file.text();
    const chk = checkCsvHeader(text);
    if (!chk.ok) { show(h('div.card.error-card', { role: 'alert' }, h('strong', 'This file cannot be imported'), h('ul', chk.problems.map((p) => h('li', p))))); return; }
    await dryRun(chk.rows);
  }
  const show = (...n) => out.replaceChildren(...n);

  async function run(dry) {
    return api('POST', `${tt()}/import/csv`, text, { headers: { 'Content-Type': 'text/csv' }, query: { dry_run: dry ? 'true' : 'false' } });
  }
  async function dryRun(rows) {
    show(h('div.loading', `Checking ${fileName}...`));
    try {
      const r = await run(true);
      const errs = r.errors || [];
      const go = h('button.btn.btn-primary', { type: 'button', disabled: r.imported === 0, onclick: () => doImport(go) }, icon('check', 14), `Import ${r.imported} entr${r.imported === 1 ? 'y' : 'ies'}`);
      show(h('div.card',
        h('h3', 'Preview (nothing has been imported yet)'),
        h('div.stat-grid', stat(r.imported, 'Would import', false), stat(errs.length, 'Rows with problems', errs.length > 0)),
        h('p', fileName, ' · ', `${rows} data row${rows === 1 ? '' : 's'}`),
        errs.length ? [h('p.hint', 'Rows with problems are skipped. Fix them in the file and re-upload, or import the valid rows now.'), errTable(errs)] : h('p', badge('No problems found', 'badge-ok')),
        h('p.hint', 'Unknown projects are created automatically when you import. People are matched by the Email column; only admins can import time for other people.'),
        h('div.row', go, h('button.btn.btn-ghost', { type: 'button', onclick: () => { text = ''; show(); input.value = ''; } }, 'Cancel'))));
    } catch (e) { show(h('div.card.error-card', { role: 'alert' }, e.message || String(e))); toastError(e); }
  }
  async function doImport(btn) {
    btn.disabled = true; btn.textContent = 'Importing...';
    try {
      const r = await run(false);
      try { await loadMeta(); } catch { /* non fatal */ }
      const errs = r.errors || [];
      toast(`Imported ${r.imported} entries`);
      show(h('div.card', h('h3', 'Import finished'),
        h('div.stat-grid', stat(r.imported, 'Entries imported'), stat(errs.length, 'Rows skipped', errs.length > 0)),
        errs.length ? errTable(errs) : h('p', badge('Every row was imported', 'badge-ok')),
        h('p.hint', 'Projects, clients and tags were refreshed. Find the entries in your list view or reports.'),
        h('div.row', h('a.btn', { href: '/app/track' }, 'Open the timer'), h('a.btn', { href: '/app/reports' }, 'Open reports'),
          h('button.btn.btn-ghost', { type: 'button', onclick: () => { text = ''; show(); input.value = ''; } }, 'Import another file'))));
      text = '';
    } catch (e) { btn.disabled = false; btn.textContent = 'Import'; toastError(e); }
  }

  el.append(sectionHead('CSV import', 'Bring in time entries from a spreadsheet or another time tracker\'s detailed CSV export.'),
    h('div.card', h('h3', 'Expected columns'),
      h('p.chips', CSV_COLUMNS.map((c) => h('span.chip', c))),
      h('ul.plain-list',
        h('li', h('strong', 'Required: '), 'Start date (YYYY-MM-DD), Start time (HH:MM:SS), and either End date + End time or Duration (HH:MM:SS).'),
        h('li', 'Email decides whose time it is. Empty means you. Admins can import for other members.'),
        h('li', 'Billable is Yes/No. Tags are comma separated. Missing projects are created. Times use the person\'s own time zone.')),
      h('div.row', h('button.btn', { type: 'button', onclick: () => saveText('time-tracker-import-template.csv', csvTemplate(todayKey(), state.user.email, state.user.fullname || 'Your name'), 'text/csv') }, icon('copy', 14), 'Download template'))),
    h('div.card', h('h3', 'Upload'), input, drop, out));
}
function stat(v, l, bad) { return h('div.stat', h('div.v', { class: bad ? 'neg' : '' }, String(v)), h('div.l', l)); }
function errTable(errs) {
  return tableWrap(table(['Line', 'Problem'], errs.slice(0, 200).map((e) => h('tr', h('td.num.mono', String(e.line)), h('td', e.error))), { caption: 'Rows with problems' }));
}
