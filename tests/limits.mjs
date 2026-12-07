// SPDX-License-Identifier: AGPL-3.0-or-later
// Field and row limits per group, enforced by PostgreSQL: hidden fields (no column SELECT), read-only fields (no column
// UPDATE) and row rules (row-level security policies), set from Groups & access and checked in the app, the API and
// direct SQL as the person's own role. Runs on the disposable tabella_test database.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX, AUTHENTICATOR } from './testdb.mjs';
import { migrate } from '../scripts/migrate.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 7, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-limits-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);

async function session(a) {
  const r = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: a.email, password: a.password }) });
  if (!r.ok) throw new Error('sign-in failed for ' + a.email + ': ' + await r.text());
  const cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  return async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
}
// Direct SQL as the account's own role, the way PostgreSQL would treat any other client acting for them.
async function asRole(role, sql) {
  try { await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(role)}`); return { rows: (await db.query(sql)).rows }; }
  catch (e) { return { error: e.code }; }
  finally { await db.query('ROLLBACK'); }
}

let failure;
try {
  for (let i = 0; i < 100 && !/listening|http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const O = await session(olive), A = await session(alice), B = await session(bob);
  const access = (group, schema, table, level, limits) => O('PUT', `/api/admin/groups/${PREFIX}g_${group}/access`, { schema, table, level, limits });

  // 1. Hidden field: Bob's group reads artworks without price.
  expect((await B('GET', '/api/rows/public/artworks')).body.rows[0]).toHaveProperty('price');
  expect((await access('public_reader', 'public', 'artworks', 'read', { hidden: ['price'], readonly: [], rowRule: null })).status).toBe(200);
  const bRows = (await B('GET', '/api/rows/public/artworks')).body;
  expect(bRows.rows.length).toBe(3); expect(bRows.rows[0]).not.toHaveProperty('price'); expect(bRows.rows[0]).toHaveProperty('title');
  expect((await B('GET', '/api/catalog?fresh=1')).body.tables['public.artworks'].columns.map(c => c.name)).not.toContain('price');
  expect((await asRole(bob.role, 'SELECT price FROM public.artworks')).error).toBe('42501');
  expect((await asRole(bob.role, 'SELECT title FROM public.artworks')).rows.length).toBe(3);
  // Alice (another group) still sees price: limits belong to the group.
  expect((await A('GET', '/api/rows/public/artworks')).body.rows[0]).toHaveProperty('price');
  check('Hidden field: gone from the grid, the catalog and the API for that group; PostgreSQL refuses it in direct SQL; other groups unaffected');

  // 2. Read-only field: Alice's gallery group may change paintings but not status.
  expect((await access('gallery_editor', 'gallery', 'paintings', 'full', { hidden: [], readonly: ['status'], rowRule: null })).status).toBe(200);
  const cat = (await A('GET', '/api/catalog?fresh=1')).body.tables['gallery.paintings'];
  expect(cat.columns.find(c => c.name === 'status').editable).toBe(false);
  expect(cat.columns.find(c => c.name === 'title').editable).toBe(true);
  expect((await A('PATCH', '/api/rows/gallery/paintings/10', { changes: { status: 'Sold' } })).status).toBeGreaterThanOrEqual(400);
  expect((await A('PATCH', '/api/rows/gallery/paintings/10', { changes: { title: 'Heron at dawn' } })).status).toBe(200);
  expect((await asRole(alice.role, `UPDATE gallery.paintings SET status = 'Sold' WHERE id = 10`)).error).toBe('42501');
  expect((await A('POST', '/api/rows/gallery/paintings', { values: { title: 'New one' } })).status).toBe(201);
  expect((await db.query(`SELECT status FROM gallery.paintings WHERE id = 10`)).rows[0].status).toBe('Available');
  check('Read-only field: shown locked, refused by the API and by PostgreSQL; other fields and adding records still work');

  // 3. Row rule: Alice's gallery group sees only available paintings and cannot move one out of the rule.
  expect((await access('gallery_editor', 'gallery', 'paintings', 'full', { hidden: [], readonly: [], rowRule: { column: 'status', op: 'is', value: 'Available' } })).status).toBe(200);
  const aRows = (await A('GET', '/api/rows/gallery/paintings')).body;
  expect(aRows.rows.map(r => r.status)).toEqual(['Available']); expect(aRows.total).toBe(1);
  expect((await A('GET', '/api/rows/gallery/paintings/11')).status).toBe(404);
  expect((await A('PATCH', '/api/rows/gallery/paintings/10', { changes: { status: 'Sold' } })).status).toBe(403);
  expect((await asRole(alice.role, 'SELECT count(*)::int n FROM gallery.paintings')).rows[0].n).toBe(1);
  expect((await db.query(`SELECT count(*)::int n FROM gallery.paintings`)).rows[0].n).toBe(4); // the owner sees everything
  expect((await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'gallery.paintings'::regclass`)).rows[0].relrowsecurity).toBe(true);
  check('Row rule: other rows invisible in the grid, the record view and direct SQL; a change that would leave the rule is refused by PostgreSQL');

  // 4. A bad rule changes nothing; clearing limits restores the plain grant and turns row security off.
  expect((await access('gallery_editor', 'gallery', 'paintings', 'full', { rowRule: { column: 'nope', op: 'is', value: 'x' } })).status).toBe(422);
  expect((await A('GET', '/api/rows/gallery/paintings')).body.total).toBe(1);
  expect((await access('gallery_editor', 'gallery', 'paintings', 'full', { hidden: [], readonly: [], rowRule: null })).status).toBe(200);
  expect((await A('GET', '/api/rows/gallery/paintings')).body.total).toBe(4);
  expect((await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'gallery.paintings'::regclass`)).rows[0].relrowsecurity).toBe(false);
  expect((await db.query(`SELECT count(*)::int n FROM tabella.access_limits WHERE schema_name = 'gallery'`)).rows[0].n).toBe(0);
  check('A bad rule is refused with nothing changed; clearing limits gives back every row and switches row security off');

  // 5. The Groups screen: open limits under a table, hide a field, save; the button says what is limited.
  const browser = await chromium.launch(); const errors = [];
  const p = await (await browser.newContext()).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(olive.email); await p.locator('[name=password]').fill(olive.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]);
  await p.waitForURL(url + '/');
  await p.goto(`${url}/admin/groups/${PREFIX}g_public_reader`);
  const btn = p.locator('tr[data-row="public.artworks"] [data-limits]');
  await expect(btn).toHaveText('1 field limit');
  await btn.click();
  await expect(p.locator('.limits-row select[name="f:price"]')).toHaveValue('hidden');
  await p.locator('.limits-row select[name="f:notes"]').selectOption('hidden');
  await p.locator('.limits-row input[value=rule]').check();
  await p.locator('.limits-row select[name=rule_column]').selectOption('year');
  await p.locator('.limits-row select[name=rule_op]').selectOption('is');
  await p.locator('.limits-row input[name=rule_value]').fill('2024');
  await Promise.all([p.waitForResponse(r => r.url().includes('/access') && r.status() === 200), p.locator('.limits-row button[type=submit]').click()]);
  await expect(btn).toHaveText('2 field limits · some rows');
  const b2 = (await B('GET', '/api/rows/public/artworks')).body;
  expect(b2.rows.map(r => r.title)).toEqual(['A quieter horizon']); expect(b2.rows[0]).not.toHaveProperty('notes');
  expect(errors).toEqual([]);
  await browser.close();
  check('Groups screen: limits open under the table, save as one change, and the button sums them up; the reader sees the result at once');

  // 6. Shared views and field limits: Bob (price and notes hidden) sees a view without the parts about those fields,
  //    and his own changes to the view don't erase them for everyone else. Live events don't name hidden rows.
  const vid = (await db.query(`INSERT INTO tabella.views (schema_name, table_name, name, type, position, config) VALUES ('public', 'artworks', 'Pricey', 'grid', 5, $1) RETURNING id`,
    [{ filters: [{ column: 'price', op: 'gt', value: '1000' }, { column: 'title', op: 'contains', value: 'a' }], sort: [{ column: 'price', dir: 'desc' }], hidden: ['price', 'year'], order: ['price', 'title'], widths: { price: 90, title: 200 }, match: 'and' }])).rows[0].id;
  const seen = (await B('GET', '/api/views/public/artworks')).body.find(v => v.id === vid).config;
  expect(JSON.stringify(seen)).not.toContain('price'); expect(seen.filters).toEqual([{ column: 'title', op: 'contains', value: 'a' }]); expect(seen.hidden).toEqual(['year']);
  expect((await B('PATCH', `/api/views/${vid}`, { config: { filters: [], hidden: [], order: ['title'], widths: { title: 240 }, sort: [] } })).status).toBe(200);
  const kept = (await db.query('SELECT config FROM tabella.views WHERE id = $1', [vid])).rows[0].config;
  expect(kept.filters).toEqual([{ column: 'price', op: 'gt', value: '1000' }]); expect(kept.sort).toEqual([{ column: 'price', dir: 'desc' }]);
  expect(kept.hidden).toEqual(['price']); expect(kept.order).toEqual(['title', 'price']); expect(kept.widths).toEqual({ price: 90, title: 240 });
  check('A shared view shows each person only the parts about fields they can read, and their changes keep the rest intact');

  // 7. Live events for a table with a row rule say only that the table changed, never which record.
  expect((await O('PUT', '/api/admin/history', { schema: 'public', on: true })).status).toBe(200);
  const sign = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: bob.email, password: bob.password }) });
  const cookie = sign.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const ac = new AbortController(), stream = await fetch(url + '/api/events', { headers: { Cookie: cookie }, signal: ac.signal });
  const reader = stream.body.getReader(); let text = '';
  const until = async re => { for (let i = 0; i < 80 && !re.test(text); i++) { const r = await Promise.race([reader.read(), new Promise(res => setTimeout(() => res({ timeout: true }), 250))]); if (r.value) text += Buffer.from(r.value).toString(); } return re.test(text); };
  expect(await until(/event: ready/)).toBe(true);
  await db.query(`UPDATE public.artworks SET notes = 'changed out of his sight' WHERE year = 2025`); // a row Bob's rule hides
  expect(await until(/event: change/)).toBe(true); ac.abort();
  const event = JSON.parse(text.split('event: change')[1].match(/data: (.*)/)[1]);
  expect(event).toEqual({ table: 'public.artworks', via: 'public.artworks' });
  check('Live updates for a table with row rules carry no record id, operation or source');


  // 8. The companion view of lookups (<table>__lookups) follows the reader's own rights, not its owner's.
  const ws = (await O('POST', '/api/workspaces', { label: 'Leads' })).body, W = ws.schema;
  const people = (await O('POST', `/api/workspaces/${W}/tables`, { label: 'People' })).body.table, notes = (await O('POST', `/api/workspaces/${W}/tables`, { label: 'Notes' })).body.table;
  await O('POST', `/api/tables/${W}/${people}/fields`, { label: 'Secret', type: 'text' });
  await O('POST', `/api/tables/${W}/${people}/fields`, { label: 'Notes', type: 'link', target: `${W}.${notes}` });
  const link = (await O('GET', '/api/catalog?fresh=1')).body.tables[`${W}.${people}`].columns.find(c => c.kind === 'link').name;
  expect((await O('POST', `/api/tables/${W}/${people}/fields`, { label: 'Note count', type: 'count', calc: { link } })).status).toBe(201);
  for (const name of ['Mine', 'Not mine']) await O('POST', `/api/rows/${W}/${people}`, { values: { name, secret: 'shh ' + name } });
  const aliceId = (await db.query(`SELECT id FROM tabella_auth."user" WHERE email = $1`, [alice.email])).rows[0].id;
  expect((await O('PUT', `/api/admin/workspaces/${W}/members`, { users: [aliceId] })).status).toBe(200);
  const members = (await db.query(`SELECT members_group FROM tabella.workspace_meta WHERE schema_name = $1`, [W])).rows[0].members_group;
  expect((await O('PUT', `/api/admin/groups/${members}/access`, { schema: W, table: people, level: 'full', limits: { hidden: ['secret'], readonly: [], rowRule: { column: 'name', op: 'is', value: 'Mine' } } })).status).toBe(200);
  await A('GET', '/api/catalog?fresh=1');
  expect((await A('GET', `/api/rows/${W}/${people}`)).body.rows.map(r => r.name)).toEqual(['Mine']);
  const view = `${people}__lookups`;
  expect((await A('GET', `/api/rows/${W}/${view}`)).status).toBe(404); // not a table of its own in the app or the API
  const sql = await asRole(alice.role, `SELECT name FROM ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(view)} ORDER BY name`);
  expect(sql.error || sql.rows.map(r => r.name)).not.toEqual(['Mine', 'Not mine']); // never every row
  expect((await asRole(alice.role, `SELECT secret FROM ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(view)}`)).error).toBe('42501'); // nor the hidden field
  expect((await asRole(alice.role, `UPDATE ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(view)} SET name = 'x'`)).error).toBe('42501'); // nor a way to write
  // A view made before this release (the owner's rights, writable by members) is put right by the migration.
  const qv = `${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(view)}`;
  await db.query(`ALTER VIEW ${qv} RESET (security_invoker); GRANT INSERT, UPDATE, DELETE ON ${qv} TO ${pg.escapeIdentifier(members)}`);
  expect((await asRole(alice.role, `SELECT count(*)::int n FROM ${qv}`)).rows[0].n).toBe(2); // the old hole, back for a moment
  await migrate(urls.admin, AUTHENTICATOR);
  expect((await db.query(`SELECT reloptions FROM pg_class WHERE oid = $1::regclass`, [qv])).rows[0].reloptions).toEqual(['security_invoker=true']);
  expect((await asRole(alice.role, `SELECT count(*)::int n FROM ${qv}`)).rows?.[0]?.n ?? 'refused').not.toBe(2);
  expect((await db.query(`SELECT count(*)::int n FROM information_schema.role_table_grants WHERE table_schema = $1 AND table_name = $2 AND privilege_type <> 'SELECT' AND grantee <> current_user`, [W, view])).rows[0].n).toBe(0);
  check('The lookups view of a table follows the reader’s own row rules and hidden fields in plain SQL, and is no door in the app or the API');

  // 9. The history (whole old and new rows) is the server's: closed to people in plain SQL; a record outside a row
  // rule can't be brought back (or seen) through undo.
  expect((await asRole(alice.role, 'SELECT count(*) FROM tabella.changes')).error).toBe('42501');
  const notMine = (await db.query(`SELECT id FROM ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(people)} WHERE name = 'Not mine'`)).rows[0].id;
  await db.query(`DELETE FROM ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(people)} WHERE id = $1`, [notMine]); // as the owner: the rule hides it from Olive too
  const gone = (await db.query(`SELECT id FROM tabella.changes WHERE schema_name = $1 AND table_name = $2 AND op = 'DELETE' AND row_id = $3`, [W, people, String(notMine)])).rows[0].id;
  const back = await A('POST', `/api/history/${gone}/restore`);
  expect(back.status).toBe(404); expect(JSON.stringify(back.body)).not.toContain('shh');
  expect((await db.query(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(W)}.${pg.escapeIdentifier(people)} WHERE id = $1`, [notMine])).rows[0].n).toBe(0);
  check('The history of changes is closed to people in plain SQL, and undo can’t bring back or show a record outside their row rule');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-3000)); }
finally { server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
