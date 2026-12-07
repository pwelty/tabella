// SPDX-License-Identifier: AGPL-3.0-or-later
// An idea list (podcast topics, say) on the disposable tabella_test database: votes fields (one per person, taken
// back, who voted, sort, filter, summary, formulas, agents' rights left to PostgreSQL) and dragging records into the
// table's own order, for two people at once. Also: the AI settings tables are closed to ordinary accounts.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const port = Number(process.env.TEST_PORT || 4319) + 36, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive, alice, bob } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-ideas-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
const person = async who => {
  const p = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(who.email); await p.locator('[name=password]').fill(who.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  const raw = (method, u, data) => p.request[method](url + u, { headers: { Origin: url }, data });
  return { p, raw, api: async (method, u, data) => { const r = await raw(method, u, data); if (r.status() >= 400) throw new Error(`${method} ${u} ${r.status()} ${await r.text()}`); return r.json(); } };
};
let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const O = await person(olive), { p, api } = O;
  const s = (await api('post', '/api/workspaces', { label: 'Podcast' })).schema, t = (await api('post', `/api/workspaces/${s}/tables`, { label: 'Ideas' })).table, full = `${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)}`;
  // Alice may change the table; Bob may only read it.
  await db.query(`GRANT USAGE ON SCHEMA ${pg.escapeIdentifier(s)} TO ${alice.role}, ${bob.role}; GRANT SELECT, INSERT, UPDATE, DELETE ON ${full} TO ${alice.role}; GRANT SELECT ON ${full} TO ${bob.role}`);
  const ids = {}; for (const name of ['One', 'Two', 'Three', 'Four']) { const r = await api('post', `/api/rows/${s}/${t}`, { values: { name } }); ids[name] = r.id; }
  await p.goto(`${url}/#/${s}/${t}`); await p.reload(); await expect(p.locator('#record-count')).toHaveText('4 records');

  // ---- votes ----
  await p.locator('#add-field').click(); await p.locator('#field-form [name=label]').fill('Votes'); await p.locator('#field-type').selectOption('votes'); await p.locator('#field-add').click();
  await expect(p.locator('#toast')).toContainText('Field “Votes” added');
  const col = (await one(`SELECT column_name FROM tabella.column_meta WHERE schema_name = $1 AND kind = 'votes'`, [s])).column_name;
  const btn = (pg_, name) => pg_.locator('#grid .tabulator-row', { hasText: name }).locator('[data-vote]');
  await btn(p, 'Two').click(); await expect(btn(p, 'Two')).toHaveText(/1/); await expect(btn(p, 'Two')).toHaveClass(/is-mine/); await expect(p.locator('#drawer')).toBeHidden();
  const A = await person(alice), B = await person(bob);
  const voteUrl = name => `/api/votes/${s}/${t}/${ids[name]}/${encodeURIComponent(col)}`;
  await A.api('put', voteUrl('Two')); await A.api('put', voteUrl('Two')); // twice is still once
  await expect(btn(p, 'Two')).toHaveText(/2/); // live, on Olive's page
  const seen = await B.api('put', voteUrl('Three')); // reading is enough to vote
  expect([seen[col], seen['voted:' + col], seen['voters:' + col]]).toEqual([1, true, ['Bob Reader']]);
  expect((await one('SELECT count(*)::int n FROM tabella.votes')).n).toBe(3);
  await btn(p, 'Two').click(); await expect(btn(p, 'Two')).not.toHaveClass(/is-mine/); await expect(btn(p, 'Two')).toHaveText(/1/);
  await p.locator('#grid .tabulator-row', { hasText: 'Two' }).locator('.row-open').click();
  await expect(p.locator('#record-form .voters')).toHaveText('Alice Editor'); await p.locator('#record-form [data-vote]').click();
  await expect(p.locator('#record-form .voters')).toHaveText('Alice Editor, Olive Owner'); await p.keyboard.press('Escape');
  check('A votes field takes one vote per person, from anyone who can see the record; it shows how many and who, lives on other pages, and can be taken back');

  const rows = async q => (await api('get', `/api/rows/${s}/${t}?${new URLSearchParams(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, JSON.stringify(v)])))}`)).rows.map(r => r.name);
  expect((await rows({ sort: [{ column: col, dir: 'desc' }] })).slice(0, 2)).toEqual(['Two', 'Three']);
  expect(await rows({ filters: [{ column: col, op: 'gt', value: '1' }] })).toEqual(['Two']);
  expect(Number((await api('get', `/api/summary/${s}/${t}?calcs=${encodeURIComponent(JSON.stringify({ [col]: 'sum' }))}`))[col])).toBe(3);
  await api('post', `/api/tables/${s}/${t}/fields`, { label: 'Double', type: 'formula', formula: '{Votes} * 2' });
  expect(Number(Object.entries((await api('get', `/api/rows/${s}/${t}/${ids.Two}`))).find(([k]) => /double/.test(k))[1])).toBe(4);
  // PostgreSQL holds the rule, not the page: nobody can vote as someone else or remove another's vote.
  const as = async (role, sql, a) => { await db.query('BEGIN'); try { await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(role)}`); return (await db.query(sql, a)).rowCount; } catch (e) { return e.code; } finally { await db.query('ROLLBACK'); } };
  expect(await as(bob.role, `INSERT INTO tabella.votes (schema_name, table_name, column_name, row_id, voter_name, role) VALUES ($1, $2, $3, '1', 'x', $4)`, [s, t, col, alice.role])).toBe('42501');
  expect(await as(bob.role, `DELETE FROM tabella.votes WHERE role = $1`, [alice.role])).toBe(0);
  expect(await as(bob.role, 'SELECT * FROM tabella.ai_settings')).toBe('42501'); expect(await as(bob.role, 'SELECT * FROM tabella.ai_calls')).toBe('42501');
  check('Votes sort, filter, add up and work in formulas; PostgreSQL refuses voting as someone else; the AI settings are closed to ordinary accounts');

  // ---- the table's own order ----
  await p.goto(`${url}/#/${s}/${t}`); await p.reload(); await expect(p.locator('#record-count')).toHaveText('4 records');
  const names = pg_ => pg_.locator('#grid .tabulator-table .tabulator-cell[tabulator-field=name]').allTextContents();
  await A.p.goto(`${url}/#/${s}/${t}`); await A.p.reload(); await expect(A.p.locator('#record-count')).toHaveText('4 records');
  const changes = (await one('SELECT count(*)::int n FROM tabella.changes')).n;
  const drag = async (from, to, below) => { const h = n => p.locator('#grid .tabulator-row', { hasText: n }).locator('.row-open'); const a = await h(from).boundingBox(), b = await h(to).boundingBox();
    await p.mouse.move(a.x + a.width / 2, a.y + a.height / 2); await p.mouse.down(); await p.waitForTimeout(250); await p.mouse.move(b.x + b.width / 2, b.y + (below ? b.height * .85 : b.height * .15), { steps: 12 }); await p.waitForTimeout(80); await p.mouse.up(); };
  await drag('Four', 'One', false); await expect.poll(() => names(p)).toEqual(['Four', 'One', 'Two', 'Three']);
  await expect.poll(() => rows({})).toEqual(['Four', 'One', 'Two', 'Three']);
  await expect.poll(() => names(A.p)).toEqual(['Four', 'One', 'Two', 'Three']); // someone else's open page follows
  await expect(p.locator('#drawer')).toBeHidden(); // a drag doesn't open the record
  await drag('One', 'Three', true); await expect.poll(() => rows({})).toEqual(['Four', 'Two', 'Three', 'One']);
  await p.reload(); await expect.poll(() => names(p)).toEqual(['Four', 'Two', 'Three', 'One']);
  expect((await one('SELECT count(*)::int n FROM tabella.changes')).n).toBe(changes); // an order is not a change to the data
  ids.Five = (await api('post', `/api/rows/${s}/${t}`, { values: { name: 'Five' } })).id; expect(await rows({})).toEqual(['Four', 'Two', 'Three', 'One', 'Five']); // new ones at the end
  for (let i = 0; i < 12; i++) await A.api('put', `/api/order/${s}/${t}/${i % 2 ? ids.One : ids.Five}`, { after: ids.Four }); // always room between two
  expect(await rows({})).toEqual(['Four', 'One', 'Five', 'Two', 'Three']);
  const no = await B.raw('put', `/api/order/${s}/${t}/${ids.One}`, { before: ids.Four }); expect(no.status()).toBe(403);
  expect(await as(bob.role, 'UPDATE tabella.row_order SET position = 0')).toBe(0);
  await p.reload(); await p.locator('#grid .tabulator-row', { hasText: 'Four' }).locator('.row-open').click(); await expect(p.locator('#record-form')).toBeVisible(); await p.keyboard.press('Escape'); // a click still opens
  await p.locator('.tabulator-col[tabulator-field=name] .tabulator-col-title').click(); await expect(p.locator('.can-drag')).toHaveCount(0); // sorted: nothing to drag
  check('Dragging a record by its number keeps the table in that order for everyone, without touching its data or history; not for readers, not while sorted');

  await api('delete', `/api/rows/${s}/${t}/${ids.Two}`); await expect.poll(async () => (await one(`SELECT (SELECT count(*)::int FROM tabella.votes WHERE row_id = $1) + (SELECT count(*)::int FROM tabella.row_order WHERE row_id = $1) AS n`, [String(ids.Two)])).n).toBe(0);
  await api('delete', `/api/tables/${s}/${t}/fields/${encodeURIComponent(col)}`); expect((await one('SELECT count(*)::int n FROM tabella.votes')).n).toBe(0);
  expect((await api('get', `/api/rows/${s}/${t}`)).rows.length).toBe(4); // a formula on the field that went shows nothing, the table still opens
  expect(errors).toEqual([]);
  check('Votes and places go with the record, and votes with their field');
} catch (e) { failure = e; console.error(e); console.error('ERRS', JSON.stringify(errors)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
