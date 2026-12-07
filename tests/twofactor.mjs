// SPDX-License-Identifier: AGPL-3.0-or-later
// Two-step sign-in, end to end in a browser on the disposable tabella_test database: turn it on from My account
// (QR code, key, backup codes, confirm with a code), sign in with a code, refuse a wrong one, sign in with a backup
// code (once only), and an administrator turning it off for someone who lost their phone.
import { chromium, expect } from '@playwright/test';
import { createOTP } from '@better-auth/utils/otp';
import pg from 'pg';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 8, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
// The app shows the key base32-encoded, as authenticator apps expect; the library's helper takes the raw key.
const base32 = s => { let bits = ''; for (const ch of s.replace(/=+$/, '').toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
  return Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2))).toString('latin1'); };
const pause = ms => new Promise(r => setTimeout(r, ms));
const urls = await resetTestDatabase();
const { alice, olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-2fa-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const page = async () => { const p = await (await browser.newContext()).newPage(); p.on('pageerror', e => errors.push(e.message)); return p; };
async function passwordStep(p, a) {
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(a.email); await p.locator('[name=password]').fill(a.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]);
}
async function codeStep(p, code, backup = false) {
  await p.locator('#code-form [name=code]').fill(code);
  if (backup) await p.locator('#code-form [name=backup]').check();
  await Promise.all([p.waitForResponse(r => r.url().includes('/api/auth/two-factor/verify')), p.locator('#code-form button').click()]);
}

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await pause(150);

  // Turn it on.
  const p = await page();
  await passwordStep(p, alice); await p.waitForURL(url + '/');
  await p.goto(url + '/account');
  await expect(p.locator('#two-factor')).toContainText('Off.');
  await p.locator('[data-action=tfa-enable] [name=password]').fill(alice.password);
  await p.locator('[data-action=tfa-enable] button').click();
  await expect(p.locator('.tfa-qr svg')).toBeVisible();
  const secret = base32((await p.locator('.tfa-secret').textContent()).trim());
  const codes = (await p.locator('.tfa-codes').textContent()).trim().split('\n');
  expect(codes.length).toBe(10);
  expect((await db.query(`SELECT "twoFactorEnabled" FROM tabella_auth."user" WHERE email = $1`, [alice.email])).rows[0].twoFactorEnabled).toBeFalsy(); // not until confirmed
  await p.locator('[data-action=tfa-verify] [name=code]').fill(await createOTP(secret).totp());
  const [vr] = await Promise.all([p.waitForResponse(r => r.url().endsWith('/two-factor/verify-totp')), p.locator('[data-action=tfa-verify] button').click()]);
  if (!vr.ok()) throw new Error('verify-totp ' + vr.status() + ' ' + await vr.text());
  await expect(p.locator('#two-factor .opt.c-green')).toHaveText('On', { timeout: 5000 });
  expect((await db.query(`SELECT "twoFactorEnabled" FROM tabella_auth."user" WHERE email = $1`, [alice.email])).rows[0].twoFactorEnabled).toBe(true);
  check('Turn on: QR code and key for the app, ten backup codes, on only after a correct code');
  await pause(10500); // the library allows three two-step attempts per 10 s from one address

  // Signing in now needs the code; a wrong one is refused and leaves no session.
  const q = await page();
  await passwordStep(q, alice);
  await expect(q.locator('#code-form')).toBeVisible(); await expect(q).toHaveURL(url + '/login');
  expect((await q.request.get(url + '/api/catalog')).status()).toBe(401);
  await codeStep(q, '000000');
  await expect(q.locator('#code-error')).toBeVisible(); await expect(q).toHaveURL(url + '/login');
  await codeStep(q, await createOTP(secret).totp());
  await q.waitForURL(url + '/');
  expect((await q.request.get(url + '/api/catalog')).status()).toBe(200);
  check('Sign-in asks for the code after the password; a wrong code is refused with no session; the right one signs in');
  await pause(10500);

  // A backup code works once.
  const r = await page();
  await passwordStep(r, alice); await codeStep(r, codes[0], true); await r.waitForURL(url + '/');
  const s = await page();
  await passwordStep(s, alice); await codeStep(s, codes[0], true);
  await expect(s.locator('#code-error')).toBeVisible();
  check('A backup code signs in once and is refused the second time');
  await pause(10500);

  // An agent connecting as Alice (OAuth) also goes through the code step, then on to the consent page.
  const meta = await (await fetch(url + '/.well-known/oauth-authorization-server')).json();
  const client = await (await fetch(meta.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Code Agent', redirect_uris: ['http://127.0.0.1:9/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }) })).json();
  const au = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: 'http://127.0.0.1:9/cb', scope: 'openid profile email', state: 's', code_challenge: crypto.createHash('sha256').update('v'.repeat(43)).digest('base64url'), code_challenge_method: 'S256', resource: url + '/mcp' })) au.searchParams.set(k, v);
  const ag = await page(); await ag.goto(au.href); await expect(ag).toHaveURL(/\/login\?/);
  await ag.locator('[name=email]').fill(alice.email); await ag.locator('[name=password]').fill(alice.password);
  await Promise.all([ag.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), ag.locator('#login-form button').click()]);
  await codeStep(ag, codes[1], true);
  await expect(ag).toHaveURL(/\/consent\?/);
  check('An agent connecting as that person waits for the code too, then reaches the consent page');
  await pause(10500);

  // The administrator turns it off for Alice, who then signs in with her password alone.
  const o = await page();
  await passwordStep(o, olive); await o.waitForURL(url + '/');
  await o.goto(url + '/admin');
  const row = o.locator(`tr:has-text("${alice.email}")`);
  await expect(row).toContainText('2-step');
  o.once('dialog', d => d.accept());
  await row.locator('summary').click(); await row.locator('[data-click=tfa-reset]').click();
  await expect(o.locator(`tr:has-text("${alice.email}")`)).not.toContainText('2-step');
  expect((await db.query(`SELECT count(*)::int n FROM tabella.admin_log WHERE action = 'Turned off two-step sign-in for someone'`)).rows[0].n).toBe(1);
  const t = await page();
  await passwordStep(t, alice); await t.waitForURL(url + '/');
  expect(errors).toEqual([]);
  check('An administrator can turn it off for someone (logged in History); they sign in with the password again');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-3000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
