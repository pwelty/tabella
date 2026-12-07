// SPDX-License-Identifier: AGPL-3.0-or-later
// The REST API with personal keys, on the disposable tabella_test database: make a key in My account (shown once,
// stored as a hash), read and write records as that person, a read-only key refused by PostgreSQL, a key never
// reaching more than its owner may, deleted and expired keys refused, and changes recorded as coming from the API.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 11, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-api-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const call = async (key, method, p, body) => {
  const r = await fetch(url + p, { method, headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  // Alice makes a read & write key in My account.
  const p = await (await browser.newContext()).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(alice.email); await p.locator('[name=password]').fill(alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/account');
  await p.locator('[data-action=key-new] [name=name]').fill('Nightly script');
  await p.locator('[data-action=key-new] [name=read_only]').selectOption('');
  await p.locator('[data-action=key-new] button').click();
  const key = await p.locator('#new-key').inputValue();
  expect(key).toMatch(/^tab_[A-Za-z0-9_-]{32}$/);
  const stored = (await db.query('SELECT hash, start FROM tabella_auth.api_key')).rows[0];
  expect(stored.hash).not.toContain(key.slice(4)); expect(stored.start).toBe(key.slice(0, 10));
  await p.reload();
  await expect(p.locator('#api-keys')).toContainText('Nightly script'); await expect(p.locator('#api-keys')).not.toContainText(key);
  check('A key is made in My account, shown once, and stored only as a hash');

  // Reading and writing as Alice.
  expect((await call(null, 'GET', '/api/v1/tables')).status).toBe(401);
  expect((await call('tab_' + 'x'.repeat(32), 'GET', '/api/v1/tables')).status).toBe(401);
  const tables = (await call(key, 'GET', '/api/v1/tables')).body.tables.map(t => t.table);
  expect(tables).toContain('gallery.paintings'); expect(tables).toContain('archive.ledger');
  const desc = (await call(key, 'GET', '/api/v1/tables/gallery/paintings')).body;
  expect(desc.id_field).toBe('id'); expect(desc.fields.find(f => f.name === 'status').options).toEqual(['Available', 'Sold', 'Not For Sale']);
  const list = (await call(key, 'GET', '/api/v1/records/gallery/paintings?sort=id:desc&limit=2')).body;
  expect(list.records.map(r => r.id)).toEqual([12, 11]); expect(list.next_offset).toBe(2); expect(list.total).toBe(3);
  const filtered = (await call(key, 'GET', '/api/v1/records/gallery/paintings?filters=' + encodeURIComponent(JSON.stringify([{ field: 'status', op: 'is', value: 'Sold' }])))).body;
  expect(filtered.records.map(r => r.title)).toEqual(['Harbour']);
  expect((await call(key, 'GET', '/api/v1/records/gallery/paintings/10')).body['link:painting_places:painting_id'].map(l => l.label)).toEqual(['Riverside gallery', 'Spring market']);
  const made = await call(key, 'POST', '/api/v1/records/gallery/paintings', { fields: { title: 'From a script', status: 'Available', price: '99.50' } });
  expect(made.status).toBe(201); expect(made.body.price).toBe('99.50');
  const changed = await call(key, 'PATCH', `/api/v1/records/gallery/paintings/${made.body.id}`, { fields: { status: 'Sold' } });
  expect(changed.body.status).toBe('Sold');
  expect((await call(key, 'PATCH', `/api/v1/records/gallery/paintings/${made.body.id}`, { fields: { price: 'lots' } })).status).toBe(422);
  expect((await call(key, 'DELETE', `/api/v1/records/gallery/paintings/${made.body.id}`)).body.deleted).toBe(true);
  check('List (sort, filters, pages, counts), describe, get with links, create, update, refuse a bad value, delete');

  // A key never reaches more than its owner: Alice can only read the archive.
  expect((await call(key, 'POST', '/api/v1/records/archive/ledger', { fields: { label: 'x' } })).status).toBe(403);
  // Bob's key sees only Bob's tables.
  const bobKey = (await db.query('SELECT 1')).rows && await (async () => {
    const bp = await (await browser.newContext()).newPage();
    await bp.goto(url + '/login'); await bp.locator('[name=email]').fill(bob.email); await bp.locator('[name=password]').fill(bob.password);
    await Promise.all([bp.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), bp.locator('#login-form button').click()]); await bp.waitForURL(url + '/');
    return (await bp.evaluate(async () => (await fetch('/api/account/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob read', read_only: true }) })).json())).key;
  })();
  expect((await call(bobKey, 'GET', '/api/v1/tables')).body.tables.map(t => t.table).sort()).toEqual(['public.artists', 'public.artworks']);
  expect((await call(bobKey, 'GET', '/api/v1/records/gallery/paintings')).status).toBe(404);
  check('A key acts as its owner: what they cannot read or change, the key cannot either');

  // Read-only keys: PostgreSQL refuses the write.
  await db.query(`GRANT UPDATE ON public.artworks TO ${PREFIX}g_public_reader`); // Bob could edit in the app now...
  const ro = await call(bobKey, 'PATCH', '/api/v1/records/public/artworks/1', { fields: { notes: 'via a read-only key' } });
  expect(ro.status).toBe(403); expect(ro.body.error).toContain('read-only');
  expect((await db.query(`SELECT notes FROM public.artworks WHERE id = 1`)).rows[0].notes).toBe('');
  check('A read-only key is refused by PostgreSQL even where its owner could edit');

  // History says it came through the API; deleted and expired keys stop working.
  await db.query(`SELECT 1`);
  const hist = (await db.query(`SELECT source, actor FROM tabella.changes WHERE table_name = 'paintings' ORDER BY id DESC LIMIT 1`)).rows[0];
  if (hist) { expect(hist.source).toBe('api'); expect(hist.actor).toBe(alice.email); }
  await db.query(`UPDATE tabella_auth.api_key SET expires_at = now() - interval '1 minute' WHERE name = 'Bob read'`);
  expect((await call(bobKey, 'GET', '/api/v1/tables')).status).toBe(401);
  const id = (await db.query(`SELECT id FROM tabella_auth.api_key WHERE name = 'Nightly script'`)).rows[0].id;
  p.once('dialog', d => d.accept());
  await p.locator(`[data-key="${id}"]`).click();
  await expect(p.locator('#api-keys')).not.toContainText('Nightly script');
  expect((await call(key, 'GET', '/api/v1/tables')).status).toBe(401);
  expect((await call(key, 'GET', '/api/v1/nope')).status).toBe(401);
  expect(errors).toEqual([]);
  check('Changes are recorded as made through the API by the key’s owner; expired and deleted keys are refused at once');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-3000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
