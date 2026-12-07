// SPDX-License-Identifier: AGPL-3.0-or-later
// Account lifecycle, end to end in a browser, on the disposable tabella_test database with no accounts at start:
// first-run setup → invite (link) → accept → groups decide access → sign-up modes → disable/enable → reset link →
// my account (name, password) → group access matrix → delete account. Proves the live database is unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX, AUTHENTICATOR } from './testdb.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'accounts-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 1, url = `http://127.0.0.1:${port}`;
const checks = [], errors = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };

async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try {
    const tables = (await c.query(`SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema','tabella_jobs','tabella_auth') AND NOT (schemaname = 'tabella' AND tablename IN ('settings','changes','automation_runs','connections','admin_log','user_settings','views','mailbox','mail_seen','mail_forms','mail_keys')) ORDER BY 1,2`)).rows;
    const fp = {};
    for (const t of tables) fp[`${t.schemaname}.${t.tablename}`] = (await c.query(`SELECT count(*)::int n, md5(coalesce(string_agg(md5(x::text),'' ORDER BY md5(x::text)),'')) h FROM "${t.schemaname}"."${t.tablename}" x`)).rows[0];
    fp.roles = (await c.query(`SELECT string_agg(rolname, ',' ORDER BY rolname) r FROM pg_roles WHERE rolname NOT LIKE 'tabella\\_test\\_%'`)).rows[0].r;
    return fp;
  } finally { await c.end(); }
}

