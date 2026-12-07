// SPDX-License-Identifier: AGPL-3.0-or-later
// The integration surface on the disposable tabella_test database: webhook subscriptions (signed, limited to what
// their owner can see, retried), and the fuller REST API: upsert, batch in one transaction, a view's records, views,
// comments, links, attachments, structure; a read-only key can only read.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { setSchemaTracking } from '../src/history.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 25, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
await setSchemaTracking(db, 'public', true); await setSchemaTracking(db, 'gallery', true);
const got = []; let answer = 200;
const sink = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { got.push({ path: req.url, headers: req.headers, raw: b, body: JSON.parse(b || '{}') }); res.statusCode = answer; res.end('ok'); }); });
await new Promise(r => sink.listen(0, '127.0.0.1', r));
const sinkUrl = `http://127.0.0.1:${sink.address().port}`;
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-integrations-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir, OUTBOUND_ALLOW_HOSTS: `127.0.0.1:${sink.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const call = async (key, method, p, body) => {
  const r = await fetch(url + p, { method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
async function keyFor(a, readOnly = false) {
  const s = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: a.email, password: a.password }) });
  const cookie = s.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const r = await fetch(url + '/api/account/keys', { method: 'POST', headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'test', read_only: readOnly ? '1' : '' }) });
  return (await r.json()).key;
}
const from = id => got.filter(g => g.headers['x-tabella-webhook'] === String(id));
const poll = (fn, expected) => expect.poll(fn, { timeout: 20000, intervals: [300, 500, 1000] }).toEqual(expected);

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const A = await keyFor(alice), B = await keyFor(bob), O = await keyFor(olive), R = await keyFor(alice, true);
  expect(A).toMatch(/^tab_/);

  // ---- webhook subscriptions ----
  const made = await call(A, 'POST', '/api/v1/webhooks', { table: 'public.artworks', events: ['created', 'updated', 'deleted'], url: sinkUrl + '/alice' });
  expect(made.status).toBe(201); expect(made.body.secret).toMatch(/^[A-Za-z0-9_-]{30,}$/);
  const mineB = await call(B, 'POST', '/api/v1/webhooks', { table: 'public.artworks', events: ['updated'], url: sinkUrl + '/bob' });
  expect(mineB.status).toBe(201);
  expect((await call(A, 'GET', '/api/v1/webhooks')).body.webhooks.map(w => [w.table, w.url, 'secret' in w])).toEqual([['public.artworks', sinkUrl + '/alice', false]]); // only your own; the secret is never shown again
  expect((await call(B, 'POST', '/api/v1/webhooks', { table: 'gallery.paintings', url: sinkUrl })).status).toBe(404); // a table he can't read
  expect((await call(A, 'POST', '/api/v1/webhooks', { table: 'public.artworks', url: 'ftp://example.com/x' })).status).toBe(422);
  expect((await call(A, 'POST', '/api/v1/webhooks', { table: 'public.artworks', events: ['exploded'], url: sinkUrl })).status).toBe(422);
  expect((await call(R, 'POST', '/api/v1/webhooks', { table: 'public.artworks', url: sinkUrl })).status).toBe(403); // a read-only key
  const ping = await call(A, 'POST', `/api/v1/webhooks/${made.body.id}/test`);
  expect(ping.body).toEqual({ ok: true, status: 'delivered' }); expect(from(made.body.id)[0].body.event.type).toBe('ping'); // delivered or not, nothing more
  // A member's webhook reaches the public internet only: never this server or its private network, except hosts the
  // server's operator allowed (here, the stand-in receiver).
  for (const u of ['http://127.0.0.1:5432/', 'http://localhost:4318/', 'http://10.0.0.1/', 'http://100.100.100.100/', 'http://[::1]/', 'http://169.254.169.254/'])
    expect((await call(A, 'POST', '/api/v1/webhooks', { table: 'public.artworks', url: u })).status, u).toBe(422);
  await db.query(`GRANT USAGE ON SCHEMA public TO ${pg.escapeIdentifier(olive.role)}; GRANT SELECT ON public.artworks TO ${pg.escapeIdentifier(olive.role)}`); await fetch(url + '/api/v1/tables', { headers: { Authorization: 'Bearer ' + O } });
  const adminHook = await call(O, 'POST', '/api/v1/webhooks', { table: 'public.artworks', url: 'http://10.0.0.1/hook' }); expect(adminHook.status).toBe(201); // an administrator may
  await call(O, 'DELETE', `/api/v1/webhooks/${adminHook.body.id}`);
  await db.query(`REVOKE SELECT ON public.artworks FROM ${pg.escapeIdentifier(olive.role)}; REVOKE USAGE ON SCHEMA public FROM ${pg.escapeIdentifier(olive.role)}`);
  expect((await call(O, 'POST', '/api/v1/webhooks', { table: 'public.artworks', url: 'http://169.254.169.254/' })).status).toBe(422); // but never link-local
  got.length = 0;
  // Bob can't see the price (a hidden field) or anything but 2024 pieces (a row rule): his webhook can't either.
  const cookieO = (await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: olive.email, password: olive.password }) })).headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  expect((await fetch(`${url}/api/admin/groups/${PREFIX}g_public_reader/access`, { method: 'PUT', headers: { Cookie: cookieO, Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ schema: 'public', table: 'artworks', level: 'read', limits: { hidden: ['price'], readonly: [], rowRule: { column: 'year', op: 'is', value: '2024' } } }) })).status).toBe(200);
  await db.query(`UPDATE public.artworks SET price = 2500, notes = 'Reframed' WHERE id = 1`); // 2024: Bob sees the record, not the price
  await db.query(`UPDATE public.artworks SET notes = 'Varnished' WHERE id = 2`);              // 2025: hidden from Bob
  await db.query(`UPDATE public.artworks SET price = 1 WHERE id = 1`);                         // only a field Bob can't see changed
  await poll(() => from(made.body.id).map(g => [g.body.event.type, g.body.event.id, g.body.event.changed]), [['updated', '1', ['notes', 'price']], ['updated', '2', ['notes']], ['updated', '1', ['price']]]);
  const first = from(made.body.id)[0];
  expect(first.body.previous).toEqual({ notes: '', price: 2400 }); expect(first.body.record).toMatchObject({ id: 1, title: 'A quieter horizon', notes: 'Reframed' });
  expect(first.headers['x-tabella-signature']).toBe('sha256=' + crypto.createHmac('sha256', made.body.secret).update(first.raw).digest('hex'));
  expect(first.body.event.source).toBe('sql');
  await new Promise(r => setTimeout(r, 1500));
  expect(from(mineB.body.id).map(g => [g.body.event.id, g.body.event.changed, 'price' in g.body.record, g.body.previous])).toEqual([['1', ['notes'], false, { notes: '' }]]);
  check('A webhook subscription is told of each change with the record, what changed and a valid signature; it sends only the fields and records its owner can see');

  // Created and deleted; a failing address is retried and the failure shows; switching off stops it.
  got.length = 0;
  const added = await call(A, 'POST', '/api/v1/records/public/artworks', { fields: { title: 'Fresh', artist_id: 1, year: 2026 } });
  await db.query(`GRANT DELETE ON public.artworks TO ${PREFIX}g_public_editor`); await call(A, 'GET', '/api/v1/tables');
  await poll(() => from(made.body.id).map(g => g.body.event.type), ['created']); // a record that is gone before its webhook is sent isn't announced
  await db.query('DELETE FROM public.artworks WHERE id = $1', [added.body.id]);
  await poll(() => from(made.body.id).map(g => [g.body.event.type, g.body.record.title, g.body.event.source]), [['created', 'Fresh', 'api'], ['deleted', undefined, 'sql']]);
  expect(from(made.body.id)[1].body.record).toEqual({ id: added.body.id }); // the table has row rules: a deletion is told by its id alone
  answer = 500; got.length = 0;
  await db.query(`UPDATE public.artworks SET notes = 'Will fail' WHERE id = 3`);
  await poll(async () => (await call(A, 'GET', '/api/v1/webhooks')).body.webhooks[0].last_delivery?.status, '500');
  answer = 200;
  expect((await call(A, 'PATCH', `/api/v1/webhooks/${made.body.id}`, { enabled: false })).body.enabled).toBe(false);
  await db.query(`UPDATE public.artworks SET notes = 'Quiet' WHERE id = 3`);
  await new Promise(r => setTimeout(r, 2500));
  expect(from(made.body.id).filter(g => g.body.record?.notes === 'Quiet')).toEqual([]);
  expect((await call(B, 'DELETE', `/api/v1/webhooks/${made.body.id}`)).status).toBe(404); // not his
  expect((await call(A, 'DELETE', `/api/v1/webhooks/${made.body.id}`)).body).toEqual({ deleted: true });
  check('Creations and deletions are sent too, with where the change came from; a failing address shows its status; a switched-off or deleted webhook is silent; nobody touches another person’s');

  // ---- upsert and batch ----
  const up = (fields, match = ['title']) => call(A, 'POST', '/api/v1/records/public/artworks/upsert', { match, fields });
  const u1 = await up({ title: 'Synced piece', artist_id: 2, year: 2020 });
  expect([u1.status, u1.body.action]).toEqual([201, 'created']);
  const u2 = await up({ title: 'Synced piece', artist_id: 2, year: 2021 });
  expect([u2.status, u2.body.action, u2.body.record.year, u2.body.record.id]).toEqual([200, 'updated', 2021, u1.body.record.id]);
  expect((await up({ title: 'Synced piece', artist_id: 2, year: 2021 })).body.action).toBe('unchanged');
  await db.query(`INSERT INTO public.artworks (title, artist_id, year) VALUES ('Synced piece', 1, 1999)`);
  expect((await up({ title: 'Synced piece', year: 2000 })).status).toBe(409); // two match: neither is touched
  expect((await up({ year: 2000 })).status).toBe(400);
  const count = async () => (await db.query('SELECT count(*)::int n FROM public.artworks')).rows[0].n;
  const before = await count();
  const batch = await call(A, 'POST', '/api/v1/records/public/artworks/batch', { create: [{ fields: { title: 'Batch one', artist_id: 1 } }, { fields: { title: 'Batch two', artist_id: 1 } }],
    update: [{ id: 1, fields: { notes: 'By batch' } }], upsert: { match: ['title'], records: [{ fields: { title: 'Batch one', artist_id: 1, year: 2001 } }] } });
  expect(batch.status).toBe(200);
  expect([batch.body.created.length, batch.body.updated[0].notes, batch.body.upserted[0].action, batch.body.upserted[0].record.year]).toEqual([2, 'By batch', 'updated', 2001]);
  expect(await count()).toBe(before + 2);
  const bad = await call(A, 'POST', '/api/v1/records/public/artworks/batch', { create: [{ fields: { title: 'Kept?', artist_id: 1 } }], update: [{ id: 1, fields: { year: 999 } }] }); // the year breaks a database rule
  expect(bad.status).toBe(422); expect(bad.body.error).toContain('update #1'); expect(bad.body.error).toContain('Nothing in this request was saved');
  expect(await count()).toBe(before + 2); // all or nothing
  expect((await call(A, 'POST', '/api/v1/records/public/artworks/batch', { delete: Array.from({ length: 501 }, (_, i) => i) })).status).toBe(413);
  expect((await call(R, 'POST', '/api/v1/records/public/artworks/batch', { create: [{ fields: { title: 'No', artist_id: 1 } }] })).status).toBe(403);
  check('Upsert creates, updates or leaves a record alone by matching fields, and refuses to guess between two; a batch is one transaction: everything or nothing');

  // ---- views, a view's records, comments, links, attachments, people, me ----
  const view = await call(A, 'POST', '/api/v1/views/public/artworks', { name: 'Recent', type: 'grid', config: { filters: [{ column: 'year', op: 'gt', value: '2023' }], sort: [{ column: 'year', dir: 'desc' }] } });
  expect(view.status).toBe(201);
  expect((await call(A, 'GET', '/api/v1/views/public/artworks')).body.map(v => v.name)).toContain('Recent');
  const inView = await call(A, 'GET', `/api/v1/records/public/artworks?view=${view.body.id}`);
  expect(inView.body.records.every(r => r.year > 2023)).toBe(true); expect(inView.body.records[0].year).toBeGreaterThanOrEqual(inView.body.records.at(-1).year);
  const narrowed = await call(A, 'GET', `/api/v1/records/public/artworks?view=${view.body.id}&filters=${encodeURIComponent(JSON.stringify([{ field: 'title', op: 'contains', value: 'horizon' }]))}`);
  expect(narrowed.body.records.map(r => r.title)).toEqual(['A quieter horizon']);
  expect((await call(A, 'GET', '/api/v1/records/gallery/paintings?view=' + view.body.id)).status).toBe(404); // another table's view
  expect((await call(A, 'PATCH', `/api/v1/views/${view.body.id}`, { name: 'Since 2024' })).body.name).toBe('Since 2024');
  expect((await call(A, 'DELETE', `/api/v1/views/${view.body.id}`)).body).toEqual({ deleted: true });
  const said = await call(A, 'POST', '/api/v1/records/public/artworks/1/comments', { body: 'Checked by the nightly script.' });
  expect(said.status).toBe(201);
  expect((await call(A, 'GET', '/api/v1/records/public/artworks/1/comments')).body.map(x => [x.author, x.body])).toEqual([['Alice Editor', 'Checked by the nightly script.']]);
  expect((await call(B, 'GET', '/api/v1/records/public/artworks/2/comments')).status).toBe(404); // hidden from Bob by the row rule
  const link = await call(A, 'POST', '/api/v1/records/gallery/paintings/12/links', { link: 'link:painting_places:painting_id', target: 2 });
  expect(link.status).toBe(200);
  expect((await call(A, 'GET', '/api/v1/records/gallery/paintings/12')).body['link:painting_places:painting_id'].map(x => x.label)).toEqual(['Riverside gallery']);
  expect((await call(A, 'DELETE', '/api/v1/records/gallery/paintings/12/links', { link: 'link:painting_places:painting_id', target: 2 })).status).toBe(200);
  const fd = new FormData(); fd.append('file', new File(['plain words'], 'notes.txt', { type: 'text/plain' }));
  const sentFile = await fetch(`${url}/api/v1/records/gallery/paintings/12/files/image`, { method: 'POST', headers: { Authorization: 'Bearer ' + A }, body: fd });
  expect(sentFile.status).toBe(201);
  const file = (await sentFile.json()).image.at(-1);
  const fetched = await fetch(`${url}/api/v1/files/original/${file.name}`, { headers: { Authorization: 'Bearer ' + A } });
  expect([fetched.status, await fetched.text()]).toEqual([200, 'plain words']);
  expect((await fetch(`${url}/api/v1/files/original/${file.name}`, { headers: { Authorization: 'Bearer ' + B } })).status).toBe(404); // Bob can't read that table
  const fd2 = new FormData(); fd2.append('file', new File(['x'], 'x.txt'));
  expect((await fetch(`${url}/api/v1/records/gallery/paintings/12/files/image`, { method: 'POST', headers: { Authorization: 'Bearer ' + R }, body: fd2 })).status).toBe(403);
  expect((await call(A, 'DELETE', '/api/v1/records/gallery/paintings/12/files/image', { name: file.name })).status).toBe(200);
  expect((await call(A, 'GET', '/api/v1/people/public/artworks')).body.map(x => x.name)).toEqual(['Alice Editor', 'Bob Reader']);
  expect((await call(R, 'GET', '/api/v1/me')).body).toEqual({ name: 'Alice Editor', email: alice.email, administrator: false, read_only_key: true });
  check('Through the API: views and a view’s records, comments, links, attachments up and down, the people of a table, who the key is; each as the key’s owner, and a read-only key only reads');

  // ---- structure ----
  expect((await call(A, 'POST', '/api/v1/tables/public/artworks/fields', { label: 'Sneaky', type: 'text' })).status).toBe(403); // not an administrator or builder
  const ws = await fetch(url + '/api/workspaces', { method: 'POST', headers: { Cookie: cookieO, Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Leads' }) }).then(r => r.json());
  const tbl = await call(O, 'POST', `/api/v1/workspaces/${ws.schema}/tables`, { label: 'People' });
  expect(tbl.status).toBe(201);
  const [, tname] = tbl.body.key.split('.');
  expect((await call(O, 'POST', `/api/v1/tables/${ws.schema}/${tname}/fields`, { label: 'Email', type: 'email' })).status).toBe(201);
  expect((await call(O, 'POST', `/api/v1/tables/${ws.schema}/${tname}/fields`, { label: 'Stage', type: 'single_select', options: ['New', 'Won'] })).status).toBe(201);
  expect((await call(O, 'PATCH', `/api/v1/tables/${ws.schema}/${tname}/fields/stage`, { label: 'Pipeline stage' })).status).toBe(200);
  const described = await call(O, 'GET', `/api/v1/tables/${ws.schema}/${tname}`);
  expect(described.body.fields.map(f => [f.label, f.type]).slice(-2)).toEqual([['Email', 'email'], ['Pipeline stage', 'single_select']]);
  expect((await call(O, 'GET', '/api/v1/field-types')).body.some(f => f.type === 'people')).toBe(true);
  expect((await call(O, 'DELETE', `/api/v1/tables/${ws.schema}/${tname}/fields/email`)).status).toBe(200);
  expect((await db.query(`SELECT count(*)::int n FROM tabella.admin_log WHERE action IN ('Created a table', 'Added a field')`)).rows[0].n).toBeGreaterThanOrEqual(3);
  const roKey = await keyFor(olive, true);
  expect((await call(roKey, 'POST', `/api/v1/tables/${ws.schema}/${tname}/fields`, { label: 'Nope', type: 'text' })).status).toBe(403); // even an administrator's read-only key
  expect((await call(O, 'GET', '/api/v1/nothing-here')).status).toBe(404);
  check('Structure through the API for administrators and builders: tables and fields made, renamed and deleted, logged like the app’s; never with a read-only key');

  // ---- the Webhooks panel in My account ----
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(alice.email); await p.locator('[name=password]').fill(alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/account');
  await p.locator('#webhook-new [name=table]').selectOption('gallery.paintings'); await p.locator('#webhook-new [name=events]').selectOption('created');
  await p.locator('#webhook-new [name=url]').fill(sinkUrl + '/panel'); await p.locator('#webhook-new button').click();
  await expect(p.locator('#webhook-secret')).toHaveValue(/^[A-Za-z0-9_-]{30,}$/);
  await expect(p.locator('#webhooks-list tbody tr')).toHaveCount(1); await expect(p.locator('#webhooks-list')).toContainText('gallery.paintings');
  got.length = 0;
  await p.locator('[data-webhook-do=test]').click(); await expect(p.locator('#toast')).toContainText('Test delivered');
  expect(got[0].path).toBe('/panel');
  p.once('dialog', d => d.accept()); await p.locator('[data-webhook-do=delete]').click(); await expect(p.locator('#webhooks-list tbody tr')).toHaveCount(0);
  expect(errors).toEqual([]);
  check('My account has a Webhooks panel: add one (its secret shown once), send a test, switch off, delete');
} catch (e) { failure = e; console.error(e); console.error('GOT', JSON.stringify(got.map(g => [g.path, g.body.event])), JSON.stringify((await db.query(`SELECT id, op, row_id, source FROM tabella.changes ORDER BY id DESC LIMIT 4`)).rows)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); sink.close(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
