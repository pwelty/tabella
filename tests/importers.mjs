// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct importers against local stand-ins of the Baserow and Airtable APIs (same paths and shapes as documented),
// on tabella_test: tables, field types, select colours, links both ways, attachments downloaded, records paginated.
// Real accounts need real tokens; this proves the mapping and the build. Live database unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'importers-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 6, url = `http://127.0.0.1:${port}`;
const checks = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };
const png = fs.readFileSync(path.join(root, 'tests/fixtures/files/original/fixture-heron.png'));

// ---- stand-in APIs ----
let mockBase;
const baserow = {
  tables: [{ id: 48, name: 'Paintings', database_id: 13, database_name: 'Art' }, { id: 50, name: 'Shows', database_id: 13, database_name: 'Art' }, { id: 99, name: 'Other DB', database_id: 7, database_name: 'Other' }],
  fields: {
    48: [{ id: 338, name: 'Title', type: 'text', primary: true }, { id: 347, name: 'Status', type: 'single_select', select_options: [{ id: 1, value: 'Sold', color: 'light-blue' }, { id: 2, value: 'Available', color: 'light-cyan' }] },
      { id: 376, name: 'Themes', type: 'multiple_select', select_options: [{ id: 3, value: 'Sea', color: 'blue' }, { id: 4, value: 'Birds', color: 'light-orange' }] },
      { id: 358, name: 'Price', type: 'number' }, { id: 357, name: 'Commission', type: 'boolean' }, { id: 353, name: 'Painted', type: 'date' },
      { id: 345, name: 'Image', type: 'file' }, { id: 415, name: 'Shows', type: 'link_row', link_row_table_id: 50, link_row_related_field_id: 416 }, { id: 500, name: 'Label', type: 'formula' }],
    50: [{ id: 339, name: 'Name', type: 'text', primary: true }, { id: 416, name: 'Paintings', type: 'link_row', link_row_table_id: 48, link_row_related_field_id: 415 }],
  },
  rows: {
    48: [{ id: 1, field_338: 'Heron', field_347: { id: 2, value: 'Available', color: 'light-cyan' }, field_376: [{ id: 3, value: 'Sea' }, { id: 4, value: 'Birds' }], field_358: '120.50', field_357: true, field_353: '2024-02-29', field_345: [{ url: '/media/heron.png', visible_name: 'heron.png', mime_type: 'image/png', size: png.length }], field_415: [{ id: 7, value: 'Spring' }], field_500: 'Heron (Available)' },
      { id: 2, field_338: 'Harbour', field_347: { id: 1, value: 'Sold' }, field_376: [], field_358: null, field_357: false, field_353: null, field_345: [], field_415: [{ id: 7 }, { id: 8 }], field_500: 'Harbour (Sold)' },
      { id: 3, field_338: 'Dunes', field_347: null, field_376: [{ id: 3, value: 'Sea' }], field_358: '9', field_357: false, field_353: '2025-01-01', field_345: [], field_415: [], field_500: '' }],
    50: [{ id: 7, field_339: 'Spring', field_416: [{ id: 1 }, { id: 2 }] }, { id: 8, field_339: 'Autumn', field_416: [{ id: 2 }] }],
  },
};
const airtable = {
  meta: { tables: [{ id: 'tblA', name: 'Clients', primaryFieldId: 'fN', fields: [{ id: 'fN', name: 'Name', type: 'singleLineText' }, { id: 'fE', name: 'Email', type: 'email' }, { id: 'fP', name: 'Projects', type: 'multipleRecordLinks', options: { linkedTableId: 'tblB', inverseLinkFieldId: 'fC' } }] },
    { id: 'tblB', name: 'Projects', primaryFieldId: 'fT', fields: [{ id: 'fT', name: 'Title', type: 'singleLineText' }, { id: 'fF', name: 'Fee', type: 'currency' }, { id: 'fS', name: 'Stage', type: 'singleSelect', options: { choices: [{ name: 'Doing', color: 'greenLight2' }, { name: 'Done', color: 'grayLight2' }] } }, { id: 'fA', name: 'Files', type: 'multipleAttachments' }, { id: 'fC', name: 'Client', type: 'multipleRecordLinks', options: { linkedTableId: 'tblA', inverseLinkFieldId: 'fP' } }] }] },
  records: {
    tblA: [{ id: 'rec1', fields: { fN: 'Acme', fE: 'hi@acme.test', fP: ['recP1', 'recP2'] } }, { id: 'rec2', fields: { fN: 'Blue Door', fP: [] } }],
    tblB: [{ id: 'recP1', fields: { fT: 'Menu', fF: 1200.5, fS: 'Doing', fA: [{ url: '/att/menu.png', filename: 'menu.png', type: 'image/png', size: png.length }], fC: ['rec1'] } },
      { id: 'recP2', fields: { fT: 'Sign', fS: 'Done', fC: ['rec1'] } }, { id: 'recP3', fields: { fT: 'Loose', fF: 5 } }],
  },
};
const noco = {
  tables: [{ id: 'mT1', title: 'Contacts' }, { id: 'mT2', title: 'Deals' }],
  meta: { mT1: { columns: [{ id: 'c0', title: 'Id', uidt: 'ID', pk: true }, { id: 'c1', title: 'Name', uidt: 'SingleLineText', pv: true }, { id: 'c2', title: 'Phone', uidt: 'PhoneNumber' }, { id: 'c3', title: 'Deals', uidt: 'Links', colOptions: { fk_related_model_id: 'mT2', fk_mm_model_id: 'mm1' } }, { id: 'c9', title: 'nc_sys_link', uidt: 'LinkToAnotherRecord', system: true, colOptions: { fk_related_model_id: 'mm1' } }] },
    mT2: { columns: [{ id: 'd0', title: 'Id', uidt: 'ID', pk: true }, { id: 'd1', title: 'Title', uidt: 'SingleLineText', pv: true }, { id: 'd2', title: 'Value', uidt: 'Decimal' }, { id: 'd3', title: 'Tags', uidt: 'MultiSelect', colOptions: { options: [{ title: 'hot' }, { title: 'new' }] } }, { id: 'd4', title: 'Closed', uidt: 'Checkbox' }, { id: 'd5', title: 'Scan', uidt: 'Attachment' }, { id: 'd6', title: 'Contact', uidt: 'LinkToAnotherRecord', colOptions: { type: 'mo', fk_related_model_id: 'mT1', fk_mm_model_id: 'mm1' } }] } },
  records: { mT1: [{ Id: 1, Name: 'Ana', Phone: '555-1234' }, { Id: 2, Name: 'Ben', Phone: null }], mT2: [{ Id: 10, Title: 'Big one', Value: 99.5, Tags: 'hot,new', Closed: true, Scan: [{ path: 'download/2026/scan.png', signedPath: 'dltemp/TOKEN/scan.png', title: 'scan.png', mimetype: 'image/png', size: png.length, thumbnails: {} }] }, { Id: 11, Title: 'Small', Value: null, Tags: null, Closed: false }] },
  links: { 1: [{ Id: 10 }, { Id: 11 }], 2: [] },
};
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/media/heron.png' || u.pathname === '/att/menu.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png); }
  if (u.pathname.startsWith('/api/database/')) {
    if (req.headers.authorization !== 'Token br-test') return send(401, { error: 'ERROR_TOKEN' });
    if (u.pathname === '/api/database/tables/all-tables/') return send(200, baserow.tables);
    let m = u.pathname.match(/^\/api\/database\/fields\/table\/(\d+)\/$/); if (m) return send(200, baserow.fields[m[1]]);
    m = u.pathname.match(/^\/api\/database\/rows\/table\/(\d+)\/$/);
    if (m) { const all = baserow.rows[m[1]], page = Number(u.searchParams.get('page')), size = 2; // tiny pages to exercise pagination
      return send(200, { count: all.length, next: page * size < all.length ? 'more' : null, results: all.slice((page - 1) * size, page * size).map(r => ({ ...r, field_345: (r.field_345 || []).map(f => ({ ...f, url: mockBase + f.url })) })) }); }
  }
  if (u.pathname.startsWith('/v0/')) {
    if (req.headers.authorization !== 'Bearer pat-test') return send(401, { error: 'AUTHENTICATION_REQUIRED' });
    if (u.pathname === '/v0/meta/bases') return send(200, { bases: [{ id: 'appTEST1234567', name: 'Client work' }, { id: 'appEMPTY7654321', name: 'Scratch' }] });
    if (u.pathname === '/v0/meta/bases/appTEST1234567/tables') return send(200, airtable.meta);
    if (u.pathname === '/v0/meta/bases/appEMPTY7654321/tables') return send(200, { tables: [] });
    const m = u.pathname.match(/^\/v0\/appTEST1234567\/(tbl\w+)$/);
    if (m) { const all = airtable.records[m[1]], off = Number(u.searchParams.get('offset') || 0), size = 2;
      return send(200, { records: all.slice(off, off + size).map(r => ({ ...r, fields: { ...r.fields, ...(r.fields.fA ? { fA: r.fields.fA.map(f => ({ ...f, url: mockBase + f.url })) } : {}) } })), ...(off + size < all.length ? { offset: String(off + size) } : {}) }); }
  }
  // As a real NocoDB does: a local file is served only at its signed address; its plain path is a 404.
  if (u.pathname === '/dltemp/TOKEN/scan.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png); }
  if (u.pathname.startsWith('/api/v2/')) {
    if (req.headers['xc-token'] !== 'nc-test') return send(401, { msg: 'Unauthorized' });
    if (u.pathname === '/api/v2/meta/bases') return send(200, { list: [{ id: 'pBase1', title: 'CRM' }], pageInfo: { isLastPage: true } });
    if (u.pathname === '/api/v2/meta/bases/pBase1/tables') return send(200, { list: noco.tables });
    if (u.pathname === '/api/v2/meta/bases/pBase1') return send(200, { id: 'pBase1', title: 'CRM' });
    let m = u.pathname.match(/^\/api\/v2\/meta\/tables\/(\w+)$/); if (m) return send(200, noco.meta[m[1]]);
    m = u.pathname.match(/^\/api\/v2\/tables\/(\w+)\/records$/); if (m) return send(200, { list: noco.records[m[1]], pageInfo: { isLastPage: true } });
    m = u.pathname.match(/^\/api\/v2\/tables\/mT1\/links\/c3\/records\/(\d+)$/); if (m) return send(200, { list: noco.links[m[1]] });
    // The other end holds one record, and NocoDB answers such a link with the record itself, not a list.
    m = u.pathname.match(/^\/api\/v2\/tables\/mT2\/links\/d6\/records\/(\d+)$/); if (m) return send(200, { Id: 1, Name: 'Ana' });
  }
  send(404, {});
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
mockBase = `http://127.0.0.1:${mock.address().port}`;

async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try { return JSON.stringify((await c.query(`SELECT (SELECT string_agg(nspname, ',' ORDER BY nspname) FROM pg_namespace) n`)).rows); } finally { await c.end(); }
}
const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(out, 'files'), AIRTABLE_API_BASE: mockBase }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
let failure;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 950 } })).newPage();
  const errors = []; p.on('pageerror', e => errors.push(e.message));
  const o = urls.accounts.olive;
  await p.goto(url + '/login'); await p.fill('[name=email]', o.email); await p.fill('[name=password]', o.password);
  await Promise.all([p.waitForURL(url + '/'), p.click('#login-form button')]);

  // Baserow through the page; a wrong token first
  await p.goto(url + '/import');
  const f = p.locator('form[data-action="import-source"]');
  await f.locator('[name=url]').fill(mockBase); await f.locator('[name=databaseId]').fill('13'); await f.locator('[name=token]').fill('wrong');
  await f.locator('button[value=once]').click();
  await expect(p.locator('#source-progress')).toContainText('token was refused');
  // Save it as a connection (the token is encrypted, never shown again), test it, then import from it.
  await f.locator('[name=token]').fill('br-test'); await f.locator('[name=name]').fill('Studio Baserow');
  await f.locator('button[value=save]').click();
  const conn = p.locator('[data-connection]', { hasText: 'Studio Baserow' });
  await expect(conn).toContainText('••••test');
  const sealed = await one(`SELECT token_sealed, token_hint FROM tabella.connections WHERE name = 'Studio Baserow'`);
  expect(sealed.token_sealed).toMatch(/^v1:/); expect(sealed.token_sealed).not.toContain('br-test');
  expect(await p.content()).not.toContain('br-test');
  expect(JSON.stringify(await (await p.request.get(url + '/api/import/connections')).json())).not.toContain('br-test');
  await conn.locator('[data-click=conn-test]').click();
  await expect(p.locator('#conn-result')).toContainText('Studio Baserow works. Its token can see 2 databases: Art (2 tables); Other (1 table). Nothing was imported.');
  // Import… lists what the token can see; the database saved on the connection starts ticked.
  await conn.locator('[data-click=conn-import]').click();
  await expect(p.locator('#bases-list label')).toHaveCount(2);
  await expect(p.locator('#bases-list input[value="13"]')).toBeChecked(); await expect(p.locator('#bases-list input[value="7"]')).not.toBeChecked();
  await expect(p.locator('#bases-list')).toContainText('Paintings, Shows');
  await p.locator('#bases-dialog button[value=save]').click();
  await expect(p.locator('#conn-result')).toContainText('Imported 2 tables and 5 records', { timeout: 30000 });
  await p.waitForURL(/#\/art$/);
  await expect(p.locator('#record-count')).toHaveText('3 records');
  await db.query('ALTER SCHEMA art RENAME TO art_copy'); await db.query(`UPDATE tabella.workspace_meta SET schema_name = 'art_copy' WHERE schema_name = 'art'`);
  for (const t of ['table_meta', 'column_meta', 'views']) await db.query(`UPDATE tabella.${t} SET schema_name = 'art_copy' WHERE schema_name = 'art'`);
  // This fixture's direct DDL bypasses the server: refresh its catalog after all metadata updates.
  const renamedCatalog = await p.request.get(url + '/api/catalog?fresh=1');
  expect(renamedCatalog.status()).toBe(200);
  expect(Object.keys((await renamedCatalog.json()).tables)).toContain('art_copy.paintings');
  await p.goto(url + '/#/art_copy/paintings');
  expect((await one(`SELECT last_result FROM tabella.connections WHERE name = 'Studio Baserow'`)).last_result).toBe('Imported 2 tables, 5 records');
  expect((await one(`SELECT detail FROM tabella.admin_log WHERE action = 'Saved an import connection'`)).detail).not.toHaveProperty('token');
  const cols = Object.fromEntries((await db.query(`SELECT column_name, format_type(atttypid, atttypmod) t FROM information_schema.columns c JOIN pg_attribute a ON a.attrelid='art_copy.paintings'::regclass AND a.attname=c.column_name WHERE table_schema='art_copy' AND table_name='paintings'`)).rows.map(r => [r.column_name, r.t]));
  expect(cols).toEqual({ id: 'bigint', name: 'text', status: 'text', themes: 'text[]', price: 'numeric', commission: 'boolean', painted: 'date', image: 'jsonb', label: 'text' });
  const heron = await one(`SELECT name, status, themes, price::text, commission, painted::text, label, image FROM art_copy.paintings WHERE name='Heron'`);
  expect(heron).toMatchObject({ status: 'Available', themes: ['Sea', 'Birds'], price: '120.50', commission: true, painted: '2024-02-29', label: 'Heron (Available)' });
  expect(heron.image[0]).toMatchObject({ visible_name: 'heron.png', mime_type: 'image/png', size: png.length });
  expect(fs.existsSync(path.join(out, 'files/original', heron.image[0].name))).toBe(true);
  const colors = (await one(`SELECT options FROM tabella.column_meta WHERE schema_name='art_copy' AND table_name='paintings' AND column_name='status'`)).options;
  expect(colors).toEqual([{ value: 'Sold', color: 'light-blue' }, { value: 'Available', color: 'light-cyan' }]);
  const links = (await db.query(`SELECT p.name AS painting, s.name AS show FROM art_copy.paintings_shows_links l JOIN art_copy.paintings p ON p.id = l.paintings_id JOIN art_copy.shows s ON s.id = l.shows_id ORDER BY 1, 2`)).rows;
  expect(links).toEqual([{ painting: 'Harbour', show: 'Autumn' }, { painting: 'Harbour', show: 'Spring' }, { painting: 'Heron', show: 'Spring' }]);
  expect((await db.query(`SELECT column_name, label FROM tabella.column_meta WHERE schema_name='art_copy' AND kind='link' ORDER BY table_name`)).rows.map(r => r.label)).toEqual(['Shows', 'Paintings']);
  expect((await one(`SELECT count(*)::int n FROM pg_tables WHERE schemaname='art_copy'`)).n).toBe(3);
  await p.reload(); await expect(p.locator('#record-count')).toHaveText('3 records');
  await p.screenshot({ path: path.join(out, '01-baserow-import.png') });
  check('Baserow: a wrong token explained; a saved connection keeps its token encrypted (never in the page, the API or the admin log), tests read-only, and imports; tables of one database only, every field type mapped (select colours kept, formula as text), pages of rows read, link pair becomes one link table with both labels, attachment downloaded and indexed', heron);

  // Airtable through the API
  const start = await p.request.post(url + '/api/import/source', { headers: { Origin: url }, data: { kind: 'airtable', baseId: 'appTEST1234567', token: 'pat-test', label: 'Client work' } });
  const { job } = await start.json();
  let s; for (let i = 0; i < 40; i++) { s = await (await p.request.get(url + '/api/import/jobs/' + job)).json(); if (s.state !== 'running') break; await new Promise(r => setTimeout(r, 500)); }
  expect(s.state).toBe('done'); expect(s.result).toMatchObject({ tables: 2, records: 5 });
  const proj = (await db.query(`SELECT name, fee::text, stage, jsonb_array_length(coalesce(files, '[]')) AS files FROM client_work.projects ORDER BY id`)).rows;
  expect(proj).toEqual([{ name: 'Menu', fee: '1200.50', stage: 'Doing', files: 1 }, { name: 'Sign', fee: null, stage: 'Done', files: 0 }, { name: 'Loose', fee: '5.00', stage: null, files: 0 }]);
  expect((await db.query(`SELECT c.name, p.name AS project FROM client_work.clients_projects_links l JOIN client_work.clients c ON c.id = l.clients_id JOIN client_work.projects p ON p.id = l.projects_id ORDER BY 2`)).rows).toEqual([{ name: 'Acme', project: 'Menu' }, { name: 'Acme', project: 'Sign' }]);
  expect((await one(`SELECT email FROM client_work.clients WHERE name='Acme'`)).email).toBe('hi@acme.test');
  expect((await one(`SELECT count(*)::int n, min(source) s FROM tabella.changes WHERE schema_name='client_work' AND table_name='projects'`))).toEqual({ n: 3, s: 'import' });
  check('Airtable: schema and paginated records by field id, currency, single select, attachments downloaded, linked records with their inverse as one link, history marked “import”', proj);

  // A connection without a base id: the token's bases are listed and several are imported in one go.
  const ac = await (await p.request.post(url + '/api/import/connections', { headers: { Origin: url }, data: { kind: 'airtable', name: 'All of Airtable', token: 'pat-test' } })).json();
  const seen = await (await p.request.post(url + `/api/import/connections/${ac.id}/bases`, { headers: { Origin: url }, data: {} })).json();
  expect(seen.bases.map(b => [b.id, b.name, b.tables.length])).toEqual([['appTEST1234567', 'Client work', 2], ['appEMPTY7654321', 'Scratch', 0]]);
  expect((await p.request.post(url + '/api/import/source', { headers: { Origin: url }, data: { kind: 'airtable', token: 'pat-test' } })).status()).toBe(422); // a one-off needs to say which base
  const both = await (await p.request.post(url + '/api/import/source', { headers: { Origin: url }, data: { connection: ac.id, bases: seen.bases.map(b => ({ id: b.id, name: b.name })) } })).json();
  let bs; for (let i = 0; i < 40; i++) { bs = await (await p.request.get(url + '/api/import/jobs/' + both.job)).json(); if (bs.state !== 'running') break; await new Promise(r => setTimeout(r, 500)); }
  expect(bs.state).toBe('done'); expect(bs.result).toMatchObject({ workspaces: 2, tables: 2, records: 5 });
  expect((await db.query(`SELECT label FROM tabella.workspace_meta WHERE label IN ('Client work', 'Scratch') ORDER BY created_at DESC LIMIT 3`)).rows.map(r => r.label).sort()).toEqual(['Client work', 'Client work', 'Scratch']);
  check('A connection with no base id lists every base its token can see with their tables; several chosen bases import as one workspace each');

  const nc = await (await p.request.post(url + '/api/import/source', { headers: { Origin: url }, data: { kind: 'nocodb', url: mockBase, baseId: 'pBase1', token: 'nc-test' } })).json(); // no name given: the base's own title is used
  let ns; for (let i = 0; i < 40; i++) { ns = await (await p.request.get(url + '/api/import/jobs/' + nc.job)).json(); if (ns.state !== 'running') break; await new Promise(r => setTimeout(r, 500)); }
  expect(ns.state).toBe('done');
  expect((await db.query(`SELECT name, value::text, tags, closed FROM crm.deals ORDER BY id`)).rows).toEqual([{ name: 'Big one', value: '99.5', tags: ['hot', 'new'], closed: true }, { name: 'Small', value: null, tags: [], closed: false }]);
  expect((await db.query(`SELECT c.name, d.name AS deal FROM crm.contacts_deals_links l JOIN crm.contacts c ON c.id = l.contacts_id JOIN crm.deals d ON d.id = l.deals_id ORDER BY 2`)).rows).toEqual([{ name: 'Ana', deal: 'Big one' }, { name: 'Ana', deal: 'Small' }]);
  // The link and its other end are one link table, with each side's own field name.
  expect((await db.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_schema = 'crm' AND table_name LIKE '%\\_links'`)).rows[0].n).toBe(1);
  expect((await db.query(`SELECT table_name, label FROM tabella.column_meta WHERE schema_name = 'crm' AND kind = 'link' ORDER BY table_name`)).rows).toEqual([{ table_name: 'contacts', label: 'Deals' }, { table_name: 'deals', label: 'Contact' }]);
  const scan = (await db.query(`SELECT scan FROM crm.deals WHERE name = 'Big one'`)).rows[0].scan;
  expect(scan.map(f => [f.visible_name, f.mime_type, f.size])).toEqual([['scan.png', 'image/png', png.length]]);
  expect((await db.query(`SELECT label FROM tabella.workspace_meta WHERE schema_name = 'crm'`)).rows[0].label).toBe('CRM');
  check('NocoDB: tables, columns (system and id columns skipped), multi-select from comma text, decimals, checkboxes, links read per record (a link and its other end as one link, including an end that holds a single record), attachments fetched from their signed address, and the workspace named after the base');

  expect(errors).toEqual([]);
  check('No page errors');
} catch (e) { failure = e; console.error(e); console.error(log.split('\n').slice(-15).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); mock.close(); await db.end();
  if (liveBefore === await liveFingerprint()) check('Live database schemas unchanged'); else failure ||= new Error('Live database changed');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
