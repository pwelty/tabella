// SPDX-License-Identifier: AGPL-3.0-or-later
// The smaller touches on the disposable tabella_test database: a description on a field, keeping the first fields in
// place, a view's own row height, finding duplicates, and a CSV file imported into a table that already exists with
// its columns matched to fields (adding rows, and updating the ones that match).
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 29, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-touches-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const one = async (sql, a) => (await db.query(sql, a)).rows[0];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(olive.email); await p.locator('[name=password]').fill(olive.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  const api = async (method, u, data) => { const r = await p.request[method](url + u, { headers: { Origin: url }, data }); if (r.status() >= 400) throw new Error(`${method} ${u} ${r.status()} ${await r.text()}`); return r.json(); };
  const ws = await api('post', '/api/workspaces', { label: 'Leads' }), s = ws.schema;
  const t = (await api('post', `/api/workspaces/${s}/tables`, { label: 'People' })).table;
  for (const f of [{ label: 'Email', type: 'email' }, { label: 'Stage', type: 'single_select', options: ['New', 'Won'] }, { label: 'Amount', type: 'currency' }, { label: 'Joined', type: 'date' }, { label: 'Active', type: 'checkbox' }, { label: 'Bio', type: 'long_text' }])
    await api('post', `/api/tables/${s}/${t}/fields`, f);
  const add = values => api('post', `/api/rows/${s}/${t}`, { values });
  await add({ name: 'Ada', email: 'ada@example.test', stage: 'New', amount: '100', bio: 'A long note about Ada that goes on for a while so that a taller row has something to show on its second and third lines.' });
  await add({ name: 'Ben', email: 'ben@example.test', stage: 'Won', amount: '250' });
  await add({ name: 'Ada again', email: ' ADA@example.test ' .trim().toUpperCase().replace('EXAMPLE.TEST', 'example.test'), stage: 'New' });
  await add({ name: 'Cy', email: 'cy@example.test' });

  // ---- a description on a field ----
  await p.goto(url + `/#/${s}/${t}`); await p.reload(); await expect(p.locator('#record-count')).toHaveText('4 records');
  p.once('dialog', d => d.accept('Where we send invoices. One per person.'));
  await p.locator('.tabulator-col[tabulator-field=email] .tabulator-header-popup-button').click();
  await p.locator('.tabulator-menu-item', { hasText: 'Describe' }).click();
  await expect(p.locator('.tabulator-col[tabulator-field=email] .field-info')).toHaveAttribute('title', 'Where we send invoices. One per person.');
  expect((await one(`SELECT description FROM tabella.column_meta WHERE schema_name = $1 AND table_name = $2 AND column_name = 'email'`, [s, t])).description).toBe('Where we send invoices. One per person.');
  await p.locator('#grid .tabulator-table .tabulator-row').first().locator('.tabulator-cell').first().click();
  await expect(p.locator('#record-form .field-help')).toHaveText('Where we send invoices. One per person.'); await p.keyboard.press('Escape');
  check('A field can carry a description, shown beside its name in the grid and in the record panel');

  // ---- hide a field from its header; right-click opens the same menu; "New view" picks the kind ----
  await p.locator('.tabulator-col[tabulator-field=bio]').click({ button: 'right' });
  await expect(p.locator('.tabulator-menu-item', { hasText: 'Rename field' })).toBeVisible();
  await p.locator('.tabulator-menu-item', { hasText: 'Hide field' }).click();
  await expect(p.locator('.tabulator-col[tabulator-field=bio]')).toHaveCount(0); await expect(p.locator('#hidden-count')).toHaveText('1');
  await expect.poll(async () => (await one(`SELECT config FROM tabella.views WHERE table_name = $1`, [t]))?.config?.hidden).toEqual(['bio']);
  await p.locator('.tabulator-col[tabulator-field=name] .tabulator-header-popup-button').click();
  await expect(p.locator('.tabulator-menu-item', { hasText: 'Hide field' })).toHaveCount(0); // the record's name stays
  await p.keyboard.press('Escape'); await p.locator('#page-title').click();
  await p.locator('#fields-toggle').click(); await p.locator('#fields-panel [data-field=bio]').check(); await p.locator('#page-title').click();
  await expect(p.locator('.tabulator-col[tabulator-field=bio]')).toHaveCount(1);
  await p.locator('#view-new').click();
  expect(await p.locator('#view-menu-panel button').allTextContents()).toEqual(['▦ Grid', '▥ Kanban board', '▤ Calendar', '▭ Timeline', '☰ Gantt', '✎ Form']);
  await p.locator('#view-menu').click(); await expect(p.locator('#view-menu-panel [data-action=new-grid]')).toHaveCount(0); await expect(p.locator('#view-menu-panel [data-action=rename]')).toHaveCount(1);
  await p.locator('#view-menu').click(); await expect(p.locator('#view-menu-panel')).toBeHidden();
  check('A field hides from its header menu, opened by its ▾ or a right-click; “＋ New view” lists the kinds of view the table can have');

  // ---- keep the first fields in place; a view's own row height ----
  await p.locator('#fields-toggle').click();
  await p.locator('[data-layout=frozen]').selectOption('2');
  await expect(p.locator('.tabulator-col.tabulator-frozen[tabulator-field=email]')).toHaveCount(1); await expect(p.locator('.tabulator-col.tabulator-frozen[tabulator-field=stage]')).toHaveCount(0);
  const height = async () => Math.round((await p.locator('#grid .tabulator-table .tabulator-row').first().boundingBox()).height);
  const usual = await height();
  await p.locator('[data-layout=rowHeight]').selectOption('tall');
  await expect.poll(height).toBeGreaterThan(usual + 20); const tall = await height(); expect(Math.abs(tall - 78)).toBeLessThanOrEqual(2);
  await expect(p.locator('#grid')).toHaveClass(/rows-wrap/);
  await expect.poll(async () => (await one(`SELECT config FROM tabella.views WHERE table_name = $1`, [t]))?.config).toMatchObject({ frozen: 2, rowHeight: 'tall' });
  await p.reload(); await expect(p.locator('#record-count')).toHaveText('4 records');
  await expect(p.locator('.tabulator-col.tabulator-frozen[tabulator-field=email]')).toHaveCount(1); await expect.poll(height).toBe(tall);
  await p.locator('#fields-toggle').click(); await p.locator('[data-layout=frozen]').selectOption('0'); await p.locator('[data-layout=rowHeight]').selectOption('');
  await expect(p.locator('.tabulator-col.tabulator-frozen[tabulator-field=name]')).toHaveCount(0); await expect.poll(height).toBe(usual);
  await p.locator('#page-title').click();
  check('A view can keep its first fields in place while the rest scroll, and have its own row height, both saved with the view');

  // ---- find duplicates ----
  await p.locator('#filter-toggle').click(); await p.locator('#add-filter').click();
  await p.locator('#filter-panel [data-f=column]').selectOption('email'); await p.locator('#filter-panel [data-f=op]').selectOption('duplicate');
  await expect(p.locator('#filter-panel [data-f=value]')).toHaveCount(0); // nothing to type
  await expect(p.locator('#record-count')).toHaveText(/^2 records of 4/);
  expect((await p.locator('#grid .tabulator-table .tabulator-cell[tabulator-field=name]').allTextContents()).sort()).toEqual(['Ada', 'Ada again']); // same address, different capitals
  await p.locator('#filter-panel .filter-remove').click(); await p.locator('#page-title').click();
  const dup = await api('get', `/api/rows/${s}/${t}?filters=${encodeURIComponent(JSON.stringify([{ column: 'amount', op: 'duplicate' }]))}`);
  expect(dup.rows).toEqual([]); // 100 and 250: no amount twice; empty ones don't count as duplicates of each other
  check('“Has duplicates” is a filter: records whose value in a field appears in another record, ignoring capitals and outer spaces');

  // ---- a CSV file into the table that exists ----
  const csv = path.join(filesDir, 'people.csv');
  fs.writeFileSync(csv, 'Name,E-mail,Stage,Amount,Joined,Active,Junk\nBen,BEN@example.test,Won,"$1,300.00",11/21/2026,yes,x\nDee,dee@example.test,New,40,2026-12-01,no,y\nEve,eve@example.test,,,,,z\n');
  await p.goto(url + '/import');
  await p.locator('input[type=file][name=file]').setInputFiles(csv); await p.locator('[data-action=import-upload] button').click();
  await expect(p.locator('#import-step2')).toBeVisible();
  await p.locator('#import-mode').selectOption('into'); await p.locator('#import-into').selectOption(`${s}.${t}`);
  const mapped = async () => Object.fromEntries(await p.locator('#import-table tbody tr').evaluateAll(trs => trs.map(tr => [tr.querySelector('b').textContent, tr.querySelector('[data-field]').value])));
  expect(await mapped()).toEqual({ Name: 'name', 'E-mail': '', Stage: 'stage', Amount: 'amount', Joined: 'joined', Active: 'active', Junk: '' }); // matched by name where it can
  await p.locator('#import-table tr', { hasText: 'E-mail' }).locator('[data-field]').selectOption('email');
  await p.locator('#import-match').selectOption('email');
  await p.locator('#import-go').click();
  await expect(p.locator('#toast')).toContainText('Added 2 and updated 1 records');
  const people = (await db.query(`SELECT name, email, stage, amount::text, joined::text, active FROM ${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)} ORDER BY id`)).rows;
  expect(people.find(r => r.email === 'ben@example.test')).toEqual({ name: 'Ben', email: 'ben@example.test', stage: 'Won', amount: '1300.00', joined: '2026-11-21', active: true }); // updated in place, its address untouched
  expect(people.filter(r => ['Dee', 'Eve'].includes(r.name)).map(r => [r.name, r.amount, r.joined, r.active])).toEqual([['Dee', '40.00', '2026-12-01', false], ['Eve', null, null, null]]);
  expect(people.length).toBe(6);
  expect((await one(`SELECT count(*)::int n FROM tabella.changes WHERE table_name = $1 AND source = 'import'`, [t])).n).toBe(3);
  check('A CSV file goes into an existing table with its columns matched to fields: matching rows update, the rest are added, as ordinary changes marked “import”');

  // One bad value, or a value that can't be matched to one record, stops all of it.
  const upload = async text => { const f = path.join(filesDir, 'x.csv'); fs.writeFileSync(f, text); await p.goto(url + '/import'); await p.locator('input[type=file][name=file]').setInputFiles(f); await p.locator('[data-action=import-upload] button').click(); await expect(p.locator('#import-step2')).toBeVisible(); await p.locator('#import-mode').selectOption('into'); await p.locator('#import-into').selectOption(`${s}.${t}`); };
  await upload('Name,Amount\nFay,12\nGus,lots\n');
  await p.locator('#import-go').click();
  await expect(p.locator('#import-error')).toContainText('Row 3, “Amount”'); await expect(p.locator('#import-error')).toContainText('Nothing was imported');
  await upload('Name,Email\nSomeone,ada@example.test\n');
  await p.locator('#import-match').selectOption('email'); // the Email column matched itself by name
  await p.locator('#import-go').click();
  await expect(p.locator('#import-error')).toContainText('More than one record already has Email'); // Ada and Ada again
  expect((await one(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)}`)).n).toBe(6);
  expect(errors).toEqual([]);
  check('A value that doesn’t fit is named by its row, and an address two records share can’t be matched: in both cases nothing is imported');
} catch (e) { failure = e; console.error(e); console.error('ERRS', JSON.stringify(errors)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
