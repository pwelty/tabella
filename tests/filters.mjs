// SPDX-License-Identifier: AGPL-3.0-or-later
// Filter groups on the disposable tabella_test database: "A and (B or C)" from the filter panel, saved with the view,
// answered by PostgreSQL; the same shape through the REST API; groups inside groups and unknown fields are refused.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 22, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await db.query(`INSERT INTO public.artworks (id, title, artist_id, year, price, notes) VALUES (4, 'Salt flats', 1, 2024, 300, 'Small study'), (5, 'Night ferry', 2, 2021, 5200, '')`);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-filters-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(alice.email); await p.locator('[name=password]').fill(alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  const rows = async (filters, match = 'and') => p.evaluate(async ([f, m]) => { const r = await fetch(`/api/rows/public/artworks?match=${m}&filters=${encodeURIComponent(JSON.stringify(f))}`); const b = await r.json(); return r.ok ? b.rows.map(x => x.id).sort() : r.status; }, [filters, match]);
  const titles = () => p.locator('#grid .tabulator-table .tabulator-row .tabulator-cell[tabulator-field=title]').allTextContents();

  // Year is 2024 and (price over 2000 or notes contain "study"): the horizon (2400) and the salt flats (a study).
  await p.goto(url + '/#/public/artworks'); await expect(p.locator('#record-count')).toHaveText('5 records');
  await p.locator('#filter-toggle').click(); await p.locator('#add-filter').click();
  await p.locator('#filter-panel [data-f=column]').selectOption('year'); await p.locator('#filter-panel [data-f=op]').selectOption('is');
  await p.locator('#filter-panel input[data-f=value]').fill('2024');
  await expect(p.locator('#record-count')).toHaveText(/^2 records? of 5/);
  await p.locator('#add-filter-group').click();
  const group = p.locator('.filter-group');
  await group.locator('[data-f=column]').selectOption('price'); await group.locator('[data-f=op]').selectOption('gt'); await group.locator('input[data-f=value]').fill('2000');
  await expect(p.locator('#record-count')).toHaveText(/^1 records? of 5/);
  await group.locator('[data-add-in]').click();
  await group.locator('[data-f=column]').nth(1).selectOption('notes'); await group.locator('[data-f=op]').nth(1).selectOption('contains'); await group.locator('input[data-f=value]').nth(1).fill('study');
  await expect(p.locator('#record-count')).toHaveText(/^2 records? of 5/);
  expect((await titles()).sort()).toEqual(['A quieter horizon', 'Salt flats']);
  await expect(p.locator('#filter-count')).toHaveText('3');
  // The group's own and/or: with "and", nothing is both over 2000 and a study.
  await Promise.all([p.waitForResponse(r => r.url().includes('/api/rows/public/artworks')), group.locator('select[data-f=match]').selectOption('and')]);
  await expect(p.locator('#record-count')).toHaveText(/^0 records? of 5/);
  await group.locator('select[data-f=match]').selectOption('or'); await expect(p.locator('#record-count')).toHaveText(/^2 records? of 5/);
  check('The filter panel builds “A and (B or C)”: a group has its own and/or, and PostgreSQL answers it');

  // Saved with the view and still there after a reload; removing the group's last condition removes the group.
  await expect.poll(async () => JSON.stringify((await db.query(`SELECT config->'filters' AS f FROM tabella.views WHERE table_name = 'artworks'`)).rows[0]?.f || null)).toContain('"study"');
  const saved = (await db.query(`SELECT config->'filters' AS f FROM tabella.views WHERE table_name = 'artworks'`)).rows[0].f;
  expect(saved).toEqual([{ column: 'year', op: 'is', value: '2024' }, { match: 'or', filters: [{ column: 'price', op: 'gt', value: '2000' }, { column: 'notes', op: 'contains', value: 'study' }] }]);
  await p.reload(); await expect(p.locator('#record-count')).toHaveText(/^2 records? of 5/);
  await p.locator('#filter-toggle').click(); await expect(p.locator('.filter-group .filter-row')).toHaveCount(2);
  await p.locator('.filter-group .filter-remove').first().click(); await expect(p.locator('#record-count')).toHaveText(/^1 records? of 5/);
  await p.locator('.filter-group .filter-remove').first().click(); await expect(p.locator('.filter-group')).toHaveCount(0); await expect(p.locator('#record-count')).toHaveText(/^2 records? of 5/);
  check('A group is saved with the view and comes back after a reload; emptying it removes it');

  // The same shape straight to the server.
  const study = { column: 'notes', op: 'contains', value: 'study' }, dear = { column: 'price', op: 'gt', value: '2000' };
  expect(await rows([{ column: 'year', op: 'is', value: '2024' }, { match: 'or', filters: [dear, study] }])).toEqual([1, 4]);
  expect(await rows([{ match: 'and', filters: [{ column: 'year', op: 'is', value: '2024' }, dear] }, { match: 'and', filters: [{ column: 'year', op: 'lt', value: '2022' }, dear] }], 'or')).toEqual([1, 5]);
  expect(await rows([{ match: 'or', filters: [] }, study])).toEqual([4]); // an empty group narrows nothing
  expect(await rows([{ match: 'or', filters: [{ match: 'and', filters: [study] }] }])).toBe(400);
  expect(await rows([{ match: 'or', filters: [{ column: 'no_such_field', op: 'is', value: 'x' }] }])).toBe(400);
  expect(await rows([{ match: 'or', filters: [{ column: 'notes', op: 'contains', value: "'; DROP TABLE public.artworks; --" }] }])).toEqual([]);
  expect((await db.query('SELECT count(*)::int n FROM public.artworks')).rows[0].n).toBe(5);
  expect(errors).toEqual([]);
  check('Groups work for any caller of the rows API; a group inside a group or an unknown field is refused, and values are only ever parameters');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
