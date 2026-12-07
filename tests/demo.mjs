// SPDX-License-Identifier: AGPL-3.0-or-later
// The demo workspace on the disposable tabella_test database: built from the Import page, it has four linked tables,
// a formula, rollups and counts, saved views (board, calendar, form) and the same content every time.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 12, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-demo-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(olive.email); await p.locator('[name=password]').fill(olive.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/import');
  await Promise.all([p.waitForURL(/\/#\//, { timeout: 60000 }), p.locator('[data-click=add-demo]').click()]);
  const schema = decodeURIComponent(p.url().split('#/')[1]);
  const count = async t => (await db.query(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(t)}`)).rows[0].n;
  expect({ pieces: await count('pieces'), glazes: await count('glazes'), customers: await count('customers'), firings: await count('kiln_firings') }).toEqual({ pieces: 64, glazes: 12, customers: 25, firings: 16 });
  const tax = (await db.query(`SELECT price::text, price_with_tax::text FROM ${pg.escapeIdentifier(schema)}.pieces ORDER BY id LIMIT 1`)).rows[0];
  expect(Number(tax.price_with_tax)).toBeCloseTo(Number(tax.price) * 1.08, 2);
  const spent = (await db.query(`SELECT sum(spent)::numeric s FROM ${pg.escapeIdentifier(schema)}.customers__lookups`)).rows[0].s;
  const sold = (await db.query(`SELECT sum(price)::numeric s FROM ${pg.escapeIdentifier(schema)}.pieces WHERE status = 'Sold'`)).rows[0].s;
  expect(Number(spent)).toBe(Number(sold));
  expect((await db.query(`SELECT string_agg(type || ':' || name, ', ' ORDER BY table_name, position) v FROM tabella.views WHERE schema_name = $1`, [schema])).rows[0].v)
    .toBe('grid:All customers, form:Join the mailing list, grid:All firings, calendar:Calendar, grid:All pieces, kanban:Studio board, grid:In the shop');
  check('The demo builds from the Import page: four linked tables, a formula, a rollup that adds up what each customer bought, and seven saved views');

  await p.goto(`${url}/#/${schema}/pieces`);
  await p.locator('.view-tab', { hasText: 'Studio board' }).click();
  await expect(p.locator('.kcol')).toHaveCount(6); // every piece has a status, so no empty "No Status" column
  await expect(p.locator('.kcol[data-value="Sold"] .kcard').first()).toBeVisible();
  expect((await db.query(`SELECT count(*)::int n FROM tabella.admin_log WHERE action = 'Added the demo workspace'`)).rows[0].n).toBe(1);
  // Same seed, same studio.
  const again = await p.evaluate(async () => (await fetch('/api/demo', { method: 'POST' })).json());
  const names = async s => (await db.query(`SELECT string_agg(name || price, '|' ORDER BY id) v FROM ${pg.escapeIdentifier(s)}.pieces`)).rows[0].v;
  expect(await names(again.schema)).toBe(await names(schema));
  expect(errors).toEqual([]);
  check('The board shows pieces by status; adding the demo is logged; the same seed always builds the same studio');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-3000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
