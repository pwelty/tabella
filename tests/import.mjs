// SPDX-License-Identifier: AGPL-3.0-or-later
// CSV import from the web page on tabella_test: upload, suggested types, change a type, import into a workspace as an
// ordinary table with typed columns, history marked "import", and a bad value stopping the import with its row and
// leaving no half-made table. Live database unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'import-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 5, url = `http://127.0.0.1:${port}`;
const checks = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };
async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try { return JSON.stringify((await c.query(`SELECT (SELECT string_agg(nspname || '.' || relname, ',' ORDER BY 1) FROM pg_class JOIN pg_namespace n ON n.oid = relnamespace WHERE relkind = 'r' AND nspname NOT IN ('pg_catalog','information_schema')) t`)).rows); }
  finally { await c.end(); }
}
const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
let failure;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 } }); const p = await ctx.newPage();
  const errors = []; p.on('pageerror', e => errors.push(e.message));
  const o = urls.accounts.olive;
  await p.goto(url + '/login'); await p.fill('[name=email]', o.email); await p.fill('[name=password]', o.password);
  await Promise.all([p.waitForURL(url + '/'), p.click('#login-form button')]);
  const ws = await (await p.request.post(url + '/api/workspaces', { headers: { Origin: url }, data: { label: 'Sales' } })).json();
  await p.goto(url + '/'); await p.reload();
  await p.locator('#workspace-select').selectOption({ label: '⇪ Import a CSV into “Sales”…' });
  await p.waitForURL(url + '/import?workspace=sales');
  await p.locator('input[type=file][name=file]').setInputFiles(path.join(root, 'tests/fixtures/orders.csv'));
  await p.locator('form[data-action="import-upload"] button').click();
  await expect(p.locator('#import-step2')).toBeVisible();
  const types = await p.locator('#import-table [data-type]').evaluateAll(s => s.map(x => x.value));
  expect(types).toEqual(['text', 'currency', 'number', 'checkbox', 'date', 'email', 'url', 'single_select', 'long_text']);
  await expect(p.locator('#import-summary')).toContainText('5 rows, 9 columns');
  await expect(p.locator('#import-label')).toHaveValue('orders');
  check('Upload reads the CSV and suggests a type for every column (text, currency, number, yes/no, date, email, URL, single select, long text)', types);

  await p.locator('#import-label').fill('Orders 2026');
  await p.locator('#import-table tr[data-index="6"] [data-include]').uncheck(); // skip Website
  await p.locator('#import-table tr[data-index="2"] [data-label]').fill('Item count');
  await p.screenshot({ path: path.join(out, '01-import-preview.png'), fullPage: true });
  await p.locator('#import-go').click();
  await p.waitForURL(/#\/sales\/orders_2026/);
  await expect(p.locator('#record-count')).toHaveText('5 records');
  const cols = Object.fromEntries((await db.query(`SELECT column_name, format_type(atttypid, atttypmod) t FROM information_schema.columns c JOIN pg_attribute a ON a.attrelid='sales.orders_2026'::regclass AND a.attname=c.column_name WHERE table_schema='sales' AND table_name='orders_2026'`)).rows.map(r => [r.column_name, r.t]));
  expect(cols).toEqual({ id: 'bigint', name: 'text', total: 'numeric(14,2)', item_count: 'numeric', paid: 'boolean', ordered_on: 'date', contact: 'text', stage: 'text', notes: 'text' });
  const rows = (await db.query(`SELECT name, total::text, item_count::text, paid, ordered_on::text, contact, stage, notes FROM sales.orders_2026 ORDER BY id`)).rows;
  expect(rows[0]).toEqual({ name: 'Acme Bakery', total: '1200.50', item_count: '3', paid: true, ordered_on: '2026-11-21', contact: 'orders@acme.test', stage: 'Open', notes: 'First order, deliver to back door' });
  expect(rows[2]).toMatchObject({ total: '0.99', paid: true, ordered_on: '2027-01-05', notes: 'Line one\nline two' });
  expect(rows[3]).toMatchObject({ paid: false, ordered_on: '2026-12-01', contact: null });
  const opts = (await one(`SELECT options FROM tabella.column_meta WHERE schema_name='sales' AND table_name='orders_2026' AND column_name='stage'`)).options.map(o => o.value);
  expect(opts).toEqual(['Open', 'Paid', 'Shipped']);
  expect((await one(`SELECT count(*)::int n, min(source) s FROM tabella.changes WHERE table_name='orders_2026'`))).toEqual({ n: 5, s: 'import' });
  await expect(p.locator('#grid .tabulator-table .tabulator-row').first()).toContainText('$1,200.50');
  await p.screenshot({ path: path.join(out, '02-imported-table.png') });
  check('Import creates an ordinary table with typed columns, converts every value (amounts, US and ISO dates, yes/no, multi-line text), skips unticked columns, sets select options, and logs the rows as “import”', rows[0]);

  await p.goto(url + '/import?workspace=sales');
  await p.locator('input[type=file][name=file]').setInputFiles(path.join(root, 'tests/fixtures/bad.csv'));
  await p.locator('form[data-action="import-upload"] button').click();
  await expect(p.locator('#import-table tr[data-index="1"] [data-type]')).toHaveValue('text');
  await p.locator('#import-table tr[data-index="1"] [data-type]').selectOption('number');
  await p.locator('#import-go').click();
  await expect(p.locator('#import-error')).toContainText('Row 3, “Qty”: “two” isn’t a number');
  expect((await one(`SELECT count(*)::int n FROM pg_tables WHERE schemaname='sales'`)).n).toBe(1);
  expect(errors).toEqual([]);
  check('A value that doesn’t fit the chosen type stops the import with its row number, and no table is created');
} catch (e) { failure = e; console.error(e); console.error(log.split('\n').slice(-15).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); await db.end();
  if (liveBefore === await liveFingerprint()) check('Live database tables unchanged'); else failure ||= new Error('Live database changed');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
