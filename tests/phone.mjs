// SPDX-License-Identifier: AGPL-3.0-or-later
// Phone-size check (an emulated iPhone 14, touch) on the disposable tabella_test database: no screen is wider than
// the phone, every table and admin page is reachable from the header strip, the Fields sheet fits on screen, admin
// tables stack, and a record can be opened and edited by touch.
import { chromium, devices, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 14, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-phone-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ ...devices['iPhone 14'] })).newPage(); p.on('pageerror', e => errors.push(e.message));
  // Nothing outside the grid, board, calendar and tab strips (which scroll on purpose) may stick out of the screen.
  const fits = async name => {
    await p.waitForTimeout(400);
    const m = await p.evaluate(() => { const w = innerWidth, wide = [];
      for (const el of document.querySelectorAll('body *')) { const r = el.getBoundingClientRect(); if (r.width && r.right > w + 2 && !el.closest('.tabulator, .kanban, .view-tabs, .view-bar, .sidebar nav, .calendar')) wide.push(el.tagName + '.' + String(el.className).split(' ')[0]); }
      return { page: document.documentElement.scrollWidth, w, wide: wide.slice(0, 4) }; });
    expect(m, name).toEqual({ page: m.w, w: m.w, wide: [] });
  };
  await p.goto(url + '/login'); await fits('login');
  await p.locator('[name=email]').fill(olive.email); await p.locator('[name=password]').fill(olive.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/import'); await fits('import');
  await Promise.all([p.waitForURL(/\/#\//, { timeout: 60000 }), p.locator('[data-click=add-demo]').click()]);
  const schema = decodeURIComponent(p.url().split('#/')[1]);

  await p.goto(`${url}/#/${schema}/pieces`); await expect(p.locator('#record-count')).toHaveText('64 records'); await fits('grid');
  await expect(p.locator('#table-nav .nav-item')).toHaveText([/Pieces/, /Glazes/, /Customers/, /Kiln firings/, /New table/, /Sync a table here/]);
  await expect(p.locator('#page-subtitle')).toContainText('tap a row number');
  await p.locator('#table-nav .nav-item', { hasText: 'Glazes' }).tap(); await expect(p.locator('#page-title')).toContainText('Glazes');
  await p.locator('#fields-toggle').tap();
  const sheet = await p.locator('#fields-panel').boundingBox();
  expect(sheet.x).toBeGreaterThanOrEqual(0); expect(sheet.x + sheet.width).toBeLessThanOrEqual(390); expect(sheet.y + sheet.height).toBeLessThanOrEqual(844);
  await fits('fields sheet'); await p.locator('#fields-toggle').tap();
  check('Grid on a phone: nothing wider than the screen, every table in the header strip, touch wording, Fields as a sheet that fits');

  // Open a record by touch, change it, save: PostgreSQL has the new value.
  await p.locator('#grid .tabulator-table .tabulator-row').first().locator('.tabulator-cell').first().tap();
  await expect(p.locator('#record-form')).toBeVisible(); await fits('record');
  const first = (await db.query(`SELECT id, name FROM ${pg.escapeIdentifier(schema)}.glazes ORDER BY id LIMIT 1`)).rows[0];
  await p.locator('#record-form [name=name]').fill(first.name + ' (phone)');
  await Promise.all([p.waitForResponse(r => r.request().method() === 'PATCH'), p.locator('#record-form button[type=submit]').tap()]);
  await expect.poll(async () => (await db.query(`SELECT name FROM ${pg.escapeIdentifier(schema)}.glazes WHERE id = $1`, [first.id])).rows[0].name).toBe(first.name + ' (phone)');
  check('A record opens from its row number, edits and saves by touch');

  // Swipe actions: right ticks the view's first checkbox, left deletes (asked first); only from the frozen part.
  const g = pg.escapeIdentifier(schema) + '.glazes';
  await p.goto(`${url}/#/${schema}/glazes`); await p.reload(); await expect(p.locator('#record-count')).toHaveText(/records/); // its first checkbox field is the demo's Food safe
  const cdp = await p.context().newCDPSession(p);
  const swipe = async (loc, dx, dy = 0) => { const b = await loc.boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 10, y: y + dy * i / 10 }] }); await p.waitForTimeout(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); };
  const rowOf = n => p.locator('#grid .tabulator-table .tabulator-row').nth(n);
  const ids = (await db.query(`SELECT id FROM ${g} ORDER BY id`)).rows.map(r => r.id), n = ids.length;
  const firstId = await rowOf(0).locator('.tabulator-cell[tabulator-field=name]').textContent().then(name => db.query(`SELECT id, food_safe AS safe FROM ${g} WHERE name = $1`, [name])).then(r => r.rows[0]);
  await swipe(rowOf(0).locator('.row-open'), 200);
  await expect(p.locator('#toast')).toContainText(`Food safe ${firstId.safe ? 'unticked' : 'ticked'}`);
  await expect.poll(async () => (await db.query(`SELECT food_safe AS safe FROM ${g} WHERE id = $1`, [firstId.id])).rows[0].safe).toBe(!firstId.safe);
  await expect(p.locator('#drawer')).toBeHidden(); // a swipe is not a tap
  await swipe(rowOf(0).locator('.row-open'), 40, 160); // mostly downwards: a scroll, not a swipe
  await swipe(rowOf(1).locator('.tabulator-cell').last(), 200); // the scrolling part of the row: no action
  expect((await db.query(`SELECT food_safe AS safe FROM ${g} WHERE id = $1`, [firstId.id])).rows[0].safe).toBe(!firstId.safe); // unchanged by those two
  let asked = ''; p.once('dialog', d => { asked = d.message(); d.accept(); });
  const doomed = await rowOf(1).locator('.tabulator-cell[tabulator-field=name]').textContent();
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; }); // the last toast sits over the bottom rows
  await swipe(rowOf(1).locator('.tabulator-cell[tabulator-field=name]'), -100);
  await expect(p.locator('#toast')).toContainText('Deleted');
  expect(asked).toContain('This cannot be undone here');
  await expect.poll(async () => (await db.query(`SELECT count(*)::int n FROM ${g}`)).rows[0].n).toBe(n - 1);
  expect((await db.query(`SELECT count(*)::int n FROM ${g} WHERE name = $1`, [doomed])).rows[0].n).toBe(0);
  expect(errors).toEqual([]);
  check('Swipe a record by its number: right ticks the view’s first checkbox, left deletes it after asking; a downward drag or the scrolling part does nothing');

  await p.goto(`${url}/#/${schema}/pieces`); await p.locator('.view-tab', { hasText: 'Studio board' }).tap(); await expect(p.locator('.kcol').first()).toBeVisible(); await fits('kanban');
  await p.goto(`${url}/#/${schema}/kiln_firings`); await p.locator('.view-tab', { hasText: 'Calendar' }).tap(); await expect(p.locator('.calendar')).toBeVisible(); await fits('calendar');
  await p.goto(`${url}/#/${schema}/customers`); await p.locator('.view-tab', { hasText: 'Join the mailing list' }).tap(); await expect(p.locator('.rform')).toBeVisible(); await fits('form');
  check('Board, calendar and form fit a phone');

  for (const [pagePath, name] of [['/account', 'my account'], ['/admin', 'users'], ['/admin/workspaces', 'workspaces'], ['/admin/groups', 'groups'], ['/admin/settings', 'settings'], ['/admin/history', 'history'], ['/admin/automations', 'automations']]) { await p.goto(url + pagePath); await fits(name); }
  await p.goto(url + '/admin');
  await expect(p.locator('.sidebar nav .nav-item')).toHaveCount(9); // every account and admin page is in the strip
  expect(await p.locator('.admin-table.users tr').nth(1).evaluate(el => getComputedStyle(el).display)).toBe('block'); // rows are cards
  await p.locator('#sign-out').tap(); await p.waitForURL(url + '/login');
  // Add to Home Screen: a manifest and icons anyone can fetch (the sign-in page links them), opening as its own app.
  await expect(p.locator('link[rel=manifest]')).toHaveAttribute('href', '/assets/manifest.webmanifest'); await expect(p.locator('link[rel=apple-touch-icon]')).toHaveCount(1);
  const mres = await fetch(url + '/assets/manifest.webmanifest'), manifest = await mres.json();
  expect(mres.headers.get('content-type')).toContain('application/manifest+json');
  expect(manifest).toMatchObject({ name: 'Tabella', display: 'standalone', start_url: '/' });
  for (const icon of [...manifest.icons.map(i => i.src), '/assets/apple-touch-icon.png']) { const r = await fetch(url + icon); expect(r.status, icon).toBe(200); expect(r.headers.get('content-type')).toContain('image/png'); }
  expect(manifest.icons.some(i => i.purpose === 'maskable' && i.sizes === '512x512') && manifest.icons.some(i => i.sizes === '192x192')).toBe(true);
  expect(errors).toEqual([]);
  check('Installable: a web app manifest and home-screen icons are served without signing in, so a phone can add Tabella to its home screen');
  check('Account and admin screens fit a phone: tables stack into cards, every page is in the header strip, sign-out is reachable');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
