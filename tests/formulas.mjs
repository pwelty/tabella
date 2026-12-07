// SPDX-License-Identifier: AGPL-3.0-or-later
// Formulas over linked records on the disposable tabella_test database: a formula may use rollup, count and lookup
// fields and other formulas; it is worked out when read, can be filtered and sorted, shows in the plain-SQL view,
// and shows nothing (rather than breaking the table) when a field it used is deleted.
import { expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 24, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-formulas-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
let cookie = '';
const call = async (method, p, body) => { const r = await fetch(url + p, { method, headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const ok = async (method, p, body) => { const r = await call(method, p, body); if (r.status >= 300) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const signIn = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: olive.email, password: olive.password }) });
  cookie = signIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  // A small shop: orders linked to items, with a rollup, a count and a lookup on orders.
  const { schema } = await ok('POST', '/api/workspaces', { label: 'Shop' });
  const orders = (await ok('POST', `/api/workspaces/${schema}/tables`, { label: 'Orders' })).key.split('.')[1];
  const items = (await ok('POST', `/api/workspaces/${schema}/tables`, { label: 'Items' })).key.split('.')[1];
  const field = (table, body) => ok('POST', `/api/tables/${schema}/${table}/fields`, body);
  const table = async name => (await ok('GET', '/api/catalog?fresh=1')).tables[`${schema}.${name}`];
  const col = async (name, label) => (await table(name)).columns.find(c => c.label === label).name;
  await field(items, { label: 'Price', type: 'number' });
  await field(orders, { label: 'Discount', type: 'number' });
  await field(orders, { label: 'Things', type: 'link', target: `${schema}.${items}` });
  const link = await col(orders, 'Things'), price = await col(items, 'Price'), itemName = (await table(items)).displayColumn;
  await field(orders, { label: 'Total', type: 'rollup', calc: { link, field: price, fn: 'sum' } });
  await field(orders, { label: 'How many', type: 'count', calc: { link } });
  await field(orders, { label: 'Item names', type: 'lookup', calc: { link, field: itemName } });
  const stored = await field(orders, { label: 'Half off', type: 'formula', formula: '{Discount} / 2' });
  expect(stored.live).toBeUndefined(); // an ordinary formula is still a real, stored column
  expect((await db.query(`SELECT is_generated FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`, [schema, orders, stored.column])).rows[0].is_generated).toBe('ALWAYS');

  // Formulas that use them.
  const due = await field(orders, { label: 'Due', type: 'formula', formula: '{Total} - COALESCE({Discount}, 0)' });
  const summary = await field(orders, { label: 'Summary', type: 'formula', formula: '{Item names} & " (" & {How many} & ")"' });
  const twice = await field(orders, { label: 'Discount again', type: 'formula', formula: '{Half off} * 2' });
  const big = await field(orders, { label: 'Big order', type: 'formula', formula: 'IF({Total} > 100, "big", "small")' });
  expect([due.live, summary.live, twice.live, big.live]).toEqual([true, true, true, true]);
  expect((await db.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name LIKE 'calc%'`, [schema, orders])).rows[0].n).toBe(0); // not columns
  check('A formula may use rollup, count and lookup fields and other formulas; it is kept as its text, not as a column');

  // Data: two orders.
  const nameCol = (await table(orders)).displayColumn, discount = await col(orders, 'Discount');
  const item = async (name, p) => (await ok('POST', `/api/rows/${schema}/${items}`, { values: { [itemName]: name, [price]: p } })).id;
  const mug = await item('Mug', '28.50'), vase = await item('Vase', '120'), bowl = await item('Bowl', '40');
  const order = async (name, d, things) => { const id = (await ok('POST', `/api/rows/${schema}/${orders}`, { values: { [nameCol]: name, ...(d == null ? {} : { [discount]: d }) } })).id; for (const t of things) await ok('POST', `/api/links/${schema}/${orders}/${id}`, { link, target: t }); return id; };
  const first = await order('First', '10', [mug, vase]), second = await order('Second', null, [bowl]), empty = await order('Empty', '5', []);
  const read = async (query = '') => (await ok('GET', `/api/rows/${schema}/${orders}${query}`)).rows;
  const byId = Object.fromEntries((await read()).map(r => [r.id, r]));
  expect([Number(byId[first][due.column]), byId[first][summary.column], Number(byId[first][twice.column]), byId[first][big.column]]).toEqual([138.5, 'Mug, Vase (2)', 10, 'big']);
  expect([Number(byId[second][due.column]), byId[second][summary.column], byId[second][twice.column], byId[second][big.column]]).toEqual([40, 'Bowl (1)', null, 'small']);
  expect([byId[empty][due.column], byId[empty][summary.column]]).toEqual([null, ' (0)']);
  // They follow the linked records at once: nothing is stored.
  await ok('PATCH', `/api/rows/${schema}/${items}/${bowl}`, { changes: { [price]: '400' } });
  expect((await read()).find(r => r.id === second)[big.column]).toBe('big');
  check('The values come from the linked records each time they are read, and follow a change to them at once');

  // Sort, filter and search by them; one record at a time; the plain-SQL view.
  const sorted = await read(`?sort=${encodeURIComponent(JSON.stringify([{ column: due.column, dir: 'desc' }]))}`);
  expect(sorted.map(r => r.id)).toEqual([second, first, empty]);
  const filtered = await read(`?filters=${encodeURIComponent(JSON.stringify([{ column: summary.column, op: 'contains', value: 'vase' }]))}`);
  expect(filtered.map(r => r.id)).toEqual([first]);
  expect((await read(`?filters=${encodeURIComponent(JSON.stringify([{ column: due.column, op: 'empty' }]))}`)).map(r => r.id)).toEqual([empty]);
  expect((await read('?q=Bowl+%281%29')).map(r => r.id)).toEqual([second]);
  const view = (await db.query(`SELECT due, summary, discount_again, big_order FROM ${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(orders + '__lookups')} WHERE id = $1`, [first])).rows[0];
  expect([Number(view.due), view.summary, Number(view.discount_again), view.big_order]).toEqual([138.5, 'Mug, Vase (2)', 10, 'big']);
  check('They sort, filter and search like any field, and plain SQL sees them in the table’s __lookups view');

  // Refusals, and a field that goes away.
  const bad = async formula => call('POST', `/api/tables/${schema}/${orders}/fields`, { label: 'Bad', type: 'formula', formula });
  expect((await bad('{Due} + 1')).status).toBe(422); // not on top of another live formula
  expect((await bad('{Nothing} + 1')).status).toBe(422);
  expect((await bad('{Item names} * 2')).status).toBe(422); // PostgreSQL can't multiply text: said plainly, nothing made
  expect((await bad('{Total}); DROP TABLE x; --')).status).toBe(422);
  expect((await table(orders)).columns.filter(c => c.label === 'Bad')).toEqual([]);
  const total = await col(orders, 'Total');
  await ok('DELETE', `/api/tables/${schema}/${orders}/fields/${encodeURIComponent(total)}`);
  const after = (await read()).find(r => r.id === first);
  expect([after[due.column], after[summary.column]]).toEqual([null, 'Mug, Vase (2)']); // Due lost its rollup: empty, and the table still opens
  await ok('DELETE', `/api/tables/${schema}/${orders}/fields/${encodeURIComponent(due.column)}`);
  expect((await table(orders)).columns.some(c => c.label === 'Due')).toBe(false);
  check('A formula on top of another live formula, an unknown field, or something PostgreSQL can’t compute is refused; deleting a field a formula used empties it without breaking the table');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
