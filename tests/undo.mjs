// SPDX-License-Identifier: AGPL-3.0-or-later
// Undo on the disposable tabella_test database: an edit in a record's history is put back from the record panel; a
// deleted record is restored from the History screen with its id, its values and its links; both run as the person,
// so PostgreSQL refuses what they couldn't have done by hand; each undo is itself in the history.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 23, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'gallery', true); await setSchemaTracking(db, 'public', true);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-undo-'));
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

  // Alice changes two fields in one save, then a third; she undoes the first edit from the record's history.
  expect((await A.call('PATCH', '/api/rows/gallery/paintings/10', { changes: { title: 'Heron at dawn', status: 'Sold' } })).status).toBe(200);
  expect((await A.call('PATCH', '/api/rows/gallery/paintings/10', { changes: { where_am_i: 'On loan' } })).status).toBe(200);
  await A.goto(url + '/#/gallery/paintings?record=10');
  await expect(A.locator('.record-history li')).toHaveCount(2);
  A.on('dialog', d => d.accept());
  await Promise.all([A.waitForResponse(r => r.url().endsWith('/revert')), A.locator('.record-history li', { hasText: 'Title' }).locator('[data-revert]').click()]);
  await expect(A.locator('#record-notice')).toContainText('Put back:');
  expect(await one('SELECT title, status, where_am_i FROM gallery.paintings WHERE id = 10')).toEqual({ title: 'Heron at dusk', status: 'Available', where_am_i: 'On loan' }); // only that edit's fields
  await expect(A.locator('.record-history li')).toHaveCount(3); // the undo is a change too
  const undoChange = await one(`SELECT id, changed FROM tabella.changes WHERE table_name = 'paintings' ORDER BY id DESC LIMIT 1`);
  expect(undoChange.changed).toEqual(['status', 'title']);
  expect((await A.call('POST', '/api/rows/gallery/paintings/10/revert', { change: Number(undoChange.id) })).status).toBe(200); // and can be undone
  expect((await one('SELECT title FROM gallery.paintings WHERE id = 10')).title).toBe('Heron at dawn');
  check('An edit in a record’s history is undone from the record panel: only its fields go back, and the undo is itself in the history');

  // Not across records, not for people who can't see or change the table.
  expect((await A.call('POST', '/api/rows/gallery/paintings/11/revert', { change: Number(undoChange.id) })).status).toBe(404);
  expect((await B.call('POST', '/api/rows/gallery/paintings/10/revert', { change: Number(undoChange.id) })).status).toBe(404);
  await db.query(`UPDATE public.artworks SET notes = 'Changed by SQL' WHERE id = 1`);
  const artChange = await one(`SELECT id FROM tabella.changes WHERE table_name = 'artworks' ORDER BY id DESC LIMIT 1`);
  expect((await B.call('POST', '/api/rows/public/artworks/1/revert', { change: Number(artChange.id) })).status).toBe(403); // Bob reads artworks but can't change them
  expect((await one('SELECT notes FROM public.artworks WHERE id = 1')).notes).toBe('Changed by SQL');
  expect((await A.call('POST', '/api/rows/public/artworks/1/revert', { change: Number(artChange.id) })).status).toBe(200); // Alice can, even though plain SQL made the change
  expect((await one('SELECT notes FROM public.artworks WHERE id = 1')).notes).toBe('');
  check('Undo is the person’s own change: refused for another record, for a table they can’t see, and for fields they can’t edit');

  // Alice deletes the heron (two places linked). An administrator restores it from History.
  expect((await A.call('DELETE', '/api/rows/gallery/paintings/10')).status).toBe(200);
  expect((await one('SELECT (SELECT count(*) FROM gallery.paintings WHERE id = 10)::int AS p, (SELECT count(*) FROM gallery.painting_places WHERE painting_id = 10)::int AS l')).p).toBe(0);
  const gone = await one(`SELECT id FROM tabella.changes WHERE table_name = 'paintings' AND op = 'DELETE'`);
  const refused = await O.call('POST', `/api/history/${gone.id}/restore`);
  expect(refused.status).toBe(404); // not a member: the change itself isn't visible to her role
  expect((await B.call('POST', `/api/history/${gone.id}/restore`)).status).toBe(404);
  await db.query(`GRANT ${PREFIX}g_gallery_editor TO ${pg.escapeIdentifier(olive.role)}`); await O.call('GET', '/api/catalog?fresh=1');
  await O.goto(url + '/admin/history?op=DELETE&table=paintings');
  O.on('dialog', d => d.accept());
  await Promise.all([O.waitForResponse(r => r.url().endsWith('/restore')), O.locator('[data-click=restore-record]').first().click()]);
  await expect(O.locator('#toast')).toContainText('Restored to Paintings with 2 links');
  const back = await one('SELECT title, status, themes, price::text, date_painted::text, image->0->>\'visible_name\' AS file FROM gallery.paintings WHERE id = 10');
  expect(back).toEqual({ title: 'Heron at dawn', status: 'Sold', themes: ['Birds', 'Sea'], price: '120.10', date_painted: '2024-02-29', file: 'heron.png' });
  expect((await db.query('SELECT place_id, painting_position FROM gallery.painting_places WHERE painting_id = 10 ORDER BY place_id')).rows).toEqual([{ place_id: 1, painting_position: 2 }, { place_id: 2, painting_position: 1 }]);
  await O.locator('a', { hasText: 'Restored: open it' }).click(); await expect(O.locator('#drawer h2, #drawer h1').first()).toContainText('Heron at dawn');
  expect((await O.call('POST', `/api/history/${gone.id}/restore`)).status).toBe(409); // already there
  expect((await one(`SELECT count(*)::int n FROM tabella.admin_log WHERE action = 'Restored a deleted record'`)).n).toBe(1);
  expect((await one(`SELECT op, actor FROM tabella.changes WHERE table_name = 'paintings' ORDER BY id DESC LIMIT 1`))).toEqual({ op: 'INSERT', actor: olive.email });
  expect(errors).toEqual([]);
  check('A deleted record comes back from the History screen with its id, values, attachments and links, as the administrator’s own insert; not twice, and not for people who can’t add to the table');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
