// SPDX-License-Identifier: AGPL-3.0-or-later
// Record templates on the disposable tabella_test database: a record is saved as a template from its panel, New record
// offers it and opens the form filled in, and only the right people can see, rename or delete it.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 32, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'gallery', true); await setSchemaTracking(db, 'public', true);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-templates-'));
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
  const A = await signedIn(alice), B = await signedIn(bob), O = await signedIn(olive);
  const said = []; A.on('dialog', d => d.accept(said.shift() ?? ''));

  // Alice saves a painting as a template from its panel.
  await A.goto(url + '/#/gallery/paintings?record=10');
  await expect(A.locator('#record-buttons [data-save-template]')).toBeVisible();
  said.push('  Sea   study ');
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/templates/gallery/paintings') && r.request().method() === 'POST'), A.locator('[data-save-template]').click()]);
  await expect(A.locator('#toast')).toContainText('Template “Sea study” saved');
  const saved = await one('SELECT name, "values", created_by FROM tabella.record_templates');
  expect([saved.name, saved.created_by]).toEqual(['Sea study', alice.email]);
  expect(saved.values).toMatchObject({ title: 'Heron at dusk', status: 'Available', themes: ['Birds', 'Sea'], date_painted: '2024-02-29' });
  for (const k of ['id', 'image']) expect(saved.values).not.toHaveProperty(k); // no key, no files
  expect(Object.keys(saved.values).some(k => k.startsWith('link:') || k.startsWith('calc:'))).toBe(false);
  expect((await A.call('POST', '/api/templates/gallery/paintings', { name: 'Harbour base', record: 11 })).status).toBe(201);
  expect((await A.call('POST', '/api/templates/gallery/paintings', { name: 'Sea study', record: 11 })).status).toBe(409);
  expect((await A.call('POST', '/api/templates/gallery/paintings', { name: '', record: 10 })).status).toBe(422);
  expect((await A.call('POST', '/api/templates/gallery/paintings', { name: 'Ghost', record: 999999 })).status).toBe(404);
  check('“Save as template” in a record’s panel keeps its typed and picked values under a name: no key, files or links; a name is used once per table');

  // New record now offers it; the form opens filled in, and nothing is added until it is saved.
  const n0 = (await one('SELECT count(*)::int n FROM gallery.paintings')).n;
  await A.goto(url + '/#/gallery/paintings'); await A.reload();
  await expect(A.locator('#new-record')).toHaveClass(/has-menu/);
  await A.locator('#new-record').click();
  await expect(A.locator('#template-menu')).toContainText('Blank record'); await expect(A.locator('#template-menu [data-template]')).toHaveCount(3);
  await A.locator('#template-menu [data-template]', { hasText: 'Sea study' }).click();
  await expect(A.locator('#record-form[data-new="1"] [data-col=title]')).toHaveValue('Heron at dusk');
  expect((await one('SELECT count(*)::int n FROM gallery.paintings')).n).toBe(n0);
  await A.locator('#record-form [data-col=title]').fill('Gulls at noon');
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/api/rows/gallery/paintings') && r.request().method() === 'POST'), A.locator('#record-form button[type=submit]').click()]);
  await expect(A.locator('#toast')).toContainText('Record added');
  const made = await one(`SELECT status, themes, date_painted::text, price::text, image FROM gallery.paintings WHERE title = 'Gulls at noon'`);
  expect(made).toMatchObject({ status: 'Available', themes: ['Birds', 'Sea'], date_painted: '2024-02-29' }); expect(made.image ?? []).toEqual([]);
  expect((await one('SELECT title FROM gallery.paintings WHERE id = 10')).title).toBe('Heron at dusk'); // the record it came from is untouched
  await A.keyboard.press('Escape'); await A.goto(url + '/#/gallery/paintings'); await A.reload();
  await A.locator('#new-record').click(); await A.locator('#template-menu [data-template=""]').click();
  await expect(A.locator('#record-form[data-new="1"] [data-col=title]')).toHaveValue('');
  check('New record offers the table’s templates: one opens the form already filled in, to finish and save; “Blank record” is still there');

  // Who can do what.
  expect((await B.call('GET', '/api/templates/gallery/paintings')).status).toBe(404); // Bob can't see the table
  const list = (await A.call('GET', '/api/templates/gallery/paintings')).body, sea = list.find(t => t.name === 'Sea study');
  expect(sea.canChange).toBe(true); expect(sea.fields).toContain('Status');
  expect((await B.call('PUT', `/api/templates/${sea.id}`, { name: 'Mine now' })).status).toBe(404);
  expect((await B.call('DELETE', `/api/templates/${sea.id}`)).status).toBe(404);
  expect((await B.call('POST', '/api/templates/public/artworks', { name: 'Art', record: 1 })).status).toBe(403); // he reads artworks but can't add to them
  expect((await A.call('PUT', `/api/templates/${sea.id}`, { name: 'Seascape' })).status).toBe(200);
  expect((await A.call('PUT', `/api/templates/${sea.id}`, { name: 'Harbour base' })).status).toBe(409);
  await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(alice.role)}`);
  const peek = await db.query('SELECT 1 FROM tabella.record_templates').then(() => 'read', e => e.code); await db.query('ROLLBACK'); expect(peek).toBe('42501');
  // A field she can't fill in any more is left out of what the template gives her.
  await db.query(`UPDATE tabella.record_templates SET "values" = "values" || '{"no_such_field":"x"}' WHERE id = $1`, [sea.id]);
  await A.goto(url + '/#/gallery/paintings'); await A.reload(); await A.locator('#new-record').click();
  await A.locator('#template-menu [data-template]', { hasText: 'Seascape' }).click(); await expect(A.locator('#record-form[data-new="1"] [data-col=status]')).toBeVisible();
  // An administrator deletes someone else's template from the menu.
  await db.query(`GRANT ${PREFIX}g_gallery_editor TO ${pg.escapeIdentifier(olive.role)}`); await O.call('GET', '/api/catalog?fresh=1');
  await O.goto(url + '/#/gallery/paintings'); await O.reload(); O.on('dialog', d => d.accept());
  await O.locator('#new-record').click();
  await Promise.all([O.waitForResponse(r => r.url().includes('/api/templates/') && r.request().method() === 'DELETE'), O.locator(`[data-template-delete="${sea.id}"]`).click()]);
  await expect(O.locator('#toast')).toContainText('Template deleted');
  expect((await one('SELECT count(*)::int n FROM tabella.record_templates')).n).toBe(1);
  expect(errors).toEqual([]);
  check('Templates are shared by those who can see the table and hidden from the rest; whoever made one, a builder or an administrator renames or deletes it; the table itself is closed to every person’s role');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
