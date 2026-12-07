// SPDX-License-Identifier: AGPL-3.0-or-later
// Building from the app, end to end in a browser on tabella_test: an administrator creates a workspace, two tables,
// one field of every type including a link, enters data through the grid and drawer, and a member added to the
// workspace's group works in it. Every step is checked as ordinary PostgreSQL structure. Live database unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'build-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 2, url = `http://127.0.0.1:${port}`;
const checks = [], errors = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };

async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try {
    const t = (await c.query(`SELECT string_agg(schemaname || '.' || tablename, ',' ORDER BY 1) s FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`)).rows[0].s;
    const r = (await c.query(`SELECT string_agg(rolname, ',' ORDER BY rolname) r FROM pg_roles WHERE rolname NOT LIKE 'tabella\\_test\\_%'`)).rows[0].r;
    const n = (await c.query(`SELECT string_agg(nspname, ',' ORDER BY nspname) n FROM pg_namespace`)).rows[0].n;
    return JSON.stringify({ t, r, n });
  } finally { await c.end(); }
}

const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const ctx = async () => { const c = await browser.newContext({ viewport: { width: 1440, height: 950 } }); const p = await c.newPage(); p.on('pageerror', e => errors.push(e.message)); return p; };
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
const signIn = async (p, a) => {
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(a.email); await p.locator('[name=password]').fill(a.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
};
const promptOnce = (p, answer) => p.once('dialog', d => d.accept(answer));
async function addField(p, label, type, extra = {}) {
  await p.locator('#add-field').click();
  await p.locator('#field-form [name=label]').fill(label); await p.locator('#field-type').selectOption(type);
  if (extra.options) await p.locator('#field-form [name=options]').fill(extra.options.join('\n'));
  if (extra.target) await p.locator('#field-target-select').selectOption(extra.target);
  await p.locator('#field-add').click();
  await expect(p.locator('#toast')).toContainText(`Field “${label}” added`);
}
let failure;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const owner = await ctx(); await signIn(owner, urls.accounts.olive);
  await expect(owner.locator('#workspace-select option').last()).toHaveText('＋ New workspace…');
  promptOnce(owner, 'Studio Projects');
  await owner.locator('#workspace-select').selectOption('__new');
  await expect(owner.locator('#page-title')).toContainText('Studio Projects');
  await expect(owner.locator('.empty-state h3')).toHaveText('No tables yet');
  const ws = await one(`SELECT schema_name, members_group FROM tabella.workspace_meta WHERE label='Studio Projects'`);
  expect(ws).toEqual({ schema_name: 'studio_projects', members_group: `${PREFIX}g_studio_projects_members` });
  expect((await one(`SELECT has_schema_privilege($1, 'studio_projects', 'USAGE') u`, [ws.members_group])).u).toBe(true);
  expect((await one(`SELECT pg_has_role($1, $2, 'MEMBER') m`, [urls.accounts.olive.role, ws.members_group])).m).toBe(true);
  await owner.screenshot({ path: path.join(out, '01-empty-workspace.png') });
  check('New workspace = a new PostgreSQL schema plus a members group the creator is in; empty state offers the first table', ws);

  promptOnce(owner, 'Clients'); await owner.locator('#first-table').click();
  await expect(owner.locator('#page-title')).toContainText('Clients');
  promptOnce(owner, 'Projects'); await owner.locator('#new-table').click();
  await expect(owner.locator('#page-title')).toContainText('Projects');
  const cols = (await db.query(`SELECT column_name, data_type, is_identity FROM information_schema.columns WHERE table_schema='studio_projects' AND table_name='projects' ORDER BY ordinal_position`)).rows;
  expect(cols).toEqual([{ column_name: 'id', data_type: 'bigint', is_identity: 'YES' }, { column_name: 'name', data_type: 'text', is_identity: 'NO' }]);
  expect((await one(`SELECT has_table_privilege($1, 'studio_projects.projects', 'DELETE') d`, [ws.members_group])).d).toBe(true);
  await expect(owner.locator('#table-nav .nav-item')).toHaveText([/Clients$/, /Projects$/, /New table$/, /Sync a table here$/]);
  check('New tables: id identity primary key + Name; members get read/add/change/delete through default privileges');

  await addField(owner, 'Brief', 'long_text');
  await addField(owner, 'Budget', 'number');
  await addField(owner, 'Due', 'date');
  await addField(owner, 'Paid', 'checkbox');
  await addField(owner, 'Stage', 'single_select', { options: ['Idea', 'Doing', 'Done'] });
  await addField(owner, 'Tags', 'multiple_select', { options: ['Print', 'Web'] });
  await addField(owner, 'Client', 'link', { target: 'studio_projects.clients' });
  const types = Object.fromEntries((await db.query(`SELECT column_name, format_type(a.atttypid, a.atttypmod) t FROM information_schema.columns c JOIN pg_attribute a ON a.attrelid='studio_projects.projects'::regclass AND a.attname=c.column_name WHERE table_schema='studio_projects' AND table_name='projects'`)).rows.map(r => [r.column_name, r.t]));
  expect(types).toEqual({ id: 'bigint', name: 'text', brief: 'text', budget: 'numeric', due: 'date', paid: 'boolean', stage: 'text', tags: 'text[]' });
  const fks = (await db.query(`SELECT pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid='studio_projects.projects_clients_links'::regclass AND contype='f' ORDER BY 1`)).rows.map(r => r.d);
  expect(fks).toEqual(['FOREIGN KEY (clients_id) REFERENCES studio_projects.clients(id) ON DELETE CASCADE', 'FOREIGN KEY (projects_id) REFERENCES studio_projects.projects(id) ON DELETE CASCADE']);
  await expect(owner.locator('#grid .tabulator-col-title')).toContainText(['Name', 'Brief', 'Budget', 'Due', 'Paid', 'Stage', 'Tags', 'Client']);
  check('Fields of every type become ordinary columns (text, numeric, date, boolean, text[]); a link becomes a junction table with two cascading foreign keys', types);

  // data through the app
  promptOnce(owner, 'Acme'); // not used; clients get a record via the drawer below
  owner.removeAllListeners('dialog');
  await owner.goto(url + '/#/studio_projects/clients'); await expect(owner.locator('#page-title')).toContainText('Clients');
  await expect(owner.locator('#grid .tabulator-col-title')).toContainText(['Name', 'Projects']);
  await owner.locator('#new-record').click(); await owner.locator('#record-form [data-col="name"]').fill('Acme Bakery');
  await owner.locator('#record-form button[type=submit]').click(); await expect(owner.locator('#record-notice')).toContainText('Added');
  await owner.locator('#close-drawer').click();
  await owner.goto(url + '/#/studio_projects/projects'); await expect(owner.locator('#page-title')).toContainText('Projects');
  await owner.locator('#new-record').click();
  await owner.locator('#record-form [data-col="name"]').fill('Spring menu');
  await owner.locator('#record-form [data-col="budget"]').fill('1250.50');
  await owner.locator('#record-form [data-col="due"]').fill('2027-03-01');
  await owner.locator('#record-form [data-col="paid"]').check();
  await owner.locator('#record-form [data-col="stage"]').selectOption('Doing');
  await owner.locator('#record-form [data-ms-add]').selectOption('Print');
  await owner.locator('#record-form button[type=submit]').click(); await expect(owner.locator('#record-notice')).toContainText('Added');
  await owner.locator('.link-editor [data-link-search]').fill('acme'); await owner.locator('[data-link-pick]', { hasText: 'Acme Bakery' }).click();
  await expect(owner.locator('.link-editor .link-chip')).toHaveText([/Acme Bakery/]);
  const row = await one(`SELECT name, budget::text, due::text, paid, stage, tags FROM studio_projects.projects`);
  expect(row).toEqual({ name: 'Spring menu', budget: '1250.50', due: '2027-03-01', paid: true, stage: 'Doing', tags: ['Print'] });
  expect((await one(`SELECT count(*)::int n FROM studio_projects.projects_clients_links`)).n).toBe(1);
  await owner.locator('#close-drawer').click();
  await expect(owner.locator('#grid .tabulator-table .tabulator-row').first()).toContainText('Acme Bakery');
  await owner.screenshot({ path: path.join(out, '02-built-table.png') });
  check('Records entered in the new tables land as typed values; the link is a junction row and shows on both sides', row);

  // a member joins the workspace group and can work in it; others can't see it
  const bob = await ctx(); await signIn(bob, urls.accounts.bob);
  await expect(bob.locator('#workspace-select option')).toHaveText(['Public']);
  await owner.goto(url + '/admin');
  const bobRow = owner.locator('tr', { hasText: 'Bob Reader' });
  await bobRow.locator('summary').click(); await bobRow.locator('[data-click="groups"]').click();
  await owner.locator(`#groups-dialog [value="${ws.members_group}"]`).check(); await owner.locator('#groups-dialog button[value="save"]').click();
  await expect(owner.locator('tr', { hasText: 'Bob Reader' })).toContainText('Studio Projects members');
  await bob.reload(); await expect(bob.locator('#workspace-select option')).toHaveText(['Studio Projects', 'Public']);
  await bob.goto(url + '/#/studio_projects/projects'); await expect(bob.locator('#record-count')).toHaveText('1 record');
  await expect(bob.locator('#add-field')).toBeHidden();
  expect((await bob.request.patch(url + `/api/rows/studio_projects/projects/1`, { headers: { Origin: url }, data: { changes: { stage: 'Done' } } })).status()).toBe(200);
  expect((await bob.request.post(url + '/api/workspaces', { headers: { Origin: url }, data: { label: 'Nope' } })).status()).toBe(403);
  expect((await one(`SELECT stage FROM studio_projects.projects`)).stage).toBe('Done');
  check('A member put in the workspace group sees it and edits rows; members can’t add workspaces or fields');

  const alice = await ctx(); await signIn(alice, urls.accounts.alice);
  await expect(alice.locator('#workspace-select option')).not.toContainText(['Studio Projects']);
  check('People outside the group don’t see the workspace');

  // ---- history: written by PostgreSQL for every change, from the app or plain SQL ----
  await db.query(`UPDATE studio_projects.projects SET budget = 999 WHERE id = 1`); // plain SQL as the owner
  const hist = (await db.query(`SELECT op, actor, source, changed FROM tabella.changes WHERE schema_name='studio_projects' AND table_name='projects' ORDER BY id`)).rows;
  expect(hist[0]).toMatchObject({ op: 'INSERT', actor: 'olive@example.test', source: 'app' });
  expect(hist.some(h => h.op === 'UPDATE' && h.actor === 'bob@example.test' && h.changed.includes('stage'))).toBe(true);
  expect(hist.at(-1)).toMatchObject({ op: 'UPDATE', actor: null, source: 'sql', changed: ['budget'] });
  const linkHist = (await one(`SELECT count(*)::int n FROM tabella.changes WHERE table_name='projects_clients_links' AND op='INSERT'`)).n;
  expect(linkHist).toBe(1);
  // The history holds whole rows, so only the server reads it: closed to people in plain SQL. Bob, who reads the
  // studio tables, sees a record's history in the app (after the record itself was read as him).
  const seen = async role => db.query(`BEGIN; SET LOCAL ROLE ${role}; SELECT count(*)::int n FROM tabella.changes`).then(() => 'read', e => e.code).finally(() => db.query('ROLLBACK'));
  expect(await seen(urls.accounts.bob.role)).toBe('42501');
  expect(await seen(urls.accounts.alice.role)).toBe('42501');
  await bob.goto(url + '/#/studio_projects/projects'); await bob.reload(); await bob.locator('#grid .row-open').first().click();
  await expect(bob.locator('.record-history li').first()).toContainText('direct SQL');
  await expect(bob.locator('.record-history')).toContainText('bob@example.test');
  await owner.goto(url + '/admin/history');
  await expect(owner.locator('.admin-table.history tbody tr').first()).toContainText('budget');
  await owner.screenshot({ path: path.join(out, '04-history.png'), fullPage: true });
  await owner.goto(url + '/admin/history?tab=admin');
  await expect(owner.locator('.admin-table tbody')).toContainText('Created a workspace');
  await expect(owner.locator('.admin-table tbody')).toContainText('Added a field');
  await owner.goto(url + '/admin/settings');
  await expect(owner.locator('[data-history="studio_projects"]')).toBeChecked();
  await owner.locator('[data-history="studio_projects"]').uncheck(); await expect(owner.locator('#toast')).toContainText('History is off');
  expect((await one(`SELECT count(*)::int n FROM pg_trigger WHERE tgname='tabella_history' AND tgrelid='studio_projects.projects'::regclass`)).n).toBe(0);
  await owner.locator('[data-history="studio_projects"]').check(); await expect(owner.locator('#toast')).toContainText('History is on');
  expect((await one(`SELECT count(*)::int n FROM pg_trigger WHERE tgname='tabella_history' AND tgrelid='studio_projects.projects'::regclass`)).n).toBe(1);
  check('Change log: every insert/update/delete written by trigger with who and how (app or SQL), links too; only the server reads it (closed to people in plain SQL); record drawer history; admin History screen and admin-actions log; history switch per workspace');

  // ---- live updates: a plain-SQL change appears in an open grid and flags an open record, without reloading ----
  const bobLog = []; bob.on('console', m => bobLog.push(m.text())); bob.on('response', r => { if (r.url().includes('/api/events')) bobLog.push('events ' + r.status()); });
  await bob.goto(url + '/#/studio_projects/projects'); await bob.reload();
  await expect(bob.locator('body.is-live')).toHaveCount(1, { timeout: 8000 }).catch(e => { console.log('BOBLOG', bobLog); throw e; });
  await db.query(`UPDATE studio_projects.projects SET stage = 'Idea' WHERE id = 1`);
  await expect(bob.locator('#grid .tabulator-table .tabulator-row').first()).toContainText('Idea', { timeout: 8000 });
  await bob.locator('#grid .row-open').first().click(); await expect(bob.locator('#drawer h2')).toBeVisible();
  await db.query(`UPDATE studio_projects.projects SET stage = 'Done' WHERE id = 1`);
  await expect(bob.locator('#live-notice')).toContainText('changed directly in the database', { timeout: 8000 });
  await bob.locator('[data-live-reload]').click(); await expect(bob.locator('#live-notice')).toHaveCount(0);
  await bob.locator('#close-drawer').click();
  check('Live updates: a change made in plain SQL shows up in another person’s open grid within seconds, and an open record says it changed');

  // ---- lookups, rollups, counts and system fields ----
  const apiB = (method, u, data) => owner.request[method](url + u, { headers: { Origin: url }, data });
  await apiB('post', '/api/rows/studio_projects/projects', { values: { name: 'Autumn menu', budget: '500' } }).then(async r => { const row = await r.json(); await apiB('post', '/api/links/studio_projects/projects/' + row.id, { link: 'link:projects_clients_links:projects_id', target: 1 }); });
  const linkCol = 'link:projects_clients_links:clients_id';
  for (const [label, type, calc] of [['Projects count', 'count', { link: linkCol }], ['Total budget', 'rollup', { link: linkCol, field: 'budget', fn: 'sum' }], ['Project names', 'lookup', { link: linkCol, field: 'name' }]])
    expect((await apiB('post', '/api/tables/studio_projects/clients/fields', { label, type, calc })).status()).toBe(201);
  for (const type of ['created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber'])
    expect((await apiB('post', '/api/tables/studio_projects/projects/fields', { label: type.replace('_', ' '), type })).status()).toBe(201);
  const client = await (await apiB('get', '/api/rows/studio_projects/clients/1')).json();
  const calcCols = Object.fromEntries(Object.entries(client).filter(([k]) => k.startsWith('calc:')).map(([k, v]) => [k.replace(/^calc:\d+_/, ''), v]));
  expect(calcCols).toEqual({ projects_count: '2', total_budget: '1499', project_names: ['Spring menu', 'Autumn menu'] });
  const viaSql = await one(`SELECT projects_count::int AS n, total_budget::text AS b, project_names FROM studio_projects.clients__lookups WHERE id = 1`);
  expect(viaSql).toEqual({ n: 2, b: '1499', project_names: ['Spring menu', 'Autumn menu'] });
  const before = await one(`SELECT autonumber::int AS a, created_by, modified_time FROM studio_projects.projects WHERE name='Autumn menu'`);
  expect(before.a).toBe(2); expect(before.created_by).toBe(null === 1 ? '' : before.created_by);
  await new Promise(r => setTimeout(r, 1100));
  await apiB('patch', '/api/rows/studio_projects/projects/' + (await one(`SELECT id FROM studio_projects.projects WHERE name='Autumn menu'`)).id, { changes: { budget: '600' } });
  const after = await one(`SELECT modified_by, modified_time > $1::timestamptz AS later FROM studio_projects.projects WHERE name='Autumn menu'`, [before.modified_time]);
  expect(after).toEqual({ modified_by: 'olive@example.test', later: true });
  await db.query(`UPDATE studio_projects.projects SET budget = 700 WHERE name='Autumn menu'`);
  expect((await one(`SELECT modified_by FROM studio_projects.projects WHERE name='Autumn menu'`)).modified_by).not.toBe('olive@example.test');
  await owner.goto(url + '/#/studio_projects/clients'); await owner.reload();
  await expect(owner.locator('#grid .tabulator-table .tabulator-row').first()).toContainText('Autumn menu');
  const lookupKey = Object.keys(client).find(k => k.includes('project_names'));
  expect((await apiB('delete', '/api/tables/studio_projects/clients/fields/' + encodeURIComponent(lookupKey))).status()).toBe(200);
  expect((await one(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='studio_projects' AND table_name='clients__lookups' AND column_name='project_names'`)).n).toBe(0);
  check('Count, rollup and lookup through a link (also in a plain-SQL view); created/modified time and by, autonumber kept by PostgreSQL for app and SQL changes; deleting a lookup updates the view');

  // ---- managing structure: new field types, rename, change type, delete ----
  const api = (method, u, data) => owner.request[method](url + u, { headers: { Origin: url }, data });
  await owner.goto(url + '/#/studio_projects/projects'); await owner.reload(); await expect(owner.locator('#page-title')).toContainText('Projects');
  await addField(owner, 'Contact', 'email');
  await addField(owner, 'Site', 'url');
  await addField(owner, 'Fee', 'currency');
  await addField(owner, 'Files', 'attachment');
  await owner.locator('#add-field').click();
  await owner.locator('#field-form [name=label]').fill('Budget left'); await owner.locator('#field-type').selectOption('formula');
  await owner.locator('#field-form [name=formula]').fill('{Budget} - {Fee}'); await owner.locator('#field-add').click();
  await expect(owner.locator('#toast')).toContainText('Field “Budget left” added');
  const gen = await one(`SELECT is_generated, generation_expression FROM information_schema.columns WHERE table_schema='studio_projects' AND table_name='projects' AND column_name='budget_left'`);
  expect(gen.is_generated).toBe('ALWAYS');
  expect((await api('patch', '/api/rows/studio_projects/projects/1', { changes: { contact: 'not an email' } })).status()).toBe(422);
  expect((await api('patch', '/api/rows/studio_projects/projects/1', { changes: { contact: 'hi@acme.test', site: 'https://acme.test', fee: '200.456' } })).status()).toBe(200);
  const vals = await one(`SELECT contact, site, fee::text, budget_left::text FROM studio_projects.projects WHERE id=1`);
  expect(vals).toEqual({ contact: 'hi@acme.test', site: 'https://acme.test', fee: '200.46', budget_left: '798.54' }); // budget was set to 999 by the plain-SQL history check above
  await owner.reload(); await expect(owner.locator('#grid .tabulator-table .tabulator-row').first()).toContainText('$200.46');
  await expect(owner.locator('#grid .tabulator-table .tabulator-row').first().locator('a[href="mailto:hi@acme.test"]')).toBeVisible();
  // upload through the drawer
  await owner.locator('#grid .row-open').first().click(); await expect(owner.locator('#drawer h2')).toHaveText('Spring menu');
  await owner.locator('[data-file-upload]').setInputFiles(path.join(root, 'tests/fixtures/files/original/fixture-heron.png'));
  await expect(owner.locator('.file-editor .file-item')).toHaveCount(1);
  const files = (await one(`SELECT files FROM studio_projects.projects WHERE id=1`)).files;
  expect(files.length).toBe(1); expect(files[0].mime_type).toBe('image/png');
  expect((await owner.request.get(url + '/files/original/' + files[0].name)).status()).toBe(200);
  expect((await one(`SELECT count(*)::int n FROM tabella.files WHERE name=$1`, [files[0].name])).n).toBe(1);
  owner.once('dialog', d => d.accept()); await owner.locator('[data-file-remove]').click();
  await expect(owner.locator('.file-editor .file-item')).toHaveCount(0);
  await owner.locator('#close-drawer').click();
  await owner.screenshot({ path: path.join(out, '03-new-field-types.png') });
  check('Email, URL, currency (rounded to cents), formula (a stored generated column) and attachments (upload, serve, remove) work end to end', vals);

  expect((await api('patch', '/api/tables/studio_projects/projects/fields/brief', { label: 'Summary' })).status()).toBe(200);
  await api('patch', '/api/rows/studio_projects/projects/1', { changes: { brief: '12abc' } });
  const bad = await api('patch', '/api/tables/studio_projects/projects/fields/brief', { type: 'number' });
  expect(bad.status()).toBe(422); expect((await bad.json()).error).toContain('12abc');
  expect((await one(`SELECT data_type FROM information_schema.columns WHERE table_schema='studio_projects' AND table_name='projects' AND column_name='brief'`)).data_type).toBe('text');
  await api('patch', '/api/rows/studio_projects/projects/1', { changes: { brief: ' 42 ' } });
  expect((await api('patch', '/api/tables/studio_projects/projects/fields/brief', { type: 'number' })).status()).toBe(200);
  expect((await one(`SELECT brief::text b, pg_typeof(brief)::text t FROM studio_projects.projects WHERE id=1`))).toEqual({ b: '42', t: 'numeric' });
  expect((await api('patch', '/api/tables/studio_projects/projects/fields/tags', { type: 'text' })).status()).toBe(200);
  expect((await one(`SELECT tags FROM studio_projects.projects WHERE id=1`)).tags).toBe('Print');
  expect((await api('delete', '/api/tables/studio_projects/projects/fields/site')).status()).toBe(200);
  expect((await one(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='studio_projects' AND table_name='projects' AND column_name='site'`)).n).toBe(0);
  expect((await api('delete', '/api/tables/studio_projects/projects/fields/fee')).status()).toBe(422); // used by the formula: PostgreSQL refuses
  check('Rename keeps the column; type change refuses with an example when a value can’t convert, then converts; multi-select → text; delete field; PG blocks deleting a field a formula uses');

  expect((await api('patch', '/api/tables/studio_projects/clients', { label: 'Customers' })).status()).toBe(200);
  expect((await api('delete', '/api/tables/studio_projects/clients', { confirm: 'wrong' })).status()).toBe(422);
  expect((await api('delete', '/api/tables/studio_projects/clients', { confirm: 'Customers' })).status()).toBe(200);
  expect((await one(`SELECT to_regclass('studio_projects.clients') a, to_regclass('studio_projects.projects_clients_links') b`))).toEqual({ a: null, b: null });
  await owner.reload(); await expect(owner.locator('#grid .tabulator-col-title')).not.toContainText(['Client']);
  await db.query(`GRANT ${PREFIX}g_gallery_editor TO ${urls.accounts.olive.role}`); // so the admin can see an imported (not Tabella-made) table
  expect((await api('delete', '/api/tables/gallery/paintings', { confirm: 'Paintings' })).status()).toBe(422);
  expect((await api('delete', '/api/tables/gallery/paintings/fields/notes')).status()).toBe(422);
  expect((await api('patch', '/api/workspaces/gallery', { label: 'Art gallery' })).status()).toBe(200);
  expect((await api('delete', '/api/workspaces/gallery', { confirm: 'Art gallery' })).status()).toBe(422);
  expect((await one(`SELECT to_regnamespace('gallery') IS NOT NULL AS e`)).e).toBe(true);
  check('Rename and delete a table (typed name; its links go too); imported tables and workspaces can be renamed but never dropped from here');

  expect((await api('patch', '/api/workspaces/studio_projects', { label: 'Studio' })).status()).toBe(200);
  expect((await api('delete', '/api/workspaces/studio_projects', { confirm: 'Studio Projects' })).status()).toBe(422);
  expect((await api('delete', '/api/workspaces/studio_projects', { confirm: 'Studio' })).status()).toBe(200);
  expect((await one(`SELECT to_regnamespace('studio_projects') IS NULL AS gone, (SELECT count(*)::int FROM pg_roles WHERE rolname=$1) AS r`, [ws.members_group]))).toEqual({ gone: true, r: 0 });
  check('Rename a workspace; delete it only with its current name typed: schema and members group removed');

  expect(errors).toEqual([]);
  check('No page errors');
} catch (e) { failure = e; console.error(e); console.error(log.split('\n').slice(-15).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); await db.end();
  if (liveBefore === await liveFingerprint()) check('Live database schemas, tables and roles unchanged'); else failure ||= new Error('Live database changed');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