const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase({ accounts: false });
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: '', BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const ctx = async () => { const c = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const p = await c.newPage(); p.on('pageerror', e => errors.push(e.message)); return p; };
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
const H = { headers: { Origin: url } };
const signIn = async (p, email, password) => {
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(email); await p.locator('[name=password]').fill(password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]);
};
async function acceptLink(link, name, password) {
  const p = await ctx();
  await p.goto(link); await expect(p.locator('h1')).toContainText(name === 'invite' ? 'Welcome' : 'Choose a new password');
  await p.locator('[name=password]').fill(password); await p.locator('[name=confirm]').fill(password);
  await p.locator('form button').click(); await p.waitForURL(/\/login\?reset=1/);
  return p;
}
let failure;
try {
  for (let i = 0; i < 60 && !/setup\?token=/.test(log); i++) await new Promise(r => setTimeout(r, 200));
  const setupUrl = log.match(/(http:\/\/\S+\/setup\?token=\S+)/)?.[1];
  expect(setupUrl).toBeTruthy();
  expect((await one(`SELECT length(secret) n FROM tabella_auth.instance`)).n).toBeGreaterThanOrEqual(64);
  check('Fresh install: schema migrated at start-up, session secret generated, one-time setup link printed', setupUrl.replace(/token=.*/, 'token=…'));

  const owner = await ctx();
  // On the machine itself, opening Tabella goes straight to setup; no link needed.
  await owner.goto(url + '/'); await expect(owner).toHaveURL(url + '/setup'); await expect(owner.locator('h1')).toHaveText(/Set up/);
  await owner.locator('[name=name]').fill('Olive Owner'); await owner.locator('[name=email]').fill('olive@example.test'); await owner.locator('[name=password]').fill('owner-password-1');
  await owner.locator('form button').click(); await owner.waitForURL(url + '/');
  await expect(owner.locator('#workspace-select option:not([value^="__"])')).toHaveText(['Archive', 'Gallery', 'Public']);
  const ownerRow = await one(`SELECT role, "pgRole" FROM tabella_auth."user" WHERE email='olive@example.test'`);
  expect(ownerRow.role).toBe('admin');
  expect((await (await fetch(url + '/setup', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ token: setupUrl.split('token=')[1], name: 'X', email: 'x@example.test', password: 'xxxxxxxxxxxx' }) })).status)).toBe(403);
  check('Opening Tabella on the machine goes straight to setup; first administrator created with full access to existing data; the link then stops working', ownerRow);

  // ---- invite ----
  await owner.goto(url + '/admin'); await expect(owner.locator('h1')).toContainText('Users');
  const invite = owner.locator('form[data-action="invite"]');
  await invite.locator('[name=name]').fill('Bea Member'); await invite.locator('[name=email]').fill('bea@example.test');
  await invite.locator(`[name=groups][value="${PREFIX}g_public_reader"]`).check();
  await invite.locator('button[type=submit]').click();
  const link = await owner.locator('#invite-link').inputValue();
  expect(link).toMatch(/\/api\/auth\/reset-password\/.+invite%3D1|invite=1/);
  await owner.screenshot({ path: path.join(out, '01-invite.png'), fullPage: true });
  await owner.reload(); await expect(owner.locator('tr', { hasText: 'Bea Member' })).toContainText('Invited');
  const bea = await acceptLink(link, 'invite', 'bea-password-123');
  await signIn(bea, 'bea@example.test', 'bea-password-123'); await bea.waitForURL(url + '/');
  await expect(bea.locator('#workspace-select option')).toHaveText(['Public']);
  expect((await bea.request.get(url + '/admin')).url()).toBe(url + '/account');
  expect((await bea.request.post(url + '/api/admin/users', { ...H, data: { name: 'Mallory', email: 'm@example.test' } })).status()).toBe(403);
  check('Invite with groups → link → choose password → sign in; sees only the invited group’s schema; non-admins can’t reach admin pages or actions');

  // ---- access matrix: owner grants edit on public.artworks to Public readers; Bea can now edit ----
  const first = await bea.request.patch(url + '/api/rows/public/artworks/1', { ...H, data: { changes: { notes: 'by bea' } } });
  expect(first.status()).toBe(403);
  await owner.goto(url + `/admin/groups/${PREFIX}g_public_reader`);
  await Promise.all([owner.waitForResponse(r => r.url().includes('/access') && r.request().method() === 'PUT'), owner.locator('select[data-schema="public"][data-table="artworks"]').selectOption('edit')]);
  await expect(owner.locator('#toast')).toContainText('Access saved');
  await owner.screenshot({ path: path.join(out, '02-group-access.png'), fullPage: true });
  expect((await one(`SELECT has_table_privilege('${PREFIX}g_public_reader', 'public.artworks', 'UPDATE') u, has_table_privilege('${PREFIX}g_public_reader', 'public.artworks', 'DELETE') d`))).toEqual({ u: true, d: false });
  expect((await bea.request.patch(url + '/api/rows/public/artworks/1', { ...H, data: { changes: { notes: 'by bea' } } })).status()).toBe(200);
  await Promise.all([owner.waitForResponse(r => r.url().includes('/access') && r.request().method() === 'PUT'), owner.locator('select[data-schema="public"][data-table="artworks"]').selectOption('read')]);
  const last = await bea.request.patch(url + '/api/rows/public/artworks/1', { ...H, data: { changes: { notes: 'again' } } });
  expect(last.status()).toBe(403);
  check('Group access screen grants and revokes real PostgreSQL privileges; the member feels it on the next request');

  // ---- groups: create, assign, delete ----
  await owner.goto(url + '/admin/groups');
  await owner.locator('form[data-action="new-group"] [name=label]').fill('Archive team'); await owner.locator('form[data-action="new-group"] button').click();
  await owner.waitForURL(url + `/admin/groups/${PREFIX}g_archive_team`);
  await owner.locator('select[data-schema-level="archive"]').selectOption('read');
  await expect(owner.locator('select[data-schema="archive"][data-table="ledger"]')).toHaveValue('read');
  await owner.goto(url + '/admin');
  const beaRow = owner.locator('tr', { hasText: 'Bea Member' });
  await beaRow.locator('summary').click(); await beaRow.locator('[data-click="groups"]').click();
  await owner.locator(`#groups-dialog [value="${PREFIX}g_archive_team"]`).check(); await owner.locator('#groups-dialog button[value="save"]').click();
  await expect(owner.locator('tr', { hasText: 'Bea Member' })).toContainText('Archive team');
  await bea.reload(); await expect(bea.locator('#workspace-select option')).toHaveText(['Archive', 'Public']);
  await owner.goto(url + `/admin/groups/${PREFIX}g_archive_team`);
  owner.once('dialog', d => d.accept()); await owner.locator('[data-click="delete-group"]').click(); await owner.waitForURL(url + '/admin/groups');
  expect((await one(`SELECT count(*)::int n FROM pg_roles WHERE rolname='${PREFIX}g_archive_team'`)).n).toBe(0);
  expect((await one(`SELECT count(*)::int n FROM archive.ledger`)).n).toBe(1);
  await bea.reload(); await expect(bea.locator('#workspace-select option')).toHaveText(['Public']);
  check('Create a group, give it a whole workspace, add a person (they see it), delete the group (they lose it; data untouched)');

  // ---- sign-up modes ----
  const visitor = await ctx();
  await visitor.goto(url + '/signup'); await expect(visitor).toHaveURL(url + '/login');
  expect((await visitor.request.post(url + '/api/auth/sign-up/email', { ...H, data: { name: 'Cy', email: 'cy@example.test', password: 'cy-password-123' } })).status()).toBe(403);
  for (const variant of ['/api/auth/sign-up/email/', '/api/auth//sign-up/email', '/api/auth/Sign-Up/email', '/api/auth/sign-up//email', '/api/auth/sign-up/email/.']) // spellings the auth library's router would forgive
    expect((await visitor.request.post(url + variant, { ...H, data: { name: 'Cy', email: 'cy@example.test', password: 'cy-password-123' } })).status(), variant).toBeGreaterThanOrEqual(403);
  expect((await db.query(`SELECT count(*)::int n FROM tabella_auth."user" WHERE email = 'cy@example.test'`)).rows[0].n).toBe(0);
  await owner.goto(url + '/admin/settings');
  await owner.locator('[name=signup][value=open]').check(); await owner.locator(`[name=default_groups][value="${PREFIX}g_archive_reader"]`).check();
  await owner.locator('form[data-action="settings"] button').click(); await expect(owner.locator('#toast')).toContainText('Settings saved');
  await visitor.goto(url + '/login'); await visitor.locator('a[href="/signup"]').click();
  await visitor.locator('[name=name]').fill('Cy Visitor'); await visitor.locator('[name=email]').fill('cy@example.test'); await visitor.locator('[name=password]').fill('cy-password-123');
  await visitor.locator('form button').click(); await visitor.waitForURL(url + '/');
  await expect(visitor.locator('#workspace-select option')).toHaveText(['Archive']);
  const cy = await one(`SELECT role, "pgRole" FROM tabella_auth."user" WHERE email='cy@example.test'`);
  expect(cy.role).toBe('user'); expect(cy.pgRole).toMatch(new RegExp(`^${PREFIX}u_cy_[0-9a-f]{6}$`));
  await owner.locator('[name=signup][value=closed]').check(); await owner.locator('form[data-action="settings"] button').click(); await expect(owner.locator('#toast')).toContainText('Settings saved');
  check('Sign-up closed by default (page and API refuse); opened in Settings, a visitor signs up and lands in the default group; closed again', cy);

  // ---- disable / enable, reset link ----
  await owner.goto(url + '/admin');
  owner.once('dialog', d => d.accept());
  await owner.locator('tr', { hasText: 'Bea Member' }).locator('summary').click(); await owner.locator('tr', { hasText: 'Bea Member' }).locator('[data-click="disable"]').click();
  await expect(owner.locator('tr', { hasText: 'Bea Member' })).toContainText('Disabled');
  expect((await bea.request.get(url + '/api/catalog')).status()).toBe(401);
  const beaRole = (await one(`SELECT "pgRole" FROM tabella_auth."user" WHERE email='bea@example.test'`)).pgRole;
  expect((await one(`SELECT pg_has_role('${AUTHENTICATOR}', '${beaRole}', 'SET') s`)).s).toBe(false);
  const again = await ctx(); await signIn(again, 'bea@example.test', 'bea-password-123'); await expect(again.locator('#form-error')).toContainText('disabled');
  await owner.locator('tr', { hasText: 'Bea Member' }).locator('summary').click(); await owner.locator('tr', { hasText: 'Bea Member' }).locator('[data-click="enable"]').click();
  await expect(owner.locator('tr', { hasText: 'Bea Member' })).toContainText('Active');
  await owner.locator('tr', { hasText: 'Bea Member' }).locator('summary').click(); await owner.locator('tr', { hasText: 'Bea Member' }).locator('[data-click="link"]').click();
  const resetLink = await owner.locator('#invite-link').inputValue();
  const bea2 = await acceptLink(resetLink, 'reset', 'bea-new-password-1');
  await signIn(bea2, 'bea@example.test', 'bea-new-password-1'); await bea2.waitForURL(url + '/');
  check('Disable signs them out and removes the server’s right to act as them; they can’t sign in; enable; admin-made reset link sets a new password');

  // ---- my account ----
  // Signed in days ago, as most people are: the page still opens and lists where they're signed in.
  await db.query(`UPDATE tabella_auth.session SET "createdAt" = now() - interval '3 days'`);
  const stale = await bea2.goto(url + '/account');
  expect(stale.status()).toBe(200); await expect(bea2.locator('body')).not.toContainText('Session is not fresh');
  await expect(bea2.locator('section', { hasText: 'Where you’re signed in' }).locator('tbody tr').first()).toContainText('this one');
  await bea2.locator('form[data-action="profile"] [name=name]').fill('Bea Renamed'); await bea2.locator('form[data-action="profile"] button').click();
  await expect(bea2.locator('#toast')).toContainText('Saved');
  await bea2.locator('[name=current]').fill('bea-new-password-1'); await bea2.locator('form[data-action="password"] [name=password]').fill('bea-third-password'); await bea2.locator('form[data-action="password"] button').click();
  await expect(bea2.locator('#toast')).toContainText('Password changed');
  expect((await one(`SELECT name FROM tabella_auth."user" WHERE email='bea@example.test'`)).name).toBe('Bea Renamed');
  await bea2.screenshot({ path: path.join(out, '03-account.png'), fullPage: true });
  const bea3 = await ctx(); await signIn(bea3, 'bea@example.test', 'bea-third-password'); await bea3.waitForURL(url + '/');
  await bea3.goto(url + '/forgot'); await expect(bea3.locator('main')).toContainText('Ask an administrator');
  check('My account opens days after signing in and lists the devices; rename, change password (works at next sign-in); forgot-password explains the admin link when email isn’t configured');

  // ---- delete account; can't act on yourself ----
  expect((await owner.request.post(url + `/api/admin/users/${(await one(`SELECT id FROM tabella_auth."user" WHERE email='olive@example.test'`)).id}/disable`, H)).status()).toBe(422);
  await owner.goto(url + '/admin');
  owner.once('dialog', d => d.accept());
  await owner.locator('tr', { hasText: 'Cy Visitor' }).locator('summary').click(); await owner.locator('tr', { hasText: 'Cy Visitor' }).locator('[data-click="remove"]').click();
  await expect(owner.locator('tr', { hasText: 'Cy Visitor' })).toHaveCount(0);
  expect((await one(`SELECT count(*)::int n FROM pg_roles WHERE rolname=$1`, [cy.pgRole])).n).toBe(0);
  await owner.screenshot({ path: path.join(out, '04-users.png'), fullPage: true });
  check('Delete an account removes its sign-in and its PostgreSQL role; admins can’t disable themselves');

  expect(errors).toEqual([]);
  check('No page errors');
} catch (e) { failure = e; console.error(e); console.error(log.split('\n').slice(-20).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); await db.end();
  const same = JSON.stringify(liveBefore) === JSON.stringify(await liveFingerprint());
  if (same) check('Live database and its roles unchanged'); else failure ||= new Error('Live database changed during the run');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
