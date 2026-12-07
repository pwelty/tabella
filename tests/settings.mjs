// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-person settings and the admin Workspaces screen, on the disposable tabella_test database.
// Settings: saved per person under their own PostgreSQL role (row-level security), used by the pages (date format,
// week start, row height, theme, where they were). Workspaces: an administrator sees every workspace, changes its
// members, renames and deletes it, without being a member; other people can't.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 13, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-settings-'));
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
async function asRole(role, sql) {
  try { await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(role)}`); return { rows: (await db.query(sql)).rows }; }
  catch (e) { return { error: e.code }; } finally { await db.query('ROLLBACK'); }
}

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const A = await signedIn(alice), B = await signedIn(bob), O = await signedIn(olive);

  // ---- settings ----
  expect((await A.call('GET', '/api/me/settings')).body).toMatchObject({ theme: 'sage', date_format: 'iso', week_start: 'monday', density: 'comfortable', start: 'last' });
  await A.goto(url + '/account');
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/me/settings')), A.locator('[data-pref=date_format]').selectOption('us')]);
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/me/settings')), A.locator('[data-pref=density]').selectOption('compact')]);
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/me/settings')), A.locator('[data-pref=week_start]').selectOption('sunday')]);
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/me/settings')), A.locator('[data-theme-pick=night]').click()]);
  expect((await db.query(`SELECT key, value FROM tabella.user_settings WHERE role = $1 AND key NOT LIKE 'view:%' AND key <> 'last_table' ORDER BY key`, [alice.role])).rows)
    .toEqual([{ key: 'date_format', value: 'us' }, { key: 'density', value: 'compact' }, { key: 'theme', value: 'night' }, { key: 'week_start', value: 'sunday' }]);
  expect((await A.call('PUT', '/api/me/settings', { density: 'enormous' })).status).toBe(422);
  expect((await A.call('PUT', '/api/me/settings', { favourite_colour: 'green' })).status).toBe(422);
  check('Preferences in My account save at once to tabella.user_settings under the person’s own role; unknown settings and values are refused');

  // Bob has his own (defaults), and PostgreSQL keeps each person to their own rows.
  expect((await B.call('GET', '/api/me/settings')).body).toMatchObject({ theme: 'sage', date_format: 'iso' });
  expect((await asRole(bob.role, 'SELECT count(*)::int n FROM tabella.user_settings WHERE role <> current_user')).rows[0].n).toBe(0); // only his own rows exist for him
  expect((await asRole(bob.role, `INSERT INTO tabella.user_settings (role, key, value) VALUES ('${alice.role}', 'theme', '"paper"')`)).error).toBe('42501');
  expect((await asRole(bob.role, `UPDATE tabella.user_settings SET value = '"paper"' WHERE key = 'theme' RETURNING 1`)).rows.length).toBe(0);
  check('Settings are private: row-level security shows and lets each role change only its own');

  // The pages use them.
  await A.goto(url + '/#/gallery/paintings');
  await expect(A.locator('html')).toHaveAttribute('data-theme', 'night'); await expect(A.locator('html')).toHaveAttribute('data-density', 'compact');
  await expect(A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Heron at dusk' })).toContainText('2/29/2024');
  expect((await A.locator('#grid .tabulator-table .tabulator-row').first().boundingBox()).height).toBeLessThan(40);
  await B.goto(url + '/#/public/artworks'); await expect(B.locator('html')).not.toHaveAttribute('data-density', 'compact');
  // Where she was: the last table (and view) come back on a fresh visit, on any device.
  await A.goto(url + '/#/gallery/places'); await expect(A.locator('#page-title')).toContainText('Places and shows');
  await expect.poll(async () => (await db.query(`SELECT value FROM tabella.user_settings WHERE role = $1 AND key = 'last_table'`, [alice.role])).rows[0]?.value).toBe('gallery.places');
  const A2 = await signedIn(alice);
  await expect(A2.locator('#page-title')).toContainText('Places and shows');
  await A2.goto(url + '/account'); await Promise.all([A2.waitForResponse(r => r.url().endsWith('/api/me/settings')), A2.locator('[data-pref=start]').selectOption('first')]);
  await A2.goto(url + '/'); await expect(A2.locator('#page-title')).not.toContainText('Places and shows');
  check('Pages follow the person: theme, compact rows, dates in their format, and the table they used last (or the first, if they prefer)');

  // ---- appearance: fonts, sizes, corners and a person's own colours ----
  await B.goto(url + '/account');
  const pick = (key, value) => Promise.all([B.waitForResponse(r => r.url().endsWith('/api/me/settings')), B.locator(`[data-pref=${key}]`).selectOption(value)]);
  await pick('font_text', 'lora'); await pick('font_heading', 'same'); await pick('text_size', 'large'); await pick('corners', 'square'); await pick('density', 'roomy');
  const look = () => B.evaluate(() => { const cs = el => getComputedStyle(el); const btn = document.querySelector('button.primary');
    return { body: cs(document.body).fontFamily, h1: cs(document.querySelector('h1')).fontFamily, root: cs(document.documentElement).fontSize, radius: cs(btn).borderRadius, bg: cs(document.body).backgroundColor,
      dark: document.documentElement.hasAttribute('data-dark'), theme: document.documentElement.dataset.theme, density: document.documentElement.dataset.density }; });
  let l = await look(); // applied at once, without a reload
  expect(l.body).toMatch(/^"?Lora/); expect(l.h1).toBe(l.body); expect(parseFloat(l.root)).toBeCloseTo(13 * 1.12, 1); expect(l.radius).toBe('0px'); expect(l.density).toBe('roomy');
  await B.locator('[data-colour=custom_surface]').fill('#101418'); await B.locator('[data-colour=custom_accent]').fill('#ffcc00');
  await Promise.all([B.waitForResponse(r => r.url().endsWith('/api/me/settings')), B.locator('[data-colour=custom_ink]').fill('#f2f2f2')]);
  await expect.poll(async () => (await look()).theme).toBe('custom');
  await B.reload(); l = await look(); // and drawn by the server from then on
  expect(l).toMatchObject({ theme: 'custom', dark: true, density: 'roomy', radius: '0px' }); expect(l.body).toMatch(/^"?Lora/);
  // The chosen fonts come from Google Fonts in one stylesheet, with fallbacks named after them.
  expect(await B.locator('#font-css').getAttribute('href')).toBe('https://fonts.googleapis.com/css2?family=Lora:wght@400;500;600;700&display=swap');
  expect(l.body).toContain('Georgia');
  // Surprise me: a random palette that is always readable; Back returns to the colours before.
  const before = await B.locator('[data-colour=custom_accent]').inputValue();
  await Promise.all([B.waitForResponse(r => r.url().endsWith('/api/me/settings')), B.locator('[data-click=palette-random]').click()]);
  const rolled = Object.fromEntries(await B.locator('[data-colour]').evaluateAll(els => els.map(i => [i.dataset.colour, i.value])));
  const { contrast } = await import('../src/themes.mjs');
  expect(contrast(rolled.custom_ink, rolled.custom_surface)).toBeGreaterThanOrEqual(10); expect(contrast(rolled.custom_accent, rolled.custom_surface)).toBeGreaterThanOrEqual(4.5);
  expect((await db.query(`SELECT value FROM tabella.user_settings WHERE role = $1 AND key = 'custom_accent'`, [bob.role])).rows[0].value).toBe(rolled.custom_accent);
  await Promise.all([B.waitForResponse(r => r.url().endsWith('/api/me/settings')), B.locator('[data-click=palette-back]').click()]);
  expect(await B.locator('[data-colour=custom_accent]').inputValue()).toBe(before);
  expect(await B.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--on-accent').trim())).toBe('#111111'); // dark text on a bright accent
  await B.goto(url + '/#/public/artworks');
  await expect(B.locator('html')).toHaveAttribute('data-dark', ''); expect((await B.locator('#grid .tabulator-table .tabulator-row').first().boundingBox()).height).toBeGreaterThan(50); // roomy rows
  expect((await B.call('PUT', '/api/me/settings', { custom_accent: 'red' })).status).toBe(422);
  expect((await B.call('PUT', '/api/me/settings', { font_text: 'comic' })).status).toBe(422);
  await A.reload(); await expect(A.locator('html')).toHaveAttribute('data-theme', 'night'); // Alice's look is her own
  // An installation can keep fonts off Google: no stylesheet is linked and the device's own fonts are used.
  expect((await O.call('PUT', '/api/admin/settings', { google_fonts: false })).status).toBe(200);
  await B.goto(url + '/account'); await expect(B.locator('#font-css')).toHaveCount(0);
  expect((await B.call('PUT', '/api/me/settings', { font_text: 'nunito' })).body._look.fontCss).toBe(null);
  await O.call('PUT', '/api/admin/settings', { google_fonts: true });
  await B.reload(); await expect(B.locator('#font-css')).toHaveAttribute('href', /family=Nunito/);
  check('Appearance: Google fonts for text and headings (one stylesheet, only the chosen ones, off by a setting), text size, spacing, corners, your own or a random readable palette; applied at once, kept after a reload, per person');

  // ---- workspaces (admin) ----
  await O.goto(url + '/admin/workspaces');
  await expect(O.locator('tr[data-workspace=gallery]')).toContainText('existing schema');
  await expect(O.locator('tr[data-workspace=gallery]')).toContainText('3 tables'); // paintings, places and a keyless table; the link table is not counted
  await expect(O.locator('tr[data-workspace=archive]')).toBeVisible(); await expect(O.locator('tr[data-workspace=public]')).toBeVisible();
  expect((await O.call('GET', '/api/catalog?fresh=1')).body.workspaces.map(w => w.name)).toEqual([]); // she manages them without reading them
  const made = (await O.call('POST', '/api/workspaces', { label: 'Studio' })).body;
  await O.reload();
  const row = O.locator(`tr[data-workspace=${made.schema}]`);
  await expect(row).toContainText('Olive Owner');
  await row.locator('[data-click=ws-members]').click();
  await O.locator(`#members-dialog input[value="${(await db.query(`SELECT id FROM tabella_auth."user" WHERE email = $1`, [alice.email])).rows[0].id}"]`).check();
  await O.locator(`#members-dialog input[value="${(await db.query(`SELECT id FROM tabella_auth."user" WHERE email = $1`, [olive.email])).rows[0].id}"]`).uncheck();
  await Promise.all([O.waitForResponse(r => r.url().includes('/members') && r.status() === 200), O.locator('#members-dialog button[value=save]').click()]);
  await expect(O.locator(`tr[data-workspace=${made.schema}]`)).toContainText('Alice Editor');
  await expect(O.locator(`tr[data-workspace=${made.schema}]`)).not.toContainText('Olive Owner');
  expect((await A.call('GET', '/api/catalog?fresh=1')).body.workspaces.map(w => w.name)).toContain(made.schema);
  expect((await O.call('GET', '/api/catalog?fresh=1')).body.workspaces.map(w => w.name)).not.toContain(made.schema);
  check('Workspaces screen lists every workspace, also ones the administrator can’t read; members are set in a dialog and PostgreSQL follows at once');

  O.once('dialog', d => d.accept('Pottery studio'));
  await O.locator(`tr[data-workspace=${made.schema}]`).locator('summary').click(); await O.locator(`tr[data-workspace=${made.schema}] [data-click=ws-rename]`).click();
  await expect(O.locator(`tr[data-workspace=${made.schema}]`)).toContainText('Pottery studio');
  expect((await B.call('PUT', `/api/admin/workspaces/${made.schema}/members`, { users: [] })).status).toBe(403);
  await B.goto(url + '/admin/workspaces'); await expect(B).toHaveURL(url + '/account');
  expect((await O.call('PUT', '/api/admin/workspaces/gallery/members', { users: [] })).status).toBe(422); // an existing schema has no members group
  await expect(O.locator('tr[data-workspace=gallery] [data-click=ws-delete]')).toHaveCount(0);
  O.once('dialog', d => d.accept('Pottery studio'));
  await O.locator(`tr[data-workspace=${made.schema}]`).locator('summary').click(); await O.locator(`tr[data-workspace=${made.schema}] [data-click=ws-delete]`).click();
  await expect(O.locator(`tr[data-workspace=${made.schema}]`)).toHaveCount(0);
  expect((await db.query('SELECT count(*)::int n FROM pg_namespace WHERE nspname = $1', [made.schema])).rows[0].n).toBe(0);
  expect((await db.query(`SELECT string_agg(action, ', ' ORDER BY id) a FROM tabella.admin_log WHERE action <> 'Changed settings'`)).rows[0].a).toBe('Created a workspace, Changed a workspace’s members, Renamed a workspace, Deleted a workspace');
  expect(errors).toEqual([]);
  check('An administrator renames and deletes a workspace (typed name) without being a member; existing schemas can’t be deleted; other people are refused; all of it is logged');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-3000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
