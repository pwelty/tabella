// SPDX-License-Identifier: AGPL-3.0-or-later
// Monitoring on the disposable tabella_test database: the /metrics endpoint and its token, request counting and
// route labels, the database readiness probe through a real outage (a TCP proxy in front of PostgreSQL that the test
// closes), the automation engine and queue, and the live-update gauges.
import { expect } from '@playwright/test';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 16, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, olive } = urls.accounts;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-metrics-'));
const tokenFile = path.join(dir, 'metrics-token'), TOKEN = 'scrape-' + 'k'.repeat(40);

// A proxy in front of PostgreSQL, so the test can take the database away from the server and give it back.
const pgTarget = new URL(urls.app);
let sockets = new Set(), proxy;
const startProxy = proxyPort => new Promise(resolve => {
  proxy = net.createServer(s => { const up = net.connect(Number(pgTarget.port), pgTarget.hostname); sockets.add(s); sockets.add(up); s.pipe(up).pipe(s); const drop = () => { s.destroy(); up.destroy(); }; s.on('error', drop); up.on('error', drop); s.on('close', drop); up.on('close', drop); });
  proxy.listen(proxyPort || 0, '127.0.0.1', () => resolve(proxy.address().port));
});
const stopProxy = () => new Promise(resolve => { for (const s of sockets) s.destroy(); sockets = new Set(); proxy.close(() => resolve()); });
const proxyPort = await startProxy();
const through = u => { const x = new URL(u); x.hostname = '127.0.0.1'; x.port = String(proxyPort); return x.href; };

const env = { ...process.env, DATABASE_URL: through(urls.app), ADMIN_DATABASE_URL: through(urls.admin), TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: dir, METRICS_SAMPLE_MS: '1000' };
const boot = extra => { const s = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); s.log = ''; s.stdout.on('data', d => s.log += d); s.stderr.on('data', d => s.log += d); return s; };
const up = async s => { for (let i = 0; i < 100 && !/http:\/\/127/.test(s.log); i++) await new Promise(r => setTimeout(r, 150)); };
const raw = (pathname, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ agent: false, host: '127.0.0.1', port, path: pathname, method, headers: { Host: `127.0.0.1:${port}`, ...headers }, timeout: 20000 }, res => { let data = ''; res.on('data', d => data += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data })); });
  req.on('error', reject); if (body) req.write(body); req.end();
});
const scrape = async () => { const r = await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN } }); if (r.status !== 200) throw new Error('scrape ' + r.status); return r.body; };
// The value of one series in the exposition text (labels in any order), or null when it isn't there.
const value = (text, name, labels = {}) => {
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (\S+)$/.exec(line); if (!m || m[1] !== name) continue;
    const got = Object.fromEntries([...(m[2] || '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map(x => [x[1], x[2]]));
    if (Object.entries(labels).every(([k, v]) => got[k] === v) && Object.keys(got).length === Object.keys(labels).length) return Number(m[3]);
  }
  return null;
};
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => undefined); if (v) return v; if (Date.now() > end) return v; await new Promise(r => setTimeout(r, 300)); } };
const session = async a => {
  const r = await fetch(url + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ email: a.email, password: a.password }) });
  const cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const call = async (method, p, body) => { const res = await fetch(url + p, { method, redirect: 'manual', headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json().catch(() => ({})) }; };
  call.cookie = cookie; return call;
};

