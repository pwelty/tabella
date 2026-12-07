// SPDX-License-Identifier: AGPL-3.0-or-later
// Synced tables on the disposable tabella_test database: a live read-only copy of a table in another workspace,
// its chosen fields, its own rights, and what happens at the edges.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 34, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'gallery', true); await setSchemaTracking(db, 'public', true);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-sync-'));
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
  // Olive (an administrator) makes a workspace for the shop window and syncs the paintings into it, without prices.
  const ws = (await O.call('POST', '/api/workspaces', { label: 'Shop window' })).body;
  expect(ws.schema).toBeTruthy();
  await db.query(`GRANT ${PREFIX}g_gallery_editor TO ${pg.escapeIdentifier(olive.role)}`); await O.call('GET', '/api/catalog?fresh=1');
  await O.goto(url + `/#/${ws.schema}`); await O.reload();
  await O.locator('#sync-table').click();
  await expect(O.locator('#sync-dialog')).toBeVisible();
  await O.locator('#sync-form [name=source]').selectOption('gallery.paintings');
  await expect(O.locator('#sync-form [name=label]')).toHaveValue('Paintings');
  expect(await O.locator('#sync-fields [name=col]').evaluateAll(els => els.map(e => e.value))).toEqual(expect.arrayContaining(['title', 'status', 'themes', 'price', 'image']));
  expect(await O.locator('#sync-fields [name=col]').evaluateAll(els => els.some(e => e.value.includes(':') || e.value === 'id'))).toBe(false); // no links, no key
  await O.locator('#sync-fields [value=price]').uncheck(); await O.locator('#sync-fields [value=where_am_i]').uncheck();
  await O.locator('#sync-form [name=label]').fill('On show');
  await Promise.all([O.waitForResponse(r => r.url().endsWith('/synced')), O.locator('#sync-form button[type=submit]').click()]);
  await expect(O.locator('#toast')).toContainText('is synced here');
  await expect(O.locator('#page-title')).toContainText('On show');
  await expect(O.locator('#readonly-note')).toContainText('A live copy of Paintings. Change the records there.');
  await expect(O.locator('#new-record')).toBeHidden();
  const copy = `${ws.schema}.on_show`;
  expect((await one(`SELECT relkind FROM pg_class WHERE oid = $1::regclass`, [copy])).relkind).toBe('v');
  expect((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'on_show' ORDER BY 1`, [ws.schema])).rows.map(r => r.column_name)).not.toContain('price');
  expect((await one('SELECT count(*)::int n FROM gallery.paintings')).n).toBe((await one(`SELECT count(*)::int n FROM ${copy}`)).n);
  await expect(O.locator('#grid .tabulator-table .tabulator-row').first()).toBeVisible();
  await expect(O.locator('#grid')).toContainText('Heron at dusk'); await expect(O.locator('#grid .opt', { hasText: 'Available' }).first()).toBeVisible(); // choices keep their look
  check('“Sync a table here” makes a live read-only copy of a table from another workspace, with the chosen fields: a PostgreSQL view, shown like a table');

  // Live: a change at the source is there at once. Read-only: nothing can be changed through the copy.
  await A.call('PATCH', '/api/rows/gallery/paintings/10', { changes: { title: 'Heron at first light' } });
  expect((await O.call('GET', `/api/rows/${ws.schema}/on_show?limit=50`)).body.rows.find(r => r.id === 10 || r.id === '10').title).toBe('Heron at first light');
  expect((await O.call('PATCH', `/api/rows/${ws.schema}/on_show/10`, { changes: { title: 'x' } })).status).toBeGreaterThanOrEqual(400);
  expect((await O.call('POST', `/api/rows/${ws.schema}/on_show`, { values: { title: 'x' } })).status).toBeGreaterThanOrEqual(400);
  expect((await O.call('DELETE', `/api/rows/${ws.schema}/on_show/10`)).status).toBeGreaterThanOrEqual(400);
  expect((await one('SELECT title FROM gallery.paintings WHERE id = 10')).title).toBe('Heron at first light');
  // Its records open, and print.
  await O.goto(url + `/#/${ws.schema}/on_show?record=10`); await expect(O.locator('#drawer h2').first()).toContainText('Heron at first light');
  expect((await O.goto(url + `/print/${ws.schema}/on_show/10`)).status()).toBe(200); await expect(O.locator('h1')).toHaveText('Heron at first light'); await expect(O.locator('[data-field=price]')).toHaveCount(0);
  check('The copy is always current and can’t be changed; its records open and print like any other');

  // Rights of its own: Bob is given the copy, never the gallery.
  expect((await B.call('GET', `/api/rows/${ws.schema}/on_show`)).status).toBe(404);
  await db.query(`GRANT USAGE ON SCHEMA ${pg.escapeIdentifier(ws.schema)} TO ${pg.escapeIdentifier(bob.role)}; GRANT SELECT ON ${copy} TO ${pg.escapeIdentifier(bob.role)}`); await B.call('GET', '/api/catalog?fresh=1');
  const seen = await B.call('GET', `/api/rows/${ws.schema}/on_show?limit=50`);
  expect(seen.status).toBe(200); expect(seen.body.rows.length).toBeGreaterThan(1); expect(Object.keys(seen.body.rows[0])).not.toContain('price');
  expect((await B.call('GET', '/api/rows/gallery/paintings')).status).toBe(404); // still not the source
  expect((await B.call('POST', `/api/workspaces/${ws.schema}/synced`, { source: 'gallery.paintings' })).status).toBeGreaterThanOrEqual(403); // not a builder, and can't see it
  expect((await A.call('POST', `/api/workspaces/${ws.schema}/synced`, { source: 'gallery.paintings' })).status).toBeGreaterThanOrEqual(403); // sees the source, doesn't build here
  // A builder can't use a copy to get round row rules: a copy shows every row, so a table with them is for administrators.
  const aliceId = (await one(`SELECT id FROM tabella_auth."user" WHERE email = 'alice@example.test'`)).id;
  expect((await O.call('PUT', `/api/admin/workspaces/${ws.schema}/builders`, { users: [aliceId] })).status).toBe(200);
  await db.query(`ALTER TABLE gallery.paintings ENABLE ROW LEVEL SECURITY; CREATE POLICY not_ten ON gallery.paintings USING (id <> 10)`);
  await db.query(`GRANT USAGE ON SCHEMA ${pg.escapeIdentifier(ws.schema)} TO alice_role_placeholder`.replace('alice_role_placeholder', pg.escapeIdentifier((await one(`SELECT "pgRole" FROM tabella_auth."user" WHERE email = 'alice@example.test'`)).pgRole)));
  await A.call('GET', '/api/catalog?fresh=1');
  const ruled = await A.call('POST', `/api/workspaces/${ws.schema}/synced`, { source: 'gallery.paintings' });
  expect(ruled.status).toBe(403); expect(JSON.stringify(ruled.body)).toContain('only an administrator can sync it');
  await db.query(`DROP POLICY not_ten ON gallery.paintings; ALTER TABLE gallery.paintings DISABLE ROW LEVEL SECURITY`);
  const fine = await A.call('POST', `/api/workspaces/${ws.schema}/synced`, { source: 'gallery.places' }); expect(fine.status).toBe(201); // no row rules: a builder may
  expect((await O.call('DELETE', `/api/tables/${fine.body.schema}/${fine.body.table}`, { confirm: (await one(`SELECT label FROM tabella.table_meta WHERE schema_name = $1 AND table_name = $2`, [fine.body.schema, fine.body.table])).label })).status).toBe(200);
  await O.call('PUT', `/api/admin/workspaces/${ws.schema}/builders`, { users: [] });
  // A copy made first, a row rule after: the rule waits until the copies are gone, so no copy goes on showing every row.
  const reader = (await one(`SELECT g.rolname FROM pg_roles g WHERE g.rolname = $1`, [PREFIX + 'g_gallery_editor'])).rolname;
  const late = await O.call('PUT', `/api/admin/groups/${reader}/access`, { schema: 'gallery', table: 'paintings', level: 'full', limits: { hidden: [], readonly: [], rowRule: { column: 'status', op: 'is', value: 'Available' } } });
  expect(late.status).toBe(409); expect(JSON.stringify(late.body)).toContain('On show');
  expect((await one(`SELECT relrowsecurity FROM pg_class WHERE oid = 'gallery.paintings'::regclass`)).relrowsecurity).toBe(false); // nothing changed
  check('The copy has rights of its own: a person given it sees its fields without being given the source; only a builder of the workspace can sync into it, and only an administrator can sync a table with row rules');

  // Tidy edges: the source says why it can't lose what the copy shows; deleting the copy leaves the source alone.
  expect((await O.call('POST', `/api/workspaces/${ws.schema}/synced`, { source: copy })).status).toBe(404); // not a copy of a copy
  expect((await O.call('POST', '/api/workspaces/gallery/synced', { source: 'gallery.paintings' })).status).toBe(422); // not into its own workspace
  const made = (await O.call('POST', `/api/workspaces/${ws.schema}/tables`, { label: 'Labels' })).body;
  const shelf = await O.call('POST', `/api/tables/${ws.schema}/${made.table}/fields`, { label: 'Shelf', type: 'text' }); expect(shelf.status).toBe(201);
  const again = (await O.call('POST', '/api/workspaces/gallery/synced', { source: made.key, label: 'Labels here' })); expect(again.status).toBe(201); expect(again.body.fields).toBe(2);
  const refusedField = await O.call('DELETE', `/api/tables/${ws.schema}/${made.table}/fields/shelf`);
  expect(refusedField.status).toBe(409); expect(JSON.stringify(refusedField.body)).toContain('synced copy');
  const refused = await O.call('DELETE', `/api/tables/${ws.schema}/${made.table}`, { confirm: 'Labels' });
  expect(refused.status).toBe(409); expect(JSON.stringify(refused.body)).toContain('Labels here');
  expect((await O.call('DELETE', `/api/tables/${again.body.schema}/${again.body.table}`, { confirm: 'Labels here' })).status).toBe(200);
  expect((await O.call('DELETE', `/api/tables/${ws.schema}/${made.table}`, { confirm: 'Labels' })).status).toBe(200);
  expect((await O.call('DELETE', `/api/tables/${ws.schema}/on_show`, { confirm: 'On show' })).status).toBe(200);
  expect((await one('SELECT count(*)::int n FROM gallery.paintings')).n).toBeGreaterThan(1);
  expect((await one(`SELECT count(*)::int n FROM tabella.table_meta WHERE synced_from IS NOT NULL`)).n).toBe(0);
  expect(errors).toEqual([]);
  check('A table can’t be deleted, or lose a field, from under its copies without saying so; deleting a copy leaves the source untouched');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
