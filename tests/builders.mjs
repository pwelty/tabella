// SPDX-License-Identifier: AGPL-3.0-or-later
// Builders on the disposable tabella_test database: an administrator makes someone a builder of one workspace; that
// person can then make tables and add, change and delete fields there, and nowhere else; workspaces themselves stay
// with administrators; taking the right away stops it at once.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 20, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-builders-'));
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

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const O = await signedIn(olive), A = await signedIn(alice), B = await signedIn(bob);
  const ids = Object.fromEntries((await db.query(`SELECT id, email FROM tabella_auth."user"`)).rows.map(r => [r.email, r.id]));

  // The administrator makes a workspace with Alice and Bob as members. Neither can build yet.
  const ws = await O.call('POST', '/api/workspaces', { label: 'Studio' }); expect(ws.status).toBe(201);
  const schema = ws.body.schema;
  expect((await O.call('PUT', `/api/admin/workspaces/${schema}/members`, { users: [ids[olive.email], ids[alice.email], ids[bob.email]] })).status).toBe(200);
  expect((await A.call('POST', `/api/workspaces/${schema}/tables`, { label: 'Jobs' })).status).toBe(403);
  await A.goto(url + `/#/${schema}`); await A.reload();
  await expect(A.locator('#grid .empty-state')).toContainText('An administrator can add tables here'); await expect(A.locator('#first-table')).toHaveCount(0);
  check('A member who isn’t a builder sees no building tools and is refused by the server');

  // Olive makes Alice a builder from the Workspaces screen.
  await O.goto(url + '/admin/workspaces');
  const row = O.locator(`tr[data-workspace="${schema}"]`);
  await row.locator('summary').click(); await row.locator('[data-click=ws-builders]').click();
  await expect(O.locator('#members-title')).toHaveText('Builders of Studio');
  await O.locator('#members-dialog label', { hasText: 'Alice Editor' }).locator('input').check();
  await Promise.all([O.waitForResponse(r => r.url().endsWith('/builders') && r.request().method() === 'PUT'), O.locator('#members-save').click()]);
  await expect(O.locator(`tr[data-workspace="${schema}"]`)).toContainText('Builders: Alice Editor');
  expect((await db.query(`SELECT pg_has_role($1, $2, 'MEMBER') AS yes`, [alice.role, `${PREFIX}b_${schema}`])).rows[0].yes).toBe(true); // an ordinary PostgreSQL role
  expect((await db.query(`SELECT count(*)::int n FROM tabella.admin_log WHERE action = 'Changed a workspace’s builders'`)).rows[0].n).toBe(1);
  check('An administrator names a workspace’s builders on the Workspaces screen; it is membership of a PostgreSQL role, and it is logged');

  // Alice builds: a table from the empty workspace, a field from the grid, a rename, a type change, a delete.
  await A.reload(); A.once('dialog', d => d.accept('Jobs')); await A.locator('#first-table').click();
  await expect(A.locator('#page-title')).toContainText('Jobs');
  await A.locator('#add-field').click();
  await A.locator('#field-form [name=label]').fill('Stage'); await A.locator('#field-type').selectOption('single_select');
  await A.locator('#field-form [name=options]').fill('Quoted\nBooked'); await A.locator('#field-add').click();
  await expect(A.locator('#toast')).toContainText('Field “Stage” added');
  const table = Object.keys((await A.call('GET', '/api/catalog?fresh=1')).body.tables).find(k => k.startsWith(schema + '.')).split('.')[1];
  expect((await A.call('POST', `/api/tables/${schema}/${table}/fields`, { label: 'Fee', type: 'text' })).status).toBe(201);
  expect((await A.call('PATCH', `/api/tables/${schema}/${table}/fields/fee`, { type: 'currency' })).status).toBe(200);
  expect((await A.call('PATCH', `/api/tables/${schema}/${table}/fields/fee`, { label: 'Price' })).status).toBe(200);
  expect((await A.call('DELETE', `/api/tables/${schema}/${table}/fields/fee`)).status).toBe(200);
  expect((await A.call('PATCH', `/api/tables/${schema}/${table}`, { label: 'Commissions' })).status).toBe(200);
  expect((await db.query(`SELECT string_agg(column_name, ',' ORDER BY ordinal_position) AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [schema, table])).rows[0].c).toMatch(/stage/);
  check('A builder makes a table and adds, retypes, renames and deletes fields in their workspace, in the app');

  // Only there, and only tables and fields. Bob, a member, still can't.
  expect((await A.call('POST', '/api/tables/public/artworks/fields', { label: 'Sneaky', type: 'text' })).status).toBe(403);
  expect((await A.call('POST', '/api/workspaces/gallery/tables', { label: 'Sneaky' })).status).toBe(403);
  expect((await A.call('POST', `/api/tables/${schema}/${table}/fields`, { label: 'Art', type: 'link', target: 'public.artworks' })).status).toBe(403); // a link would change the other workspace's table
  expect((await A.call('POST', '/api/workspaces', { label: 'Mine' })).status).toBe(403);
  expect((await A.call('PATCH', `/api/workspaces/${schema}`, { label: 'Renamed' })).status).toBe(403);
  expect((await A.call('DELETE', `/api/workspaces/${schema}`, { confirm: 'Studio' })).status).toBe(403);
  expect((await A.call('PUT', `/api/admin/workspaces/${schema}/builders`, { users: [ids[bob.email]] })).status).toBe(403);
  expect((await B.call('POST', `/api/tables/${schema}/${table}/fields`, { label: 'Nope', type: 'text' })).status).toBe(403);
  await B.goto(url + `/#/${schema}/${table}`); await B.reload(); await expect(B.locator('#page-title')).toContainText('Commissions'); await expect(B.locator('#add-field')).toBeHidden();
  check('A builder can’t build in other workspaces, link into one, or make, rename or delete workspaces or name builders; other members can’t build');

  // Taken away: at once. And deleting the workspace removes its builders role.
  expect((await O.call('PUT', `/api/admin/workspaces/${schema}/builders`, { users: [] })).status).toBe(200);
  expect((await A.call('POST', `/api/tables/${schema}/${table}/fields`, { label: 'Late', type: 'text' })).status).toBe(403);
  expect((await O.call('PUT', `/api/admin/workspaces/${schema}/builders`, { users: [ids[alice.email]] })).status).toBe(200);
  expect((await O.call('DELETE', `/api/workspaces/${schema}`, { confirm: 'Studio' })).status).toBe(200);
  expect((await db.query(`SELECT count(*)::int n FROM pg_roles WHERE rolname = $1`, [`${PREFIX}b_${schema}`])).rows[0].n).toBe(0);
  expect(errors).toEqual([]);
  check('Removing someone from the builders stops them at once; deleting a workspace removes its builders role');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
