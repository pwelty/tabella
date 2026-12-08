// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser + PostgreSQL acceptance test. Runs only against the disposable tabella_test database, through its own
// server on TEST_PORT, and proves the live database is unchanged afterwards. Usage: npm test
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { resetTestDatabase, guard, TEST_DB, AUTHENTICATOR, PREFIX } from './testdb.mjs';
import { disableAccountRole, enableAccountRole } from '../src/access.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'acceptance-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319), url = `http://127.0.0.1:${port}`;
const checks = [], errors = [], failedRequests = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };
const poll = (fn, expected) => expect.poll(fn, { timeout: 8000 }).toEqual(expected);

// Fingerprint of the live database, so the test can prove it never wrote there. The running live server's own
// bookkeeping (job queue, sign-in sessions, change log, automation cursor) is left out: it moves on its own.
async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try {
    const tables = (await c.query(`SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema','tabella_jobs','tabella_auth') AND NOT (schemaname = 'tabella' AND tablename IN ('settings','changes','automation_runs','connections','admin_log','user_settings','views')) ORDER BY 1,2`)).rows;
    const fp = {};
    for (const t of tables) fp[`${t.schemaname}.${t.tablename}`] = (await c.query(`SELECT count(*)::int n, md5(coalesce(string_agg(md5(x::text),'' ORDER BY md5(x::text)),'')) h FROM "${t.schemaname}"."${t.tablename}" x`)).rows[0];
    return fp;
  } finally { await c.end(); }
}

