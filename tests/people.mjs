// SPDX-License-Identifier: AGPL-3.0-or-later
// Person fields on the disposable tabella_test database: a field that holds one of the people who can read the table,
// chosen from a list, shown by name; whoever is given a record hears in their bell, whichever way it was assigned
// (the grid, the record panel, the API, plain SQL), unless they assigned it to themselves or can't see the record.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 19, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-people-'));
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
const notes = async role => (await db.query(`SELECT kind, row_id, title, snippet, from_name FROM tabella.notifications WHERE role = $1 ORDER BY id`, [role])).rows;

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const O = await signedIn(olive), A = await signedIn(alice), B = await signedIn(bob);

  // An administrator adds a Person field the ordinary way.
  await db.query(`GRANT ${PREFIX}g_public_editor TO ${pg.escapeIdentifier(olive.role)}`); // so the administrator can open the table
  await O.call('GET', '/api/catalog?fresh=1');
  await O.goto(url + '/#/public/artworks'); await O.reload(); await expect(O.locator('#record-count')).toHaveText('3 records');
  await O.locator('#add-field').click();
  await O.locator('#field-form [name=label]').fill('Owner'); await O.locator('#field-type').selectOption('person');
  await expect(O.locator('#field-note')).toContainText('anyone who can see this table');
  await O.locator('#field-add').click(); await expect(O.locator('#toast')).toContainText('Field “Owner” added');
  expect((await db.query(`SELECT kind FROM tabella.column_meta WHERE schema_name = 'public' AND table_name = 'artworks' AND column_name = 'owner'`)).rows[0].kind).toBe('person');
  expect((await db.query(`SELECT count(*)::int n FROM pg_trigger WHERE tgrelid = 'public.artworks'::regclass AND tgname = 'tabella_history'`)).rows[0].n).toBe(1);
  check('A Person field is an ordinary text column (the person’s email address); adding one switches on the table’s history');

  // Alice gives a record to Bob from the grid: the list offers the people who can read the table, by name.
  await A.goto(url + '/#/public/artworks'); await A.reload(); await expect(A.locator('#record-count')).toHaveText('3 records');
  const cell = A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'A quieter horizon' }).locator('.tabulator-cell[tabulator-field=owner]');
  await cell.dblclick();
  await expect(A.locator('.tabulator-edit-list-item', { hasText: 'Alice Editor' })).toBeVisible(); await expect(A.locator('.tabulator-edit-list-item', { hasText: 'Olive Owner' })).toBeVisible();
  await Promise.all([A.waitForResponse(r => r.url().includes('/api/rows/public/artworks/1') && r.request().method() === 'PATCH'), A.locator('.tabulator-edit-list-item', { hasText: 'Bob Reader' }).click()]);
  await expect(cell.locator('.person-chip')).toHaveText(/BR\s*Bob Reader/);
  expect((await db.query('SELECT owner FROM public.artworks WHERE id = 1')).rows[0].owner).toBe(bob.email.toLowerCase());
  await B.goto(url + '/#/public/artworks'); await B.reload(); await expect(B.locator('#record-count')).toHaveText('3 records');
  await expect(B.locator('#bell-count')).toHaveText('1', { timeout: 10000 });
  await B.locator('#bell').click();
  await expect(B.locator('.bell-item')).toContainText('Alice Editor assigned you A quieter horizon');
  await B.locator('.bell-item').first().click();
  await expect(B.locator('#drawer .person-chip')).toHaveText(/Bob Reader/); // read-only for Bob: shown by name
  await B.keyboard.press('Escape');
  check('Chosen from the grid’s list of people, shown by name, and the person given the record hears at once and opens it from the bell');

  // The record panel, the API-shaped route and plain SQL all count; giving yourself a record tells no one.
  await A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Botanical interval' }).locator('.tabulator-cell').first().click();
  await expect(A.locator('#record-form select[data-col=owner] option')).toHaveText(['—', 'Alice Editor', 'Bob Reader', 'Olive Owner']);
  await A.locator('#record-form select[data-col=owner]').selectOption({ label: 'Alice Editor' });
  await Promise.all([A.waitForResponse(r => r.url().includes('/api/rows/public/artworks/2') && r.request().method() === 'PATCH'), A.locator('#record-form button[type=submit]').click()]);
  await A.keyboard.press('Escape');
  await db.query(`UPDATE public.artworks SET owner = $1 WHERE id = 3`, [bob.email.toLowerCase()]); // plain SQL, nobody signed in
  await expect.poll(async () => (await notes(bob.role)).length, { timeout: 10000 }).toBe(2);
  expect((await notes(bob.role))[1]).toEqual({ kind: 'assigned', row_id: '3', title: 'Window, late afternoon', snippet: 'Owner', from_name: 'Someone' });
  expect(await notes(alice.role)).toEqual([]); // she assigned record 2 to herself
  expect((await A.call('PATCH', '/api/rows/public/artworks/2', { changes: { owner: 'not a person' } })).status).toBe(422);
  expect((await A.call('PATCH', '/api/rows/public/artworks/2', { changes: { owner: null } })).status).toBe(200);
  check('The record panel offers the same people; plain SQL assigns too; assigning to yourself notifies no one; a value that isn’t an address is refused');

  // Filter and group by person; a record Bob can't see (row rule) doesn't reach his bell.
  const rows = await A.call('GET', `/api/rows/public/artworks?filters=${encodeURIComponent(JSON.stringify([{ column: 'owner', op: 'is', value: bob.email.toLowerCase() }]))}`);
  expect(rows.status).toBe(200); expect((rows.body.rows || rows.body).map(r => r.id).sort()).toEqual([1, 3]);
  expect((await O.call('PUT', `/api/admin/groups/${PREFIX}g_public_reader/access`, { schema: 'public', table: 'artworks', level: 'read', limits: { hidden: [], readonly: [], rowRule: { column: 'year', op: 'is', value: '2024' } } })).status).toBe(200);
  expect((await A.call('PATCH', '/api/rows/public/artworks/2', { changes: { owner: bob.email.toLowerCase() } })).status).toBe(200); // the 2025 piece
  expect((await A.call('PATCH', '/api/rows/public/artworks/1', { changes: { owner: alice.email.toLowerCase() } })).status).toBe(200);
  expect((await A.call('PATCH', '/api/rows/public/artworks/1', { changes: { owner: bob.email.toLowerCase() } })).status).toBe(200); // given back: a third notice
  await expect.poll(async () => (await notes(bob.role)).length, { timeout: 10000 }).toBe(3);
  expect((await notes(bob.role)).map(n => n.row_id)).toEqual(['1', '3', '1']);
  check('Records can be filtered by person; a record hidden from someone by a row rule can be assigned to them without telling them about it');

  // A field of several people: ticked in the record panel, shown as names, and only those added are told.
  expect((await O.call('PUT', `/api/admin/groups/${PREFIX}g_public_reader/access`, { schema: 'public', table: 'artworks', level: 'read', limits: { hidden: [], readonly: [], rowRule: null } })).status).toBe(200);
  expect((await O.call('POST', '/api/tables/public/artworks/fields', { label: 'Helpers', type: 'people' })).status).toBe(201);
  expect((await db.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'artworks' AND column_name = 'helpers'`)).rows[0].data_type).toBe('ARRAY');
  await A.reload(); await expect(A.locator('#record-count')).toHaveText('3 records');
  await A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Window, late afternoon' }).locator('.tabulator-cell').first().click();
  const picks = A.locator('#record-form .people-picks[data-col=helpers]');
  await picks.locator('label', { hasText: 'Bob Reader' }).locator('input').check(); await picks.locator('label', { hasText: 'Alice Editor' }).locator('input').check();
  await Promise.all([A.waitForResponse(r => r.url().includes('/api/rows/public/artworks/3') && r.request().method() === 'PATCH'), A.locator('#record-form button[type=submit]').click()]);
  await A.keyboard.press('Escape');
  expect((await db.query('SELECT helpers FROM public.artworks WHERE id = 3')).rows[0].helpers.sort()).toEqual([alice.email, bob.email].map(e => e.toLowerCase()).sort());
  await expect(A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Window, late afternoon' }).locator('.tabulator-cell[tabulator-field=helpers] .person-chip')).toHaveText([/Alice Editor|Bob Reader/, /Alice Editor|Bob Reader/]);
  await expect.poll(async () => (await notes(bob.role)).length, { timeout: 10000 }).toBe(4);
  expect((await notes(bob.role)).at(-1)).toMatchObject({ kind: 'assigned', row_id: '3', snippet: 'Helpers' });
  expect(await notes(alice.role)).toEqual([]); // she added herself
  // Adding Olive later tells Olive only; Bob, already there, isn't told again.
  expect((await A.call('PATCH', '/api/rows/public/artworks/3', { changes: { helpers: [bob.email, alice.email, olive.email] } })).status).toBe(200);
  await expect.poll(async () => (await notes(olive.role)).length, { timeout: 10000 }).toBe(1);
  expect((await notes(bob.role)).length).toBe(4);
  const has = await A.call('GET', `/api/rows/public/artworks?filters=${encodeURIComponent(JSON.stringify([{ column: 'helpers', op: 'has', value: olive.email }]))}`);
  expect(has.body.rows.map(r => r.id)).toEqual([3]);
  expect((await A.call('PATCH', '/api/rows/public/artworks/3', { changes: { helpers: ['nobody'] } })).status).toBe(422);
  expect(errors).toEqual([]);
  check('A People field holds several people: ticked in the record panel, shown by name, filtered with “has”, and only the people a change adds are told; plain text[] underneath');

  // Following a record: Bob follows the horizon from its panel and hears when Alice changes it or comments on it.
  await B.reload(); await expect(B.locator('#record-count')).toHaveText('3 records');
  await B.locator('#grid .tabulator-table .tabulator-row', { hasText: 'A quieter horizon' }).locator('.tabulator-cell').first().click();
  await expect(B.locator('#follow-toggle')).toHaveText('Follow');
  await Promise.all([B.waitForResponse(r => r.url().includes('/api/follow/public/artworks/1') && r.request().method() === 'PUT'), B.locator('#follow-toggle').click()]);
  await expect(B.locator('#follow-toggle')).toHaveText('✓ Following'); await B.keyboard.press('Escape');
  expect((await db.query('SELECT role::text, row_id FROM tabella.follows')).rows).toEqual([{ role: bob.role, row_id: '1' }]);
  await db.query(`UPDATE tabella.notifications SET read_at = now() WHERE role = $1`, [bob.role]);
  const unread = async () => (await db.query(`SELECT kind, snippet, from_name FROM tabella.notifications WHERE role = $1 AND read_at IS NULL ORDER BY id`, [bob.role])).rows;
  expect((await A.call('PATCH', '/api/rows/public/artworks/1', { changes: { notes: 'Reframed' } })).status).toBe(200);
  await expect.poll(unread, { timeout: 10000 }).toEqual([{ kind: 'changed', snippet: 'Notes', from_name: 'Alice Editor' }]);
  expect((await A.call('PATCH', '/api/rows/public/artworks/1', { changes: { price: '2600', notes: 'Reframed in oak' } })).status).toBe(200);
  await expect.poll(unread, { timeout: 10000 }).toEqual([{ kind: 'changed', snippet: 'Notes, Price', from_name: 'Alice Editor' }]); // one line, brought up to date
  expect((await A.call('PATCH', '/api/rows/public/artworks/2', { changes: { notes: 'Not followed' } })).status).toBe(200);
  expect((await A.call('POST', '/api/comments/public/artworks/1', { body: 'New frame is on.' })).status).toBe(201);
  await expect.poll(async () => (await unread()).map(n => n.kind), { timeout: 10000 }).toEqual(['changed', 'reply']);
  await expect(B.locator('#bell-count')).toHaveText('2');
  await B.locator('#bell').click(); await expect(B.locator('.bell-item').first()).toContainText('Alice Editor replied on A quieter horizon'); await expect(B.locator('.bell-item').nth(1)).toContainText('Alice Editor changed A quieter horizon');
  // Only your own follows; unfollowing stops it.
  await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(bob.role)}`);
  const forged = await db.query(`INSERT INTO tabella.follows (role, schema_name, table_name, row_id) VALUES ('${alice.role}', 'public', 'artworks', '2')`).catch(e => e.code); await db.query('ROLLBACK');
  expect(forged).toBe('42501');
  expect((await B.call('PUT', '/api/follow/gallery/paintings/10')).status).toBe(404);
  expect((await B.call('DELETE', '/api/follow/public/artworks/1')).body).toEqual({ following: false });
  expect((await A.call('PATCH', '/api/rows/public/artworks/1', { changes: { notes: 'After unfollow' } })).status).toBe(200);
  await new Promise(r => setTimeout(r, 1200));
  expect((await unread()).filter(n => n.kind === 'changed').map(n => n.snippet)).toEqual(['Notes, Price']);
  expect(errors).toEqual([]);
  check('Following a record: a button in its panel; changes by others arrive as one up-to-date line naming the fields, comments arrive too, and unfollowing stops both');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
