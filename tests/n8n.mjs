// SPDX-License-Identifier: AGPL-3.0-or-later
// The n8n nodes (integrations/n8n-nodes-tabella) against a real Tabella on the disposable tabella_test database.
// n8n itself isn't run here: each node's code is called the way n8n calls it, with a small stand-in for n8n's helper
// object, so what is tested is everything the nodes do with Tabella: the actions, paging, the trigger's subscription,
// its signature check and its filters.
import { expect } from '@playwright/test';
import pg from 'pg';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const require = createRequire(import.meta.url);
const pkg = '../integrations/n8n-nodes-tabella';
const manifest = require(`${pkg}/package.json`);
const { Tabella } = require(`${pkg}/nodes/Tabella/Tabella.node.js`), { TabellaTrigger } = require(`${pkg}/nodes/Tabella/TabellaTrigger.node.js`), { TabellaApi } = require(`${pkg}/credentials/TabellaApi.credentials.js`);

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 28, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'public', true);
await db.query(`GRANT DELETE ON public.artworks TO ${PREFIX}g_public_editor`);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-n8n-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', OUTBOUND_ALLOW_HOSTS: '127.0.0.1' /* n8n's receiver, as an operator would allow an internal n8n */, BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);

let key = '';
// What n8n hands a node: its parameters, its credentials, and helpers for requests.
function n8n(params, { items = [{ json: {} }], staticData = {}, webhookUrl = '', req = null, failSoft = false } = {}) {
  const get = (name, a, b) => { const fallback = typeof a === 'number' ? b : a; const v = name.split('.').reduce((o, k) => (o == null ? o : o[k]), params); return v === undefined ? fallback : v; };
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return { res, getInputData: () => items, getNodeParameter: get, getCurrentNodeParameter: n => params[n], getCredentials: async () => ({ baseUrl: url + '/', apiKey: key }), getNode: () => ({ name: 'Tabella' }),
    continueOnFail: () => failSoft, getWorkflowStaticData: () => staticData, getNodeWebhookUrl: () => webhookUrl, getRequestObject: () => req, getBodyData: () => req?.body, getResponseObject: () => res,
    helpers: { returnJsonArray: list => list.map(json => ({ json })),
      async httpRequestWithAuthentication(name, o) {
        expect(name).toBe('tabellaApi');
        const u = new URL(o.url); for (const [k, v] of Object.entries(o.qs || {})) u.searchParams.set(k, String(v));
        const r = await fetch(u, { method: o.method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(`Request failed with status code ${r.status}`), { response: { body: data } });
        return data;
      } } };
}
const node = new Tabella(), trigger = new TabellaTrigger();
const run = async (params, opts) => (await node.execute.call(n8n({ table: 'public.artworks', ...params }, opts)))[0].map(x => x.json);

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const s = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: alice.email, password: alice.password }) });
  const cookie = s.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  key = (await (await fetch(url + '/api/account/keys', { method: 'POST', headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'n8n', read_only: '' }) })).json()).key;

  // ---- the package is what n8n expects ----
  expect(manifest.keywords).toContain('n8n-community-node-package'); expect(manifest.private).toBe(true); // never published by accident
  for (const f of [...manifest.n8n.nodes, ...manifest.n8n.credentials]) expect(fs.existsSync(path.join(root, 'integrations/n8n-nodes-tabella', f)), f).toBe(true);
  expect(fs.existsSync(path.join(root, 'integrations/n8n-nodes-tabella/nodes/Tabella/tabella.svg'))).toBe(true);
  const cred = new TabellaApi();
  expect([cred.name, node.description.credentials[0].name, trigger.description.credentials[0].name]).toEqual(['tabellaApi', 'tabellaApi', 'tabellaApi']);
  expect(node.description.properties.find(p => p.name === 'operation').options.map(o => o.value)).toEqual(['create', 'upsert', 'update', 'get', 'find', 'delete', 'comment']);
  expect(trigger.description.webhooks[0]).toMatchObject({ httpMethod: 'POST', path: 'webhook' });
  check('The package declares two nodes and a credential the way n8n loads them, and is marked private');

  // ---- what the editor's dropdowns show ----
  const lists = n8n({ table: 'public.artworks' });
  expect((await node.methods.loadOptions.getTables.call(lists)).map(o => o.value)).toEqual(expect.arrayContaining(['public.artworks', 'gallery.paintings']));
  expect((await node.methods.loadOptions.getEditableFields.call(lists)).map(o => o.value)).toEqual(expect.arrayContaining(['title', 'year', 'price', 'notes']));
  expect((await node.methods.loadOptions.getViews.call(lists))[0]).toEqual({ name: '(all records)', value: '' });

  // ---- actions ----
  const [made] = await run({ operation: 'create', fieldsMode: 'pairs', pairs: { field: [{ name: 'title', value: 'From n8n' }, { name: 'artist_id', value: '1' }, { name: 'year', value: '2026' }] } });
  expect(made).toMatchObject({ title: 'From n8n', year: 2026 });
  const [got] = await run({ operation: 'get', id: String(made.id) }); expect(got.title).toBe('From n8n');
  const [changed] = await run({ operation: 'update', id: String(made.id), fieldsMode: 'json', json: '{"notes": "updated by n8n"}' }); expect(changed.notes).toBe('updated by n8n');
  const up = { operation: 'upsert', match: ['title'], fieldsMode: 'item' };
  const [u1] = await run(up, { items: [{ json: { title: 'From n8n', year: 2027, something_else: 'ignored' } }] }); expect([u1._action, u1.year, u1.id]).toEqual(['updated', 2027, made.id]);
  const [u2, u3] = await run(up, { items: [{ json: { title: 'Second from n8n', artist_id: 2 } }, { json: { title: 'From n8n', year: 2027 } }] }); expect([u2._action, u3._action]).toEqual(['created', 'unchanged']);
  const [said] = await run({ operation: 'comment', id: String(made.id), body: 'Synced.' }); expect(said.commented).toBe(true);
  expect((await db.query('SELECT body, author_name FROM tabella.comments')).rows).toEqual([{ body: 'Synced.', author_name: 'Alice Editor' }]);
  check('Create, get, update, create-or-update (from pairs, JSON or the incoming item) and comment act as the key’s owner');

  // Find: filters, a view, search, sort, a limit, and "return all" across pages.
  await db.query(`INSERT INTO public.artworks (title, artist_id, year) SELECT 'Bulk ' || n, 1, 1900 + n % 100 FROM generate_series(1, 1205) n`);
  const find = (extra = {}) => run({ operation: 'find', matchMode: 'and', returnAll: false, limit: 50, options: {}, filters: {}, view: '', ...extra });
  expect((await find({ filters: { filter: [{ field: 'title', op: 'contains', value: 'n8n' }] }, options: { sort: 'title:desc' } })).map(r => r.title)).toEqual(['Second from n8n', 'From n8n']);
  expect((await find({ limit: 7 })).length).toBe(7);
  const everything = await find({ returnAll: true, filters: { filter: [{ field: 'title', op: 'contains', value: 'Bulk' }] } });
  expect([everything.length, new Set(everything.map(r => r.id)).size]).toEqual([1205, 1205]); // followed next_offset over two pages, no repeats
  expect((await find({ options: { search: 'Second from' } })).map(r => r.title)).toEqual(['Second from n8n']);
  const view = await (await fetch(`${url}/api/v1/views/public/artworks`, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'This decade', config: { filters: [{ column: 'year', op: 'gt', value: '2025' }] } }) })).json();
  expect((await find({ view: String(view.id) })).map(r => r.title).sort()).toEqual(['From n8n']);
  // Errors come through in Tabella's own words; "continue on fail" turns them into items.
  await expect(run({ operation: 'update', id: String(made.id), fieldsMode: 'json', json: '{"year": 999}' })).rejects.toThrow(/check constraint/);
  expect((await run({ operation: 'get', id: '999999' }, { failSoft: true }))[0].error).toMatch(/No such record/);
  const [gone] = await run({ operation: 'delete', id: String(u2.id) }); expect(String(gone.id)).toBe(String(u2.id));
  check('Find follows pages to the end, takes filters, a saved view, search and sorting; errors arrive in plain words; delete works');

  // ---- the trigger ----
  const received = [], state = {};
  const params = { table: 'public.artworks', events: ['created', 'updated'], options: {} };
  const sink = http.createServer((req, res) => { const chunks = []; req.on('data', d => chunks.push(d)); req.on('end', async () => {
    const raw = Buffer.concat(chunks), ctx = n8n(params, { staticData: state, req: { headers: req.headers, rawBody: raw, body: JSON.parse(raw.toString() || '{}') } });
    const out = await trigger.webhook.call(ctx);
    received.push({ status: out.noWebhookResponse ? ctx.res.code : 200, data: out.workflowData?.[0].map(x => x.json) || null, answer: out.webhookResponse });
    res.statusCode = out.noWebhookResponse ? ctx.res.code : 200; res.end(JSON.stringify(out.webhookResponse || ctx.res.body || {}));
  }); });
  await new Promise(r => sink.listen(0, '127.0.0.1', r));
  const hook = `http://127.0.0.1:${sink.address().port}/webhook/abc`, life = () => n8n(params, { staticData: state, webhookUrl: hook });
  expect(await trigger.webhookMethods.default.checkExists.call(life())).toBe(false);
  expect(await trigger.webhookMethods.default.create.call(life())).toBe(true); // activating the workflow
  expect(await trigger.webhookMethods.default.checkExists.call(life())).toBe(true);
  expect((await db.query('SELECT url, events, owner FROM tabella.webhooks')).rows).toEqual([{ url: hook, events: ['created', 'updated'], owner: alice.email }]);
  const wait = n => expect.poll(() => received.filter(r => r.data).length, { timeout: 20000 }).toBe(n);
  await db.query(`UPDATE public.artworks SET notes = 'Seen by the trigger' WHERE id = 1`);
  await wait(1);
  expect(received.find(r => r.data).data[0]).toMatchObject({ event: { type: 'updated', id: '1', changed: ['notes'], source: 'sql' }, record: { id: 1, notes: 'Seen by the trigger' }, previous: { notes: '' } });
  // Options: only when chosen fields change; ignore the workflow's own API writes; just the record.
  params.options = { onlyFields: ['price'], ignoreApi: true, simplify: true };
  await db.query(`UPDATE public.artworks SET notes = 'Not a watched field' WHERE id = 1`);
  await run({ operation: 'update', id: '1', fieldsMode: 'json', json: '{"price": "2450"}' }); // through the API: ignored
  await db.query(`UPDATE public.artworks SET price = 2500 WHERE id = 1`);
  await wait(2);
  expect(received.filter(r => r.data).at(-1).data[0]).toMatchObject({ id: 1, price: '2500.00' }); expect(received.filter(r => r.data).at(-1).data[0].event).toBeUndefined();
  expect(received.map(r => r.answer?.skipped).filter(Boolean).sort()).toEqual(['api', 'fields']);
  // A call that isn't signed with the subscription's secret starts nothing.
  const forged = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tabella-Signature': 'sha256=' + '0'.repeat(64) }, body: JSON.stringify({ event: { type: 'updated' }, record: { id: 1 } }) });
  expect(forged.status).toBe(401); expect(received.filter(r => r.data).length).toBe(2);
  // Deactivating the workflow removes the subscription.
  expect(await trigger.webhookMethods.default.delete.call(life())).toBe(true);
  expect((await db.query('SELECT count(*)::int n FROM tabella.webhooks')).rows[0].n).toBe(0); expect(state).toEqual({});
  sink.close();
  check('The trigger subscribes when the workflow is activated and unsubscribes when it stops; it checks each call’s signature, and can watch chosen fields, skip API changes and return just the record');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