const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = ''; server.stdout.on('data', d => serverLog += d); server.stderr.on('data', d => serverLog += d);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
let expectedError = false;
page.on('console', m => { if (m.type() === 'error') errors.push({ message: m.text(), expected: expectedError }); });
page.on('pageerror', e => errors.push({ message: e.message, expected: false }));
page.on('requestfailed', r => { if (!r.url().endsWith('/api/events') && !r.url().endsWith('/api/me/settings')) failedRequests.push({ url: r.url(), error: r.failure()?.errorText }); }); // by design: the live stream is cut on navigation, and “where I was” is sent as the page leaves (keepalive)
const snap = name => page.screenshot({ path: path.join(out, name + '.png'), fullPage: true });
// Rows are located by primary key, so a row is still found while its text is being edited.
const cell = async (id, field) => {
  await page.waitForFunction(id => window.tabellaGrid?.getRows('active').some(r => r.getData().id === id), id);
  const i = await page.evaluate(id => window.tabellaGrid.getRows('active').findIndex(r => r.getData().id === id), id);
  return page.locator('#grid .tabulator-table .tabulator-row').nth(i).locator(`[tabulator-field="${field}"]`);
};
// Opens a cell's editor. On a slow machine the grid may still redraw once after loading and close an editor opened
// in that moment, so open it again until its input is there.
const editCell = async (id, field) => {
  await expect(async () => { const x = await cell(id, field); await x.dblclick(); await expect(x.locator('input')).toBeVisible({ timeout: 2000 }); }).toPass({ timeout: 20000 });
  return (await cell(id, field)).locator('input');
};
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
let failure;
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const health = await (await fetch(url + '/health')).json();
  expect(health).toMatchObject({ ok: true }); expect(health).not.toHaveProperty('database'); // strangers aren't told the database's name
  expect((await one('SELECT current_database() AS d')).d).toBe(TEST_DB); check('Test server is up and the test database is the one under test', health);

  // ---- sign in ----
  const signIn = async (p, account, password = account.password) => {
    await p.goto(url + '/login');
    await p.locator('[name=email]').fill(account.email); await p.locator('[name=password]').fill(password);
    await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]);
    if (password === account.password) await p.waitForURL(url + '/');
  };
  await page.goto(url + '/'); await expect(page).toHaveURL(url + '/login');
  expect((await page.request.get(url + '/api/catalog')).status()).toBe(401);
  expect((await page.request.get(url + '/files/small/fixture-heron.png')).status()).toBe(401);
  expectedError = true;
  await signIn(page, urls.accounts.alice, 'not-the-password-123');
  await expect(page.locator('#form-error')).toContainText('don’t match');
  expectedError = false;
  await signIn(page, urls.accounts.alice); await expect(page.locator('#whoami')).toContainText('Alice Editor');
  check('Signed-out requests redirected or refused (401); wrong password refused; sign-in works');

  await page.goto(url + '/#/gallery/paintings');
  await expect(page.locator('#record-count')).toHaveText('3 records');
  await expect(page.locator('#workspace-select option')).toHaveText(['Archive', 'Gallery', 'Public']);
  await expect(page.locator('#table-nav .nav-item')).toHaveText([/Paintings$/, /Places and shows$/, /No key$/]);
  expect(await page.evaluate(() => window.tabellaGrid.getData().map(r => r.title))).toEqual(['Harbour', 'Heron at dusk', 'Untitled study']);
  await expect(page.locator('#grid .tabulator-col[tabulator-field="row_order"]')).toHaveCount(0);
  check('Discovered workspaces/tables, junction hidden, metadata order and hidden column applied');

  await expect((await cell(10, 'status')).locator('.opt.c-cyan')).toHaveText('Available');
  await expect((await cell(10, 'themes')).locator('.opt')).toHaveText(['Birds', 'Sea']);
  await expect((await cell(10, 'link:painting_places:painting_id')).locator('.link-chip')).toHaveText(['Riverside gallery', 'Spring market']);
  await expect((await cell(10, 'image')).locator('img')).toHaveAttribute('src', '/files/small/fixture-heron.png');
  expect(await (await cell(10, 'image')).locator('img').evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect((await cell(11, 'price'))).toHaveText('0.000100');
  await snap('01-grid'); check('Single/multi-select chips, ordered linked records, local thumbnail, exact numeric text');

  await (await editCell(10, 'title')).fill('Heron at dawn'); await (await cell(10, 'title')).locator('input').press('Enter').catch(() => page.keyboard.press('Enter'));
  await expect(page.locator('#save-status')).toHaveText('Saved to PostgreSQL');
  await poll(async () => (await one('SELECT title FROM gallery.paintings WHERE id=10')).title, 'Heron at dawn');
  await page.reload(); await expect((await cell(10, 'title'))).toHaveText('Heron at dawn');
  check('Inline text edit survives reload and PG readback');

  await (await editCell(10, 'price')).fill('120.105'); await page.keyboard.press('Enter');
  await poll(async () => (await one('SELECT price::text p FROM gallery.paintings WHERE id=10')).p, '120.105');
  check('Numeric edit keeps exact precision', '120.105');

  expectedError = true;
  await (await editCell(10, 'price')).fill('twelve'); await page.keyboard.press('Enter');
  await expect(page.locator('#save-status')).toContainText('Not saved'); await expect(page.locator('#toast')).toContainText('enter a number');
  await expect((await cell(10, 'price'))).toHaveText('120.105');
  expect((await one('SELECT price::text p FROM gallery.paintings WHERE id=10')).p).toBe('120.105');
  expectedError = false; check('Invalid number refused visibly; cell rolled back; PG unchanged');

  await db.query(`UPDATE gallery.paintings SET where_am_i='Changed by direct SQL' WHERE id=10`);
  expectedError = true;
  await (await editCell(10, 'where_am_i')).fill('Hallway'); await page.keyboard.press('Enter');
  await expect(page.locator('#save-status')).toContainText('changed elsewhere');
  await expect((await cell(10, 'where_am_i'))).toHaveText('Changed by direct SQL');
  expect((await one('SELECT where_am_i FROM gallery.paintings WHERE id=10')).where_am_i).toBe('Changed by direct SQL');
  expectedError = false; check('Edit over a direct-SQL change is refused (409) and the grid shows the current value');

  await (await cell(10, '__open')).locator('.row-open').click();
  await expect(page.locator('#drawer h2')).toHaveText('Heron at dawn');
  page.once('dialog', d => d.accept('Night'));
  await page.locator('#record-form [data-ms-add]').selectOption('__other');
  await expect(page.locator('#record-form .ms .opt')).toHaveText(['Birds×', 'Sea×', 'Night×']);
  await page.locator('#record-form [data-col="notes"]').fill('Saved from the drawer');
  await page.locator('#record-form [data-col="commission"]').check();
  await page.locator('#record-form button[type=submit]').click();
  await expect(page.locator('#record-notice')).toContainText('Saved to PostgreSQL');
  const saved = await one('SELECT themes, notes, commission FROM gallery.paintings WHERE id=10');
  expect(saved).toEqual({ themes: ['Birds', 'Sea', 'Night'], notes: 'Saved from the drawer', commission: true });
  await snap('02-drawer'); check('Drawer saves multi-select (new label via Other…), long text and boolean together', saved);

  await page.locator('#drawer .link-chip', { hasText: 'Riverside gallery' }).click();
  await expect(page.locator('#drawer h2')).toHaveText('Riverside gallery');
  await expect(page.locator('#drawer .link-chip', { hasText: 'Heron at dawn' })).toBeVisible();
  await page.locator('#close-drawer').click(); check('Linked-record navigation in both directions');

  // ---- saved views ----
  page.once('dialog', d => d.accept('Photos'));
  await page.locator('#view-new').click(); await page.locator('#view-menu-panel [data-action="new-gallery"]').click();
  await expect(page.locator('.view-tab.selected')).toContainText('Photos');
  await expect(page.locator('.gallery-card')).toHaveCount(3);
  expect(await page.locator('.gallery-card', { hasText: 'Heron at dawn' }).locator('img').evaluate(i => i.naturalWidth > 0)).toBe(true);
  await snap('03-gallery');
  expect((await db.query(`SELECT name, type FROM tabella.views WHERE table_name='paintings' ORDER BY position`)).rows).toEqual([{ name: 'Grid', type: 'grid' }, { name: 'Photos', type: 'gallery' }]);
  check('New gallery view saved next to the (now saved) default grid; local images on cards');
  await page.locator('.view-tab', { hasText: 'Grid' }).click(); await expect(page.locator('#grid')).toBeVisible();

  await page.locator('#search').fill('night'); await expect(page.locator('#record-count')).toHaveText('1 record of 3');
  await page.locator('#search').fill(''); await expect(page.locator('#record-count')).toHaveText('3 records');
  await page.locator('#sort').selectOption('price:desc');
  await poll(() => page.evaluate(() => window.tabellaGrid.getData().map(r => r.id)), [10, 11, 12]);
  check('Search across text and multi-select; server sort with nulls last');

  await page.locator('#filter-toggle').click(); await page.locator('#add-filter').click();
  await page.locator('#filter-panel [data-f="column"]').selectOption('status');
  await page.locator('#filter-panel [data-f="value"]').selectOption('Sold');
  await expect(page.locator('#record-count')).toHaveText('1 record of 3');
  await page.locator('#add-filter').click();
  await page.locator('#filter-panel [data-f="column"]').nth(1).selectOption('link:painting_places:painting_id');
  await page.locator('#filter-panel input[data-f="value"]').fill('river');
  await page.locator('#filter-panel [data-f="match"]').selectOption('or');
  await expect(page.locator('#record-count')).toHaveText('2 records of 3');
  await page.locator('#page-title').click();
  await page.locator('#fields-toggle').click(); await page.locator('#fields-panel [data-field="where_am_i"]').uncheck();
  await expect(page.locator('#grid .tabulator-col[tabulator-field="where_am_i"]')).toHaveCount(0);
  await page.waitForTimeout(600); await page.reload();
  await expect(page.locator('#record-count')).toHaveText('2 records of 3');
  await expect(page.locator('#grid .tabulator-col[tabulator-field="where_am_i"]')).toHaveCount(0);
  await expect(page.locator('#filter-count')).toHaveText('2');
  const savedCfg = (await one(`SELECT config FROM tabella.views WHERE table_name='paintings' AND name='Grid'`)).config;
  expect({ match: savedCfg.match, filters: savedCfg.filters, sort: savedCfg.sort, hidden: savedCfg.hidden }).toEqual({ match: 'or',
    filters: [{ column: 'status', op: 'is', value: 'Sold' }, { column: 'link:painting_places:painting_id', op: 'contains', value: 'river' }], sort: [{ column: 'price', dir: 'desc' }], hidden: ['where_am_i'] });
  check('Filters (select is, linked record contains, OR), sort and hidden field saved to the view and restored after reload', savedCfg);
  await page.locator('#filter-toggle').click();
  await page.locator('.filter-remove').first().click(); await page.locator('.filter-remove').first().click();
  await expect(page.locator('#record-count')).toHaveText('3 records');
  await page.locator('#page-title').click();
  await page.locator('#fields-toggle').click(); await page.locator('#fields-panel [data-fields="show"]').click(); await page.locator('#page-title').click();
  await page.locator('#sort').selectOption(''); await page.waitForTimeout(600);

  // ---- kanban and calendar views ----
  page.once('dialog', d => d.accept('Board'));
  await page.locator('#view-new').click(); await page.locator('#view-menu-panel [data-action="new-kanban"]').click();
  await expect(page.locator('.kcol header')).toHaveText([/No Status/, /Available/, /Sold/, /Not For Sale/]);
  await expect(page.locator('.kcol[data-value="Sold"] .kcard')).toHaveText([/Harbour/]);
  await page.locator('.kcol[data-value="Sold"] .kcard').dragTo(page.locator('.kcol[data-value="Available"]'));
  await poll(async () => (await db.query(`SELECT status FROM gallery.paintings WHERE id=11`)).rows[0].status, 'Available');
  await expect(page.locator('.kcol[data-value="Available"] .kcard')).toHaveCount(2);
  await snap('03b-kanban');
  page.once('dialog', d => d.accept('Calendar'));
  await page.locator('#view-new').click(); await page.locator('#view-menu-panel [data-action="new-calendar"]').click();
  await expect(page.locator('.calendar')).toBeVisible();
  const calId = (await one(`SELECT id FROM tabella.views WHERE table_name='paintings' AND type='calendar'`)).id;
  await page.request.patch(url + `/api/views/${calId}`, { headers: { Origin: url }, data: { config: { dateField: 'date_painted', month: '2024-02' } } });
  await page.reload();
  await expect(page.locator('.board-bar h3')).toHaveText(/February 2024/);
  await expect(page.locator('.cday[data-day="2024-02-29"] .cev')).toHaveText(['Heron at dawn']);
  await page.locator('.cday[data-day="2024-02-29"] .cev').dragTo(page.locator('.cday[data-day="2024-02-27"]'));
  await poll(async () => (await db.query(`SELECT date_painted::text d FROM gallery.paintings WHERE id=10`)).rows[0].d, '2024-02-27');
  await page.locator('[data-month="1"]').click(); await expect(page.locator('.board-bar h3')).toHaveText(/March 2024/);
  await snap('03c-calendar');
  await page.locator('.view-tab', { hasText: 'Grid' }).click(); await expect(page.locator('#grid')).toBeVisible();
  check('Kanban (columns per option; dragging a card changes the field) and calendar (records on their dates; dragging moves the date; month navigation saved in the view)');

  // ---- grouping in the grid, and a form view ----
  await page.locator('#group').selectOption('status');
  await expect(page.locator('#grid .tabulator-group')).toHaveCount(2);
  await expect(page.locator('#grid .tabulator-group').first()).toContainText('Available');
  await snap('03d-grouped');
  await page.locator('#group').selectOption(''); await expect(page.locator('#grid .tabulator-group')).toHaveCount(0);
  page.once('dialog', d => d.accept('Add a painting'));
  await page.locator('#view-new').click(); await page.locator('#view-menu-panel [data-action="new-form"]').click();
  await expect(page.locator('.rform h2')).toHaveText('Add a painting');
  await page.locator('.rform [name=title]').fill('From the form'); await page.locator('.rform [name=status]').selectOption('Sold');
  await page.locator('.rform [name=themes] input[value="Sea"]').check();
  await page.locator('.rform button[type=submit]').click();
  await expect(page.locator('#toast')).toContainText('Thanks, added');
  expect(await one(`SELECT status, themes FROM gallery.paintings WHERE title='From the form'`)).toEqual({ status: 'Sold', themes: ['Sea'] });
  await expect(page.locator('.rform [name=title]')).toHaveValue('');
  await snap('03e-form');
  await db.query(`DELETE FROM gallery.paintings WHERE title='From the form'`);
  await page.locator('.view-tab', { hasText: 'Grid' }).click(); await expect(page.locator('#grid')).toBeVisible();
  check('Grid grouped by a field with counts (saved in the view); a form view adds records with selects and multi-selects');

  await page.goto(url + '/#/archive/ledger');
  await expect(page.locator('#readonly-note')).toContainText('read-only access');
  const denied = await page.request.patch(url + '/api/rows/archive/ledger/1', { headers: { Origin: url }, data: { changes: { entry: 'NO' } } });
  expect(denied.status()).toBe(403);
  await expect(page.locator('[tabulator-field="amount"]').nth(1)).toHaveText('1000.1234');
  check('Table without UPDATE grant is read-only in UI and API', 403);

  await page.goto(url + '/#/gallery/no_key');
  await expect(page.locator('#readonly-note')).toContainText('primary key');
  check('Table without a primary key browses read-only with a reason');

  const fkOk = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: url }, data: { changes: { artist_id: '3' }, expected: { artist_id: 1 } } });
  expect(fkOk.status()).toBe(200); expect((await fkOk.json())['label:artist_id']).toBe('Ada Laurent');
  expectedError = true;
  const fkBad = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: url }, data: { changes: { artist_id: '99' } } });
  expect(fkBad.status()).toBe(422); expect((await fkBad.json()).error).toContain('linked record');
  const checkBad = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: url }, data: { changes: { year: '1200' } } });
  expect(checkBad.status()).toBe(422); expect((await checkBad.json()).error).toContain('check constraint');
  const notNull = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: url }, data: { changes: { title: null } } });
  expect(notNull.status()).toBe(422);
  const idEdit = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: url }, data: { changes: { id: '5' } } });
  expect(idEdit.status()).toBe(422);
  const badOrigin = await page.request.patch(url + '/api/rows/public/artworks/1', { headers: { Origin: 'http://evil.invalid' }, data: { changes: { title: 'NO' } } });
  expect(badOrigin.status()).toBe(403);
  expectedError = false;
  expect((await one('SELECT title, artist_id, year FROM public.artworks WHERE id=1'))).toEqual({ title: 'A quieter horizon', artist_id: 3, year: 2024 });
  check('FK edit relabels; bad FK, check, not-null, key edits and cross-origin writes refused by PG or server');

  // ---- add, link, unlink, delete (Baserow-style ids: no default, max+1; row order appended) ----
  await page.goto(url + '/#/gallery/paintings'); await expect(page.locator('#record-count')).toHaveText('3 records');
  await page.locator('#new-record').click(); await expect(page.locator('#drawer h2')).toHaveText('New painting');
  await page.locator('#record-form [data-col="title"]').fill('Night garden');
  await page.locator('#record-form [data-col="status"]').selectOption('Available');
  await page.locator('#record-form [data-ms-add]').selectOption('Sea');
  await page.locator('#record-form button[type=submit]').click();
  await expect(page.locator('#record-notice')).toContainText('Added to PostgreSQL');
  const added = await one(`SELECT id, row_order::text, title, status, themes FROM gallery.paintings WHERE title='Night garden'`);
  expect(added).toEqual({ id: 13, row_order: '4', title: 'Night garden', status: 'Available', themes: ['Sea'] });
  await expect(page.locator('#record-count')).toHaveText('4 records');
  check('New record: generated key and row order, select and multi-select set, PG readback', added);

  const linkSearch = page.locator('.link-editor [data-link-search]');
  await linkSearch.fill('river'); await page.locator('[data-link-pick]', { hasText: 'Riverside gallery' }).click();
  await expect(page.locator('.link-editor .link-chip', { hasText: 'Riverside gallery' })).toBeVisible();
  expect(await one(`SELECT painting_position, place_position FROM gallery.painting_places WHERE painting_id=13 AND place_id=2`)).toEqual({ painting_position: 1, place_position: 2 });
  await linkSearch.fill('spring'); await page.locator('[data-link-pick]', { hasText: 'Spring market' }).click();
  await expect(page.locator('.link-editor .link-chip')).toHaveCount(2);
  await page.locator('.link-editor .link-chip', { hasText: 'Spring market' }).locator('[data-unlink]').click();
  await expect(page.locator('.link-editor .link-chip')).toHaveCount(1);
  expect((await one(`SELECT count(*)::int n FROM gallery.painting_places WHERE painting_id=13`)).n).toBe(1);
  const dup = await page.request.post(url + '/api/links/gallery/paintings/13', { headers: { Origin: url }, data: { link: 'link:painting_places:painting_id', target: 2 } });
  expect(dup.status()).toBe(409);
  check('Link added with positions at the end of both lists, second link removed, duplicate refused');

  await page.locator('#record-form .ms [data-ms-remove]').first().click();
  await page.locator('#record-form button[type=submit]').click();
  await expect(page.locator('#record-notice')).toContainText('Saved to PostgreSQL');
  expect((await one(`SELECT themes FROM gallery.paintings WHERE id=13`)).themes).toEqual([]);
  check('Multi-select chip removal saves an empty list');

  page.once('dialog', d => d.accept());
  await page.locator('[data-delete-record]').click();
  await expect(page.locator('#drawer')).toBeHidden(); await expect(page.locator('#record-count')).toHaveText('3 records');
  expect((await one(`SELECT (SELECT count(*) FROM gallery.paintings WHERE id=13)::int p, (SELECT count(*) FROM gallery.painting_places WHERE painting_id=13)::int l, (SELECT count(*) FROM gallery.places)::int places`))).toEqual({ p: 0, l: 0, places: 2 });
  check('Delete after confirmation removes the record and its links, keeps linked records');

  expectedError = true;
  const noDelete = await page.request.delete(url + '/api/rows/public/artworks/2', { headers: { Origin: url } });
  expect(noDelete.status()).toBe(403);
  const missing = await page.request.post(url + '/api/rows/public/artworks', { headers: { Origin: url }, data: { values: { year: '2020' } } });
  expect(missing.status()).toBe(422); expect((await missing.json()).error).toContain('Title is required');
  const art = await page.request.post(url + '/api/rows/public/artworks', { headers: { Origin: url }, data: { values: { title: 'Serial key row', artist_id: '2' } } });
  expect(art.status()).toBe(201); expect((await art.json()).id).toBe(4);
  expectedError = false;
  check('No DELETE grant refused; missing required value refused; serial-key insert uses the PG default');

  // ---- a second account with less access: PostgreSQL decides, not the UI ----
  const bobCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const bobPage = await bobCtx.newPage();
  bobPage.on('pageerror', e => errors.push({ message: 'bob: ' + e.message, expected: false }));
  await signIn(bobPage, urls.accounts.bob); await expect(bobPage.locator('#whoami')).toContainText('Bob Reader');
  const bobCat = await (await bobPage.request.get(url + '/api/catalog')).json();
  expect(bobCat.workspaces.map(w => w.name)).toEqual(['public']);
  expect(bobCat.tables['public.artworks'].readOnlyReason).toContain('read-only');
  const bobH = { headers: { Origin: url } };
  expect((await bobPage.request.get(url + '/api/rows/gallery/paintings')).status()).toBe(404);
  expect((await bobPage.request.get(url + '/files/small/fixture-heron.png')).status()).toBe(404);
  expect((await bobPage.request.patch(url + '/api/rows/public/artworks/1', { ...bobH, data: { changes: { notes: 'bob was here' } } })).status()).toBe(403);
  expect((await bobPage.request.get(url + '/api/views/gallery/paintings')).status()).toBe(404);
  expect((await page.request.get(url + '/files/small/fixture-heron.png')).status()).toBe(200);
  await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${urls.accounts.bob.role}`);
  const sqlDenied = await db.query('SELECT 1 FROM gallery.paintings').then(() => false, e => e.code === '42501');
  await db.query('ROLLBACK');
  expect(sqlDenied).toBe(true);
  const noEscalate = await db.query(`SELECT pg_has_role('${AUTHENTICATOR}', 'tabella_test_g_gallery_editor', 'USAGE') AS u, pg_has_role('${AUTHENTICATOR}', 'tabella_test_g_gallery_editor', 'SET') AS s`);
  expect(noEscalate.rows[0]).toEqual({ u: false, s: false });
  check('Second account sees only its granted schema; other tables, files and writes refused; same denial in direct SQL; server login role holds no data rights itself');

  await disableAccountRole(db, { role: urls.accounts.bob.role, authenticator: AUTHENTICATOR });
  expect((await bobPage.request.get(url + '/api/catalog')).status()).toBe(403);
  expect((await page.request.get(url + '/api/catalog')).status()).toBe(200);
  await enableAccountRole(db, { role: urls.accounts.bob.role, authenticator: AUTHENTICATOR });
  expect((await bobPage.request.get(url + '/api/catalog')).status()).toBe(200);
  await bobPage.locator('#sign-out').click(); await expect(bobPage).toHaveURL(url + '/login');
  expect((await bobPage.request.get(url + '/api/catalog')).status()).toBe(401);
  await bobCtx.close();
  check('Disabling an account stops it on the next request (other accounts unaffected); re-enable; sign-out ends the session');

  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobile = await mobileCtx.newPage();
  mobile.on('pageerror', e => errors.push({ message: 'mobile: ' + e.message, expected: false }));
  await signIn(mobile, urls.accounts.alice); await expect(mobile.locator('#whoami')).toContainText('Alice');
  expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mobile.goto(url + '/#/gallery/paintings'); await expect(mobile.locator('#record-count')).toHaveText('3 records');
  await mobile.locator('.view-tab', { hasText: 'Photos' }).click(); await expect(mobile.locator('.gallery-card')).toHaveCount(3);
  expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mobile.screenshot({ path: path.join(out, '04-phone-gallery.png'), fullPage: true }); await mobile.close();
  check('390px gallery without page overflow (emulation only)');

  expect(errors.filter(e => !e.expected)).toEqual([]); expect(failedRequests).toEqual([]);
  check('No unexpected console/page errors or failed requests');
} catch (e) { failure = e; console.error(e); await snap('FAILURE').catch(() => {}); }
finally {
  await browser.close(); server.kill('SIGTERM'); await db.end();
  const liveAfter = await liveFingerprint();
  const liveUnchanged = JSON.stringify(liveBefore) === JSON.stringify(liveAfter);
  if (liveUnchanged) check('Live database byte-identical before and after the run'); else failure ||= new Error('Live database changed during the test run');
  const report = { passed: !failure, git: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), testDatabase: TEST_DB, checks, errors, failedRequests, failure: failure?.stack, serverLog: failure ? serverLog : undefined };
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(root, 'artifacts', 'LATEST'), path.basename(out) + '\n');
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
