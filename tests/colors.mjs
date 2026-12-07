// SPDX-License-Identifier: AGPL-3.0-or-later
// Colour rules and the summary bar on the disposable tabella_test database: whole records and single cells coloured
// by rule, following edits, saved with the view and shown in other views; summaries worked out by PostgreSQL over
// every record the view's filters let through.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 27, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-colors-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const shots = process.env.SHOTS_DIR;

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(alice.email); await p.locator('[name=password]').fill(alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/#/public/artworks'); await expect(p.locator('#record-count')).toHaveText('3 records');
  const row = title => p.locator('#grid .tabulator-table .tabulator-row', { hasText: title });
  const tint = async loc => loc.evaluate(el => el.style.getPropertyValue('--tint'));

  // ---- whole records ----
  await p.locator('#color-toggle').click(); await p.locator('[data-c-add=rowColors]').click();
  const rule = p.locator('.color-rule').first();
  await rule.locator('[data-c=column]').selectOption('year'); await rule.locator('[data-c=op]').selectOption('gt'); await rule.locator('input[data-c=value]').fill('2023');
  await expect(row('A quieter horizon')).toHaveClass(/has-tint/); await expect(row('Botanical interval')).toHaveClass(/has-tint/); await expect(row('Window, late afternoon')).not.toHaveClass(/has-tint/);
  await rule.locator('[data-c=color]').selectOption('red');
  await expect.poll(() => tint(row('A quieter horizon'))).toBe('#c4504a');
  await expect(p.locator('#color-count')).toHaveText('1');
  // A second rule lower down never overrides the first.
  await p.locator('[data-c-add=rowColors]').click();
  const second = p.locator('.color-rule').nth(1);
  await second.locator('[data-c=column]').selectOption('notes'); await second.locator('[data-c=op]').selectOption('not_empty'); await second.locator('[data-c=color]').selectOption('blue');
  await expect.poll(() => tint(row('Botanical interval'))).toBe('#c4504a'); // 2025: the first rule
  await expect.poll(() => tint(row('Window, late afternoon'))).toBe('#4a7fbf'); // 2023 with notes: the second
  check('Rows are coloured by rule as it is typed; the first rule that holds wins');

  // ---- single cells ----
  await p.locator('[data-c-add=cellColors]').click();
  const cell = p.locator('.color-rule.is-cell').first();
  await cell.locator('[data-c=field]').selectOption('price'); await cell.locator('[data-c=column]').selectOption('price'); await cell.locator('[data-c=op]').selectOption('gt'); await cell.locator('input[data-c=value]').fill('2000'); await cell.locator('[data-c=color]').selectOption('orange');
  const price = title => row(title).locator('.tabulator-cell[tabulator-field=price]');
  await expect(price('A quieter horizon')).toHaveClass(/has-cell-tint/); await expect(price('Botanical interval')).not.toHaveClass(/has-cell-tint/);
  expect(await price('A quieter horizon').evaluate(el => el.style.getPropertyValue('--cell-tint'))).toBe('#d07a32');
  // A rule on one field can colour another field's cells: the title of anything on loan.
  await p.locator('[data-c-add=cellColors]').click();
  const loan = p.locator('.color-rule.is-cell').nth(1);
  await loan.locator('[data-c=field]').selectOption('title'); await loan.locator('[data-c=column]').selectOption('notes'); await loan.locator('[data-c=op]').selectOption('contains'); await loan.locator('input[data-c=value]').fill('loan');
  await expect(row('Window, late afternoon').locator('.tabulator-cell[tabulator-field=title]')).toHaveClass(/has-cell-tint/);
  await expect(row('Botanical interval').locator('.tabulator-cell[tabulator-field=title]')).not.toHaveClass(/has-cell-tint/);
  if (shots) await p.screenshot({ path: path.join(shots, 'colours.png') });
  await p.keyboard.press('Escape'); await p.locator('#page-title').click();
  check('Single cells are coloured by a rule on their own field or on another one');

  // An edit moves a record in and out of a rule at once; the rules are saved with the view and survive a reload.
  await price('Botanical interval').dblclick(); await p.keyboard.press('ControlOrMeta+a'); await p.keyboard.type('2600');
  await Promise.all([p.waitForResponse(r => r.url().includes('/api/rows/public/artworks/2') && r.request().method() === 'PATCH'), p.keyboard.press('Enter')]);
  await expect(price('Botanical interval')).toHaveClass(/has-cell-tint/);
  await expect.poll(async () => (await db.query(`SELECT config FROM tabella.views WHERE table_name = 'artworks'`)).rows[0]?.config?.cellColors?.length).toBe(2);
  const saved = (await db.query(`SELECT config FROM tabella.views WHERE table_name = 'artworks'`)).rows[0].config;
  expect(saved.rowColors).toEqual([{ column: 'year', op: 'gt', value: '2023', color: 'red' }, { column: 'notes', op: 'not_empty', value: '', color: 'blue' }]);
  expect(saved.cellColors[0]).toEqual({ field: 'price', column: 'price', op: 'gt', value: '2000', color: 'orange' });
  await p.reload(); await expect(p.locator('#record-count')).toHaveText('3 records');
  await expect(row('A quieter horizon')).toHaveClass(/has-tint/); await expect(price('Botanical interval')).toHaveClass(/has-cell-tint/); await expect(p.locator('#color-count')).toHaveText('4');
  check('Colours follow an edit at once, are saved with the view and come back after a reload');

  // ---- the summary bar ----
  const foot = field => p.locator(`.tabulator-calcs-holder .tabulator-cell[tabulator-field=${field}] [data-sum]`);
  await foot('price').click({ force: true }); await p.locator('#sum-menu [data-sum-fn=sum]').click();
  await expect(foot('price')).toHaveText(/Sum\s*5,000/); // 2400 + 2600, the third has no price
  await foot('year').click({ force: true }); await p.locator('#sum-menu [data-sum-fn=max]').click();
  await expect(foot('year')).toHaveText(/Largest\s*2,025/);
  await foot('notes').click({ force: true }); await p.locator('#sum-menu [data-sum-fn=empty]').click();
  await expect(foot('notes')).toHaveText(/Empty\s*1/);
  // It follows the view's filters, over every matching record.
  await p.locator('#filter-toggle').click(); await p.locator('#add-filter').click();
  await p.locator('#filter-panel [data-f=column]').selectOption('year'); await p.locator('#filter-panel [data-f=op]').selectOption('is'); await p.locator('#filter-panel input[data-f=value]').fill('2024');
  await expect(foot('price')).toHaveText(/Sum\s*2,400/);
  await p.locator('#filter-panel .filter-remove').click(); await expect(foot('price')).toHaveText(/Sum\s*5,000/);
  const direct = await p.evaluate(async () => (await fetch(`/api/summary/public/artworks?calcs=${encodeURIComponent(JSON.stringify({ price: 'avg', title: 'unique', notes: 'count', year: 'min', nope: 'sum', title2: 'sum' }))}`)).json());
  expect([Number(direct.price), direct.title, direct.notes, Number(direct.year)]).toEqual([2500, 3, 2, 2023]); expect('nope' in direct).toBe(false);
  await expect.poll(async () => (await db.query(`SELECT config->'summary' AS s FROM tabella.views WHERE table_name = 'artworks'`)).rows[0].s).toEqual({ price: 'sum', year: 'max', notes: 'empty' });
  await foot('year').click({ force: true }); await p.locator('#sum-menu [data-sum-fn=""]').click(); await expect(foot('year')).toHaveText('＋');
  if (shots) await p.screenshot({ path: path.join(shots, 'summary.png') });
  check('The summary bar: pick sum, average, largest, filled, empty or unique per field; PostgreSQL works it out over every record the filters let through');

  // ---- other views and "by its option's colour" ----
  await p.goto(url + '/#/gallery/paintings'); await expect(p.locator('#record-count')).toHaveText('3 records');
  await p.locator('#color-toggle').click(); await p.locator('[data-c-add=rowColors]').click();
  await p.locator('.color-rule [data-c=column]').selectOption('status'); await expect(p.locator('.color-rule [data-c=op]')).toHaveValue('option'); await expect(p.locator('.color-rule .tint-auto')).toHaveCount(1);
  const heron = row('Heron at dusk'), harbour = row('Harbour'), untitled = row('Untitled study');
  await expect(heron).toHaveClass(/has-tint/); await expect(harbour).toHaveClass(/has-tint/); await expect(untitled).not.toHaveClass(/has-tint/);
  expect(await tint(heron)).not.toBe(await tint(harbour)); // Available and Sold have different colours
  await p.locator('#page-title').click();
  await p.locator('#view-menu').click(); p.once('dialog', d => d.accept('Cards')); await p.locator('#view-menu-panel [data-action=duplicate]').click();
  await expect(p.locator('.view-tab.selected')).toContainText('Cards');
  await p.locator('#view-new').click(); p.once('dialog', d => d.accept('Board')); await p.locator('#view-menu-panel [data-action=new-kanban]').click();
  await expect(p.locator('.kcard')).toHaveCount(3); await expect(p.locator('.kcard[data-tint]')).toHaveCount(0); // a new view starts plain: colours belong to a view
  await p.locator('#color-toggle').click(); await p.locator('[data-c-add=rowColors]').click();
  await p.locator('.color-rule [data-c=column]').selectOption('title'); await p.locator('.color-rule [data-c=op]').selectOption('contains'); await p.locator('.color-rule input[data-c=value]').fill('heron');
  await expect(p.locator('.kcard[data-tint]')).toHaveText(/Heron at dusk/); await expect(p.locator('.kcard[data-tint]')).toHaveCount(1);
  expect(errors).toEqual([]);
  check('A choice field can colour records by its options’ own colours; colours belong to each view and show on cards too');
} catch (e) { failure = e; console.error(e); console.error('ERRS', JSON.stringify(errors)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
