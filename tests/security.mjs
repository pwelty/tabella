// SPDX-License-Identifier: AGPL-3.0-or-later
// Security checks on the disposable tabella_test database: response headers, what strangers can learn, body size
// limits, the first-run setup shortcut, cross-site requests, and the rules for addresses the server itself fetches.
import { expect } from '@playwright/test';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, PREFIX } from './testdb.mjs';
import { checkUrl, safeFetch } from '../src/outbound.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 15, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase({ accounts: false }); // a fresh install: no accounts yet
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-security-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir, TRUST_PROXY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
// A raw request, so headers such as Host can be set freely.
const raw = (pathname, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ agent: false, host: '127.0.0.1', port, path: pathname, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => { let data = ''; res.on('data', d => data += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data })); });
  req.on('error', e => (/hang up|EPIPE|ECONNRESET/.test(e.message) ? resolve({ status: 'closed', headers: {}, body: '' }) : reject(e))); if (body) req.write(body); req.end();
});

let failure; const cleanup = [];
try {
  for (let i = 0; i < 100 && !/setup\?token=/.test(log); i++) await new Promise(r => setTimeout(r, 150));

  // Headers on every page.
  const login = await raw('/login');
  expect(login.headers['content-security-policy']).toContain("script-src 'self'"); expect(login.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(login.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin' });
  expect(login.headers['permissions-policy']).toContain('camera=()');
  expect(login.headers['strict-transport-security']).toBeUndefined(); // only when the public address is https
  expect((await raw('/login', { headers: { Host: 'evil.example' } })).status).toBe(403);
  check('Security headers on every response; requests for an unknown host are refused');

  // What strangers learn, and what they can send.
  const health = JSON.parse((await raw('/health')).body);
  expect(Object.keys(health).sort()).toEqual(['build', 'ok', 'version']);
  for (const p of ['/api/catalog', '/api/me/settings', '/api/v1/tables', '/api/admin/users', '/api/import/connections']) expect((await raw(p)).status, p).toBe(401);
  expect((await raw('/admin')).status).toBe(302);
  expect((await raw('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403); // no Origin
  expect((await raw('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
  const big = 'x'.repeat(1024 * 1024 + 10);
  expect(String((await raw('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url, 'Content-Length': String(big.length) }, body: big })).status)).toMatch(/^(413|closed)$/);
  expect(String((await raw('/f/' + 'a'.repeat(24), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(big.length) }, body: big })).status)).toMatch(/^(413|closed)$/);
  await new Promise(r => setTimeout(r, 500)); expect((await raw('/health')).status).toBe(200); // and the server carries on
  check('Strangers learn only that the server is up and its version; cross-site and oversized requests are refused before anything is read');

  // First-run setup: straight in only from a browser on the machine itself, never through a proxy on the same host.
  expect((await raw('/setup')).status).toBe(200);
  expect((await raw('/setup', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status).toBe(302);
  expect((await raw('/setup', { headers: { Host: `tabella.example.org` } })).status).toBe(403); // not an allowed host at all
  const setupToken = log.match(/setup\?token=(\S+)/)[1];
  expect((await raw('/setup?token=' + setupToken, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status).toBe(200); // the printed link still works
  expect((await raw('/setup?token=wrong', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status).toBe(302);
  check('First-run setup opens without its link only on the machine itself; behind a proxy the one-time link is required');

  // Addresses the server fetches for imports and webhooks.
  for (const bad of ['http://169.254.169.254/latest/meta-data/', 'http://[fe80::1]/', 'http://0.0.0.0/', 'file:///etc/passwd', 'ftp://example.org/x', 'not a url'])
    await expect(checkUrl(bad), bad).rejects.toThrow();
  await checkUrl('http://127.0.0.1:9/'); await checkUrl('http://10.1.2.3/'); // a self-hosted Tabella may import from its own network
  process.env.OUTBOUND_BLOCK_PRIVATE = '1';
  for (const bad of ['http://127.0.0.1:9/', 'http://10.1.2.3/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://100.64.0.1/', 'http://[::1]/']) await expect(checkUrl(bad), bad).rejects.toThrow();
  delete process.env.OUTBOUND_BLOCK_PRIVATE;
  // Redirects are checked hop by hop, and a token never follows a redirect to another site.
  let seenAuth = 'unset';
  const other = http.createServer((req, res) => { seenAuth = req.headers.authorization || null; res.end('other'); }); await new Promise(r => other.listen(0, '127.0.0.1', r));
  const first = http.createServer((req, res) => {
    if (req.url === '/to-metadata') { res.writeHead(302, { Location: 'http://169.254.169.254/' }); return res.end(); }
    if (req.url === '/loop') { res.writeHead(302, { Location: '/loop' }); return res.end(); }
    res.writeHead(302, { Location: `http://localhost:${other.address().port}/` }); res.end();
  }); await new Promise(r => first.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${first.address().port}`;
  await expect(safeFetch(base + '/to-metadata')).rejects.toThrow(/link-local/);
  await expect(safeFetch(base + '/loop')).rejects.toThrow(/redirects/);
  expect(await (await safeFetch(base + '/elsewhere', { headers: { Authorization: 'Bearer secret' } })).text()).toBe('other'); expect(seenAuth).toBe(null);
  first.close(); other.close();
  check('The server refuses to fetch link-local addresses (cloud credentials), other schemes and redirect tricks; private ranges can be blocked too; tokens don’t follow redirects to other sites');

  // ---- with accounts: a member cannot reach anything meant for administrators, and record content is never run as code ----
  server.kill(); await new Promise(r => setTimeout(r, 400));
  const urls2 = await resetTestDatabase();
  const server2 = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls2.app, ADMIN_DATABASE_URL: urls2.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls2.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log2 = ''; server2.stdout.on('data', d => log2 += d); server2.stderr.on('data', d => log2 += d); cleanup.push(() => server2.kill());
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log2); i++) await new Promise(r => setTimeout(r, 150));
  const session = async a => {
    const r = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: a.email, password: a.password }) });
    const cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    expect(r.headers.getSetCookie().every(c => /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c))).toBe(true); // scripts can't read the session; other sites can't send it with a POST
    return async (method, p, body) => { const res = await fetch(url + p, { method, redirect: 'manual', headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.text() }; };
  };
  const B = await session(urls2.accounts.bob), A = await session(urls2.accounts.alice);
  const adminOnly = ['delete /api/admin/automations/1', `delete /api/admin/groups/${PREFIX}g_public_reader`, 'delete /api/admin/users/x', 'delete /api/forms/1', 'delete /api/import/connections/1', 'delete /api/tables/public/artworks',
    'delete /api/tables/public/artworks/fields/notes', 'delete /api/workspaces/public', `get /api/admin/groups/${PREFIX}g_public_reader/limits?schema=public&table=artworks`, 'get /api/import/connections', 'patch /api/admin/automations/1',
    'patch /api/admin/workspaces/public', 'patch /api/import/connections/1', 'patch /api/tables/public/artworks', 'patch /api/tables/public/artworks/fields/notes', 'patch /api/workspaces/public', 'post /api/admin/automations',
    'post /api/admin/automations/1/run', 'post /api/admin/groups', 'post /api/admin/users', 'post /api/admin/users/x/disable', 'post /api/admin/users/x/enable', 'post /api/admin/users/x/link', 'post /api/admin/users/x/two-factor/reset',
    'post /api/demo', 'post /api/import/connections', 'post /api/import/connections/1/bases', 'post /api/import/csv/abc', 'post /api/import/source', 'post /api/tables/public/artworks/fields', 'post /api/workspaces',
    'post /api/workspaces/public/tables', `put /api/admin/groups/${PREFIX}g_public_reader/access`, 'put /api/admin/history', 'put /api/admin/settings', 'put /api/admin/users/x/groups', 'put /api/admin/users/x/role',
    'put /api/admin/workspaces/public/members', 'put /api/forms/1'];
  const answers = [];
  for (const line of adminOnly) { const [method, p] = line.split(' '); const r = await B(method.toUpperCase(), p, method === 'get' ? undefined : {}); if (![403, 404].includes(r.status)) answers.push(`${line} -> ${r.status}`); }
  expect(answers).toEqual([]);
  for (const p of ['/admin', '/admin/groups', '/admin/workspaces', '/admin/history', '/admin/automations', '/admin/settings', '/import']) expect([302, 403].includes((await B('GET', p)).status), p).toBe(true);
  // Tables outside his groups don't exist for him, whatever he asks for them.
  for (const [m, p] of [['GET', '/api/rows/gallery/paintings'], ['GET', '/api/rows/gallery/paintings/10'], ['PATCH', '/api/rows/gallery/paintings/10'], ['POST', '/api/views/gallery/paintings'], ['GET', '/fragments/record/gallery/paintings/10'], ['POST', '/api/files/gallery/paintings/10/image']])
    expect((await B(m, p, m === 'GET' ? undefined : {})).status, p).toBe(404);
  expect((await B('GET', '/api/rows/public/artworks?sort=' + encodeURIComponent('[{"column":"id; DROP TABLE public.artworks","dir":"asc"}]'))).status).toBe(200); // an unknown sort column is ignored
  expect((await B('GET', '/api/rows/public/artworks?filters=' + encodeURIComponent('[{"column":"title","op":"is; --","value":"x"}]'))).status).toBe(400);
  check('A member is refused by all 39 administrator and builder endpoints and every admin page; tables outside their groups answer “not found”; odd sort and filter input is ignored or refused');

  // Attachment files follow record permissions: only people who can read a record that uses the file get it.
  const O = await session(urls2.accounts.olive);
  const fileUrl = '/files/original/fixture-heron.png';
  expect((await A('GET', fileUrl)).status).toBe(200); // Alice reads the painting that has it
  expect((await B('GET', fileUrl)).status).toBe(404); // Bob can't read that table, so the same link is nothing to him
  expect((await raw(fileUrl)).status).toBe(401);
  expect((await O('PUT', `/api/admin/groups/${PREFIX}g_gallery_editor/access`, { schema: 'gallery', table: 'paintings', level: 'full', limits: { hidden: ['image'], readonly: [], rowRule: null } })).status).toBe(200);
  expect((await A('GET', fileUrl)).status).toBe(404); // the attachment field is now hidden from her group
  expect((await O('PUT', `/api/admin/groups/${PREFIX}g_gallery_editor/access`, { schema: 'gallery', table: 'paintings', level: 'full', limits: { hidden: [], readonly: [], rowRule: { column: 'status', op: 'is', value: 'Sold' } } })).status).toBe(200);
  expect((await A('GET', fileUrl)).status).toBe(404); // the row that has it is outside her row rule
  expect((await O('PUT', `/api/admin/groups/${PREFIX}g_gallery_editor/access`, { schema: 'gallery', table: 'paintings', level: 'full', limits: { hidden: [], readonly: [], rowRule: null } })).status).toBe(200);
  expect((await A('GET', fileUrl)).status).toBe(200);
  check('Attachment files are served only to people who can read a record that uses them: not to other groups, not when the field is hidden, not when the row is outside a row rule');

  // A record whose text looks like a web page is shown as text everywhere.
  const evil = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';
  expect((await A('PATCH', '/api/rows/gallery/paintings/10', { changes: { title: evil, notes: evil, where_am_i: evil } })).status).toBe(200);
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch(); cleanup.push(() => browser.close());
  const p = await (await browser.newContext()).newPage();
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(urls2.accounts.alice.email); await p.locator('[name=password]').fill(urls2.accounts.alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  await p.goto(url + '/#/gallery/paintings'); await expect(p.locator('#record-count')).toHaveText('3 records');
  await p.locator('#grid .tabulator-table .tabulator-row', { hasText: 'onerror' }).locator('.tabulator-cell').first().click(); await expect(p.locator('#record-form')).toBeVisible();
  for (const view of ['Photos']) { await p.keyboard.press('Escape'); await p.locator('.view-tab', { hasText: view }).click().catch(() => {}); await p.waitForTimeout(400); }
  expect(await p.evaluate(() => ({ pwned: window.pwned ?? null, injected: document.querySelectorAll('img[src="x"], #grid script, #drawer script, #gallery script').length }))).toEqual({ pwned: null, injected: 0 });
  check('Record text that looks like HTML or script is shown as text in the grid, the record panel and the gallery; nothing runs');

  // Password guessing against one account is paced, wherever the guesses come from.
  const signIn = (email, password) => fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email, password }) });
  const victim = urls2.accounts.alice;
  for (let i = 0; i < 5; i++) expect((await signIn(victim.email, 'wrong-password-' + i)).status).toBe(401);
  const paused = await signIn(victim.email, victim.password); // even the right password waits now
  expect(paused.status).toBe(429); expect(await paused.json()).toMatchObject({ code: 'ACCOUNT_PAUSED' }); expect(Number(paused.headers.get('retry-after'))).toBeGreaterThan(30);
  for (const variant of ['/api/auth/sign-in/email/', '/api/auth//sign-in/email', '/api/auth/Sign-In/email']) { // no way round the pause
    const r = await fetch(url + variant, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: victim.email, password: victim.password }) });
    expect(r.ok, variant).toBe(false); expect(r.headers.getSetCookie().join(''), variant).not.toContain('session_token');
  }
  expect((await A('GET', '/api/catalog')).status).toBe(200); // sessions she already has keep working
  const lock = await import('../src/lockout.mjs');
  const t0 = 1_000_000;
  for (let i = 0; i < 4; i++) lock.wrongPassword('Nobody@Example.test', t0); expect(lock.waitFor('nobody@example.test', t0)).toBe(0); // four slips are free
  lock.wrongPassword('nobody@example.test', t0); expect(lock.waitFor('nobody@example.test', t0)).toBe(60); // an address with no account is paced the same way
  lock.wrongPassword('nobody@example.test', t0 + 61_000); expect(lock.waitFor('nobody@example.test', t0 + 61_000)).toBe(120); // and it doubles
  for (let i = 0; i < 10; i++) lock.wrongPassword('nobody@example.test', t0 + 61_000); expect(lock.waitFor('nobody@example.test', t0 + 61_000)).toBe(900); // up to fifteen minutes
  lock.signedIn('nobody@example.test'); expect(lock.waitFor('nobody@example.test', t0 + 61_000)).toBe(0);
  lock.wrongPassword('x@example.test', t0); for (let i = 0; i < 5; i++) lock.wrongPassword('x@example.test', t0); expect(lock.waitFor('x@example.test', t0 + 61 * 60_000)).toBe(0); // forgotten after a quiet hour
  check('Five wrong passwords pause sign-in for that account (then 1, 2, 4… up to 15 minutes), the same for addresses with no account; existing sessions are untouched');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2000)); }
finally { server.kill(); for (const f of cleanup) await Promise.resolve(f()).catch(() => {}); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
