// SPDX-License-Identifier: AGPL-3.0-or-later
// Comments, mentions and notifications on the disposable tabella_test database: two people talk on a record in their
// browsers; the bell tells each of them; PostgreSQL keeps comments to tables a person can read and to their own for
// changes; row rules hide a record's comments and silence its notifications; deleting a record removes its comments.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 18, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-comments-'));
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
async function asRole(role, sql) {
  try { await db.query('BEGIN'); await db.query(`SET LOCAL ROLE ${pg.escapeIdentifier(role)}`); const r = await db.query(sql); return { rows: r.rows, count: r.rowCount }; }
  catch (e) { return { error: e.code }; } finally { await db.query('ROLLBACK'); }
}

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const A = await signedIn(alice), B = await signedIn(bob), O = await signedIn(olive);
  const bobId = (await db.query(`SELECT id FROM tabella_auth."user" WHERE email = $1`, [bob.email])).rows[0].id;

  // Alice comments on an artwork and mentions Bob, choosing him from the @ picker.
  await A.goto(url + '/#/public/artworks'); await expect(A.locator('#record-count')).toHaveText('3 records');
  await A.locator('#grid .tabulator-table .tabulator-row', { hasText: 'A quieter horizon' }).locator('.tabulator-cell').first().click();
  await expect(A.locator('#comment-list')).toContainText('No comments yet');
  const area = A.locator('#comment-form textarea');
  await area.click(); await area.pressSequentially('Is the price right? @bo');
  await expect(A.locator('#mention-menu button')).toHaveText(['Bob Reader']); // only people who can read this table are offered
  await A.keyboard.press('Enter');
  await expect(area).toHaveValue('Is the price right? @Bob Reader ');
  await Promise.all([A.waitForResponse(r => r.url().includes('/api/comments/') && r.request().method() === 'POST'), A.locator('#comment-form button[type=submit]').click()]);
  await expect(A.locator('.comment')).toHaveCount(1); await expect(A.locator('.comment .mention')).toHaveText('@Bob Reader');
  const saved = (await db.query('SELECT author_role, author_name, mentions, row_id FROM tabella.comments')).rows[0];
  expect(saved).toEqual({ author_role: alice.role, author_name: 'Alice Editor', mentions: [bobId], row_id: '1' });
  check('A comment with a mention chosen from the @ picker is saved under its author’s own role');

  // Bob's bell: live, without reloading. He opens the notification, lands on the record, and replies.
  await B.goto(url + '/#/public/artworks'); await expect(B.locator('#record-count')).toHaveText('3 records');
  await expect(B.locator('#bell-count')).toHaveText('1');
  await B.locator('#bell').click();
  await expect(B.locator('.bell-item')).toContainText('Alice Editor mentioned you on A quieter horizon');
  await B.locator('.bell-item').first().click();
  await expect(B.locator('#record-comments .comment')).toContainText('Is the price right?');
  await expect(B.locator('#bell-count')).toBeHidden();
  await B.locator('#comment-form textarea').fill('It is. Sold twice at that.');
  await Promise.all([B.waitForResponse(r => r.url().includes('/api/comments/') && r.request().method() === 'POST'), B.locator('#comment-form button[type=submit]').click()]);
  await expect(A.locator('#bell-count')).toHaveText('1', { timeout: 8000 }); // pushed to Alice's open page
  await A.keyboard.press('Escape'); await expect(A.locator('#drawer')).toBeHidden(); // her record panel was still open
  await A.locator('#bell').click(); await expect(A.locator('.bell-item')).toContainText('Bob Reader replied on A quieter horizon');
  check('The person mentioned hears at once in their bell and opens the record from it; a reply notifies the earlier commenter the same way');

  // PostgreSQL's part: only readable tables, only your own comments, only your own notifications.
  expect((await B.call('GET', '/api/comments/gallery/paintings/10')).status).toBe(404);
  expect((await B.call('POST', '/api/comments/gallery/paintings/10', { body: 'hello' })).status).toBe(404);
  expect((await asRole(bob.role, `INSERT INTO tabella.comments (schema_name, table_name, row_id, author_name, body) VALUES ('gallery', 'paintings', '10', 'Bob', 'sneaked in')`)).error).toBe('42501');
  expect((await asRole(bob.role, `INSERT INTO tabella.comments (schema_name, table_name, row_id, author_role, author_name, body) VALUES ('public', 'artworks', '1', '${alice.role}', 'Alice Editor', 'forged')`)).error).toBe('42501');
  const aliceComment = (await db.query(`SELECT id FROM tabella.comments WHERE author_role = $1`, [alice.role])).rows[0].id;
  expect((await asRole(bob.role, `UPDATE tabella.comments SET body = 'rewritten' WHERE id = ${aliceComment}`)).count).toBe(0);
  expect((await asRole(bob.role, `DELETE FROM tabella.comments WHERE id = ${aliceComment}`)).count).toBe(0);
  expect((await B.call('PATCH', `/api/comments/${aliceComment}`, { body: 'rewritten' })).status).toBe(404);
  expect((await B.call('DELETE', `/api/comments/${aliceComment}`)).status).toBe(404);
  expect((await asRole(bob.role, 'SELECT count(*)::int n FROM tabella.notifications WHERE role <> current_user')).rows[0].n).toBe(0);
  expect((await asRole(alice.role, `SELECT count(*)::int n FROM tabella.comments WHERE schema_name = 'public'`)).rows[0].n).toBe(2);
  expect((await O.call('GET', '/api/comments/public/artworks/1')).status).toBe(404); // an administrator without access to the table reads nothing
  expect((await A.call('PATCH', `/api/comments/${aliceComment}`, { body: 'Is the price right? @Bob Reader (edited)' })).status).toBe(200);
  check('Comments follow the table: none for tables you can’t read, no forging an author, no changing or deleting someone else’s, and nobody sees another person’s notifications');

  // Row rules: a record hidden from Bob keeps its comments and its notifications from him.
  expect((await O.call('PUT', `/api/admin/groups/${PREFIX}g_public_reader/access`, { schema: 'public', table: 'artworks', level: 'read', limits: { hidden: [], readonly: [], rowRule: { column: 'year', op: 'is', value: '2024' } } })).status).toBe(200);
  const before = (await db.query(`SELECT count(*)::int n FROM tabella.notifications WHERE role = $1`, [bob.role])).rows[0].n;
  expect((await A.call('POST', '/api/comments/public/artworks/2', { body: 'About the 2025 piece @Bob Reader', mentions: [bobId] })).status).toBe(201);
  expect((await B.call('GET', '/api/comments/public/artworks/2')).status).toBe(404);
  await new Promise(r => setTimeout(r, 800));
  expect((await db.query(`SELECT count(*)::int n FROM tabella.notifications WHERE role = $1`, [bob.role])).rows[0].n).toBe(before);
  check('With a row rule, comments on a hidden record are not readable and a mention there notifies no one who can’t see it');

  // Deleting a record takes its comments (and their notifications) with it.
  await db.query(`INSERT INTO public.artworks (id, title, artist_id, year) VALUES (99, 'Short-lived', 1, 2024)`);
  await db.query(`GRANT DELETE ON public.artworks TO ${PREFIX}g_public_editor`);
  expect((await A.call('POST', '/api/comments/public/artworks/99', { body: 'Going soon @Bob Reader', mentions: [bobId] })).status).toBe(201);
  await expect.poll(async () => (await db.query(`SELECT count(*)::int n FROM tabella.notifications WHERE row_id = '99'`)).rows[0].n).toBe(1);
  await A.call('GET', '/api/catalog?fresh=1'); // the grant above was made behind the server's back
  expect((await A.call('DELETE', '/api/rows/public/artworks/99')).status).toBe(200);
  await expect.poll(async () => (await db.query(`SELECT (SELECT count(*) FROM tabella.comments WHERE row_id = '99')::int + (SELECT count(*) FROM tabella.notifications WHERE row_id = '99')::int AS n`)).rows[0].n).toBe(0);
  await A.goto(url + '/account'); await expect(A.locator('[data-pref=notify_email]')).toHaveValue('mentions');
  expect(errors).toEqual([]);
  check('Deleting a record removes its comments and their notifications; emailing mentions is a preference each person can switch off');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
