// SPDX-License-Identifier: AGPL-3.0-or-later
// Printing a record on the disposable tabella_test database: the page of its own, what can be switched on it, the
// PDF the browser makes of it, the layout taken from a view, and who may open it.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import sharp from 'sharp';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 33, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'gallery', true); await setSchemaTracking(db, 'public', true);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-print-'));
fs.mkdirSync(path.join(filesDir, 'original')); await sharp({ create: { width: 320, height: 200, channels: 3, background: '#4f7d8c' } }).png().toFile(path.join(filesDir, 'original', 'fixture-heron.png')); // the picture the fixture record names
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
async function signedIn(a) {
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(a.email); await p.locator('[name=password]').fill(a.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  p.call = (method, pth, body) => p.evaluate(async ([m, u, b]) => { const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }); return { status: r.status, body: await r.json().catch(() => ({})) }; }, [method, pth, body]);
  return p;
}
const one = async (sql, params) => (await db.query(sql, params)).rows[0];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const A = await signedIn(alice), B = await signedIn(bob);
  await A.call('PATCH', '/api/rows/gallery/paintings/10', { changes: { where_am_i: 'On loan', notes: null } }); await db.query('UPDATE gallery.paintings SET price = NULL WHERE id = 10');
  await A.call('POST', '/api/comments/gallery/paintings/10', { body: 'Frame needs a new wire.' });

  // The record panel has a Print button that opens a page of its own.
  await A.goto(url + '/#/gallery/paintings?record=10');
  const link = A.locator('#record-buttons [data-print-record]');
  await expect(link).toBeVisible(); expect(await link.getAttribute('href')).toMatch(/^\/print\/gallery\/paintings\/10(\?view=\d+)?$/); expect(await link.getAttribute('target')).toBe('_blank');
  const P = await A.context().newPage(); P.on('pageerror', e => errors.push(e.message));
  expect((await P.goto(url + '/print/gallery/paintings/10')).status()).toBe(200);
  await expect(P.locator('h1')).toHaveText('Heron at dusk'); await expect(P.locator('.eyebrow')).toContainText('Paintings'); await expect(P.locator('.p-id')).toHaveText('#10');
  await expect(P.locator('[data-field=status] dd')).toContainText('Available'); await expect(P.locator('[data-field=themes] dd')).toContainText('Birds'); await expect(P.locator('[data-field=where_am_i] dd')).toHaveText('On loan');
  await expect(P.locator('.p-pictures img')).toHaveCount(1); await expect.poll(() => P.locator('.p-pictures img').evaluate(i => i.complete && i.naturalWidth > 0)).toBe(true);
  await expect(P.locator('.p-pictures figcaption')).toContainText('heron.png');
  expect(await P.locator('.p-field:visible').count()).toBeGreaterThan(3);
  expect(await P.locator('button:visible, input[type=text]:visible, textarea:visible').count()).toBe(1); // nothing to edit: only the Print button
  check('“Print…” in a record’s panel opens a clean page of the record: its name, its fields as text, its pictures');

  // What to include is chosen on the page, without reloading.
  const emptyBefore = await P.locator('.p-field.is-empty:visible').count(); expect(emptyBefore).toBe(0);
  await P.locator('[data-show=empty]').check(); await expect(P.locator('body')).toHaveClass(/show-empty/); const shownEmpty = await P.locator('.p-field.is-empty:visible').count(); expect(shownEmpty).toBeGreaterThan(0); expect(shownEmpty).toBe(await P.locator('.p-field.is-empty:not(.pics-only)').count());
  await expect(P.locator('.p-comments')).toBeHidden(); await P.locator('[data-show=comments]').check(); await expect(P.locator('.p-comments')).toBeVisible(); await expect(P.locator('.p-comments')).toContainText('Frame needs a new wire.');
  await expect(P.locator('.p-history')).toBeHidden(); await P.locator('[data-show=history]').check(); await expect(P.locator('.p-history')).toBeVisible(); await expect(P.locator('.p-history')).toContainText('Changed');
  await P.locator('[data-show=pictures]').uncheck(); await expect(P.locator('.p-pictures')).toBeHidden(); await P.locator('[data-show=pictures]').check();
  // Printed: the bar is gone and the sheet fills the paper; the browser makes a real PDF of it.
  await P.emulateMedia({ media: 'print' });
  await expect(P.locator('.p-bar')).toBeHidden(); await expect(P.locator('h1')).toBeVisible();
  const pdf = await P.pdf({ format: 'A4' });
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-'); expect(pdf.length).toBeGreaterThan(5000);
  await P.emulateMedia({ media: 'screen' });
  check('Pictures, empty fields, comments and history are switched on the page; printing hides the controls and gives a PDF');

  // Laid out by a view: its fields, in its order; the rest one tick away.
  const view = (await A.call('POST', '/api/views/gallery/paintings', { name: 'For the label', type: 'grid', config: { hidden: ['price', 'where_am_i'], order: ['status', 'themes'] } })).body;
  await P.goto(url + `/print/gallery/paintings/10?view=${view.id}`);
  await expect(P.locator('[data-field=price]')).toBeHidden(); await expect(P.locator('[data-field=where_am_i]')).toBeHidden();
  expect(await P.locator('.p-field:visible').first().getAttribute('data-field')).toBe('status');
  await P.locator('[data-show=all]').check(); await expect(P.locator('[data-field=where_am_i]')).toBeVisible();
  // Only for people who can see the record.
  expect((await B.goto(url + '/print/gallery/paintings/10')).status()).toBe(404);
  expect((await A.goto(url + '/print/gallery/paintings/999999')).status()).toBe(404);
  const anon = await (await browser.newContext()).newPage(); await anon.goto(url + '/print/gallery/paintings/10'); expect(anon.url()).toContain('/login');
  expect(errors).toEqual([]);
  check('Printed from a view, the page has that view’s fields in its order; it is read as the person, so not for people who can’t see the record or aren’t signed in');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