let server, failure;
try {
  // ---- the endpoint and its token ----
  server = boot({ METRICS_TOKEN_FILE: '' }); await up(server);
  expect((await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN } })).status).toBe(503); // nothing configured: closed to everyone
  server.kill(); await new Promise(r => setTimeout(r, 400));
  fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
  server = boot({ METRICS_TOKEN_FILE: tokenFile }); await up(server);
  expect((await raw('/metrics')).status).toBe(401);
  expect((await raw('/metrics', { headers: { Authorization: 'Bearer wrong-' + 'k'.repeat(40) } })).status).toBe(401);
  expect((await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN, Host: 'evil.example' } })).status).toBe(403); // the Host check still applies
  const A = await session(alice), O = await session(olive);
  expect((await raw('/metrics', { headers: { Cookie: O.cookie } })).status).toBe(401); // an administrator's session is not a scrape token
  expect((await raw('/api/catalog', { headers: { Authorization: 'Bearer ' + TOKEN } })).status).toBe(401); // and the token opens nothing else
  const first = await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN } });
  expect(first.status).toBe(200); expect(first.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/); expect(first.headers['cache-control']).toBe('no-store');
  for (const name of ['process_cpu_seconds_total', 'nodejs_eventloop_lag_seconds', 'tabella_http_requests_total', 'tabella_db_pool_connections', 'tabella_db_pool_max_connections', 'tabella_automation_enabled', 'tabella_live_listener_connected', 'tabella_sse_connections', 'tabella_build_info'])
    expect(first.body, name).toMatch(new RegExp(`^# TYPE ${name} `, 'm'));
  expect(value(first.body, 'tabella_db_pool_max_connections', { pool: 'requests' })).toBe(5);
  for (const pool of ['requests', 'auth', 'admin']) for (const state of ['total', 'idle', 'waiting']) expect(value(first.body, 'tabella_db_pool_connections', { pool, state }), pool + state).not.toBe(null);
  fs.writeFileSync(tokenFile, 'rotated-' + 'r'.repeat(40)); // a rotated token takes effect without a restart
  expect((await until(async () => (await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN } })).status === 401)) ).toBe(true);
  fs.writeFileSync(tokenFile, TOKEN);
  await until(async () => (await raw('/metrics', { headers: { Authorization: 'Bearer ' + TOKEN } })).status === 200);
  check('The scrape endpoint: closed with no token file, 401 without the right token, the Host check applies, a session is not a token, the token opens nothing else, and a rotated token takes over');

  // ---- request counting and labels ----
  const count = (text, labels) => value(text, 'tabella_http_requests_total', labels) || 0;
  let before = await scrape();
  expect((await A('GET', '/api/rows/gallery/paintings/10')).status).toBe(200);
  expect((await A('GET', '/api/rows/gallery/paintings/11')).status).toBe(200);
  expect((await A('GET', '/api/rows/gallery/paintings/SECRET-record-xyz?token=abc123secret')).status).toBeGreaterThanOrEqual(400);
  expect((await A('GET', '/nowhere/SECRET-path-zzz')).status).toBe(404);
  expect((await raw('/api/catalog')).status).toBe(401); // refused before any route: once, as "middleware"
  expect((await raw('/api/catalog', { method: 'PROPFIND' })).status).toBeGreaterThanOrEqual(400);
  expect((await A('PATCH', '/api/rows/gallery/paintings/10', { changes: { price: 'not a number' } })).status).toBe(422); // refused, rolled back: once, as 422
  let after = await scrape();
  const rowRoute = { method: 'GET', route: '/api/rows/:schema/:table/:id' };
  expect(count(after, { ...rowRoute, status: '200' }) - count(before, { ...rowRoute, status: '200' })).toBe(2); // two records, one label
  expect(after).not.toMatch(/SECRET|abc123secret|paintings|gallery|alice|example\.test/);
  expect(count(after, { method: 'GET', route: 'unmatched', status: '404' }) - count(before, { method: 'GET', route: 'unmatched', status: '404' })).toBe(1);
  expect(count(after, { method: 'GET', route: 'middleware', status: '401' }) - count(before, { method: 'GET', route: 'middleware', status: '401' })).toBe(1);
  expect(after).toMatch(/tabella_http_requests_total\{method="OTHER",/);
  expect(count(after, { method: 'PATCH', route: '/api/rows/:schema/:table/:id', status: '422' }) - count(before, { method: 'PATCH', route: '/api/rows/:schema/:table/:id', status: '422' })).toBe(1);
  const routes = new Set([...after.matchAll(/tabella_http_requests_total\{[^}]*route="([^"]*)"/g)].map(x => x[1]));
  for (const r of routes) expect(r === 'middleware' || r === 'unmatched' || r.startsWith('/'), r).toBe(true);
  expect(after).not.toMatch(/tabella_http_request_duration_seconds_count\{[^}]*route="\/(metrics|health|api\/events)"/); // not in the latency numbers
  expect(value(after, 'tabella_http_request_duration_seconds_count', { method: 'GET', route: '/api/rows/:schema/:table/:id' })).toBeGreaterThanOrEqual(2);
  // A forced server error: the views table goes missing for a moment. One request, one count, status 500.
  const admin = new (await import('pg')).default.Client({ connectionString: urls.admin }); await admin.connect();
  before = await scrape();
  await admin.query('ALTER TABLE tabella.views RENAME TO views_gone');
  const boom = await A('GET', '/api/views/gallery/paintings');
  await admin.query('ALTER TABLE tabella.views_gone RENAME TO views');
  expect(boom.status).toBe(500);
  after = await scrape();
  const viewRoute = { method: 'GET', route: '/api/views/:schema/:table' };
  expect(count(after, { ...viewRoute, status: '500' }) - count(before, { ...viewRoute, status: '500' })).toBe(1);
  const total = t => [...t.matchAll(/^tabella_http_requests_total\{[^}]*route="\/api\/views\/:schema\/:table"[^}]*\} (\d+)$/gm)].reduce((n, x) => n + Number(x[1]), 0);
  expect(total(after) - total(before)).toBe(1);
  check('Requests are counted once each by final status (200, 401 in middleware, 404 unmatched, 422 rolled back, a forced 500), under route templates: no record ids, paths, tokens, table names or people in any label');

  // ---- automations, queue and live updates ----
  expect(value(after, 'tabella_automation_enabled')).toBe(1);
  expect(await until(async () => value(await scrape(), 'tabella_automation_started') === 1)).toBe(true);
  const scan1 = await until(async () => value(await scrape(), 'tabella_automation_scan_last_success_timestamp_seconds'));
  expect(scan1).toBeGreaterThan(Date.now() / 1000 - 60);
  expect(await until(async () => value(await scrape(), 'tabella_automation_queue_sample_timestamp_seconds') > Date.now() / 1000 - 10)).toBe(true);
  for (const state of ['ready', 'active', 'deferred', 'failed']) expect(value(await scrape(), 'tabella_automation_queue_jobs', { state }), state).not.toBe(null);
  // A synthetic lifecycle: one automation that works, one whose condition never holds, one whose webhook is refused.
  const ws = (await O('POST', '/api/workspaces', { label: 'Shop' })).body;
  const orders = (await O('POST', `/api/workspaces/${ws.schema}/tables`, { label: 'Orders' })).body, tasks = (await O('POST', `/api/workspaces/${ws.schema}/tables`, { label: 'Tasks' })).body;
  const mk = body => O('POST', '/api/admin/automations', { table: orders.key, trigger: { type: 'created' }, groups: [ws.group], ...body });
  expect((await mk({ name: 'Works', actions: [{ type: 'create_record', table: tasks.key, values: { name: 'Ship {Name}' } }] })).status).toBe(201);
  expect((await mk({ name: 'Never', condition: { field: 'name', op: 'is', value: 'no such order' }, actions: [{ type: 'create_record', table: tasks.key, values: { name: 'x' } }] })).status).toBe(201);
  expect((await mk({ name: 'Refused', actions: [{ type: 'webhook', url: 'http://127.0.0.1:9/hook' }] })).status).toBe(201);
  before = await scrape();
  expect((await O('POST', `/api/rows/${ws.schema}/orders`, { values: { name: 'Order one' } })).status).toBe(201);
  const outcome = (t, o) => value(t, 'tabella_automation_attempts_total', { outcome: o });
  expect(await until(async () => { const t = await scrape(); return outcome(t, 'success') - outcome(before, 'success') === 1 && outcome(t, 'skipped') - outcome(before, 'skipped') === 1 && outcome(t, 'failure') - outcome(before, 'failure') >= 1; }, 20000)).toBe(true);
  after = await scrape();
  expect(value(after, 'tabella_automation_attempt_duration_seconds_count')).toBeGreaterThanOrEqual(2);
  expect(after).not.toMatch(/Works|Never|Refused|Order one|127\.0\.0\.1:9/);
  // The scanner keeps reporting success while idle (it runs every 15 seconds).
  expect(await until(async () => value(await scrape(), 'tabella_automation_scan_last_success_timestamp_seconds') > value(after, 'tabella_automation_scan_last_success_timestamp_seconds'), 20000)).toBe(true);
  // Live updates: the listener is up; open streams are counted and uncounted when they close.
  expect(value(after, 'tabella_live_listener_connected')).toBe(1); expect(value(after, 'tabella_sse_connections')).toBe(0);
  const streams = [new AbortController(), new AbortController()];
  for (const s of streams) { const r = await fetch(url + '/api/events', { headers: { Cookie: A.cookie }, signal: s.signal }); r.body.getReader().read().catch(() => {}); }
  expect(await until(async () => value(await scrape(), 'tabella_sse_connections') === 2)).toBe(true);
  streams[0].abort();
  expect(await until(async () => value(await scrape(), 'tabella_sse_connections') === 1)).toBe(true);
  streams[1].abort();
  expect(await until(async () => value(await scrape(), 'tabella_sse_connections') === 0)).toBe(true);
  check('The engine reports started, a fresh scan that keeps refreshing while idle, and queue counts; a synthetic run shows one success, one skipped and failures; open live streams are counted and released');

  // ---- the database goes away ----
  expect(await until(async () => value(await scrape(), 'tabella_db_probe_success') === 1)).toBe(true);
  expect((await raw('/health')).status).toBe(200);
  await stopProxy();
  expect(await until(async () => value(await scrape(), 'tabella_db_probe_success') === 0, 20000)).toBe(true); // /metrics still answers
  const down = await raw('/health'); expect(down.status).toBeGreaterThanOrEqual(500);
  const t1 = value(await scrape(), 'tabella_db_probe_timestamp_seconds');
  expect(await until(async () => value(await scrape(), 'tabella_db_probe_timestamp_seconds') > t1, 10000)).toBe(true); // the probe keeps sampling, so "failed" is not "stale"
  expect(await until(async () => value(await scrape(), 'tabella_live_listener_connected') === 0, 10000)).toBe(true);
  const errs = value(await scrape(), 'tabella_automation_scan_errors_total');
  const staleQueue = value(await scrape(), 'tabella_automation_queue_sample_timestamp_seconds');
  expect(await until(async () => value(await scrape(), 'tabella_automation_scan_errors_total') > errs, 25000)).toBe(true); // the scanner's own failures show
  expect(value(await scrape(), 'tabella_automation_queue_sample_timestamp_seconds')).toBe(staleQueue); // stale, not refreshed, and the counts are left alone
  await startProxy(proxyPort);
  expect(await until(async () => value(await scrape(), 'tabella_db_probe_success') === 1, 20000)).toBe(true);
  expect((await until(async () => (await raw('/health')).status === 200, 20000))).toBe(true);
  expect(await until(async () => value(await scrape(), 'tabella_live_listener_connected') === 1, 20000)).toBe(true);
  expect(await until(async () => value(await scrape(), 'tabella_automation_queue_sample_timestamp_seconds') > staleQueue, 30000)).toBe(true);
  await admin.end();
  check('With PostgreSQL unreachable /metrics keeps answering, /health fails, readiness reads 0 (and keeps sampling), the listener reads disconnected, scan errors count up and the queue sample goes stale; everything recovers when it returns');

  // ---- an engine that can't start ----
  const { m } = await import('../src/metrics.mjs');
  const { makeAutomations } = await import('../src/automations.mjs');
  const quiet = { error() {}, log() {} };
  const engine = makeAutomations({ adminUrl: 'postgres://nobody:x@127.0.0.1:9/none', adminPool: { query: async () => { throw new Error('no database'); } }, db: null, prefix: PREFIX, authenticator: 'x', schemas: [], log: quiet });
  const get = async g => (await g.get()).values[0]?.value;
  await expect(engine.start()).rejects.toThrow();
  expect(await get(m.autoStarted)).toBe(0);
  const e0 = await get(m.scanErrors), s0 = await get(m.scanSuccess);
  await engine.scan(); // caught inside, as in the running server
  expect(await get(m.scanErrors)).toBe((e0 || 0) + 1); expect(await get(m.scanSuccess)).toBe(s0);
  await engine.stop().catch(() => {});
  check('An engine that fails to start reads “not started”, and a scan that fails counts an error without touching the last-success time');
} catch (e) { failure = e; console.error(e); console.error((server?.log || '').slice(-2500)); }
finally { server?.kill(); await stopProxy().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
