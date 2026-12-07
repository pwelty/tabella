// SPDX-License-Identifier: AGPL-3.0-or-later
// Prometheus metrics for the running server: requests, database pools and readiness, the automation engine and its
// queue, and live updates. docs/MONITORING.md says what each one means. Everything lives in a private registry and is
// served by /metrics to whoever holds the scrape token (a file, METRICS_TOKEN_FILE); with no token configured the
// endpoint refuses everyone.
// Labels are fixed, small sets only: never a person, role, table, record, automation, file, query, token or error text.
import fs from 'node:fs';
import crypto from 'node:crypto';
import pg from 'pg';
import client from '@prometheus-io/client';
import { routePath } from 'hono/route';
import { VERSION, BUILD } from './version.mjs';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry }); // process CPU and memory, heap, event-loop lag, GC

const metric = (Kind, options) => new Kind({ ...options, registers: [registry] });
export const m = {
  requests: metric(client.Counter, { name: 'tabella_http_requests_total', help: 'Requests answered, by final response status.', labelNames: ['method', 'route', 'status'] }),
  duration: metric(client.Histogram, { name: 'tabella_http_request_duration_seconds', help: 'Time from receiving a request to its response being ready (not the time to send a large body). Excludes /metrics, /health and the live-update stream.', labelNames: ['method', 'route'], buckets: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 15] }),
  poolConnections: metric(client.Gauge, { name: 'tabella_db_pool_connections', help: 'PostgreSQL connections per pool: total open, idle, and requests waiting for one.', labelNames: ['pool', 'state'] }),
  poolMax: metric(client.Gauge, { name: 'tabella_db_pool_max_connections', help: 'Configured maximum connections per pool.', labelNames: ['pool'] }),
  probeSuccess: metric(client.Gauge, { name: 'tabella_db_probe_success', help: 'Whether the last database readiness check (every 30 s, in the background) succeeded: 1 or 0.' }),
  probeTime: metric(client.Gauge, { name: 'tabella_db_probe_timestamp_seconds', help: 'When the last database readiness check finished, whether it passed or failed. An old value means the checker itself has stopped.' }),
  autoEnabled: metric(client.Gauge, { name: 'tabella_automation_enabled', help: 'Whether this server is meant to run the automation engine: 1 or 0.' }),
  autoStarted: metric(client.Gauge, { name: 'tabella_automation_started', help: 'Whether the automation engine finished starting and has not stopped: 1 or 0.' }),
  scanSuccess: metric(client.Gauge, { name: 'tabella_automation_scan_last_success_timestamp_seconds', help: 'When the automation scanner last completed a scan without error, including scans that found nothing to do.' }),
  scanErrors: metric(client.Counter, { name: 'tabella_automation_scan_errors_total', help: 'Automation scans that failed.' }),
  attempts: metric(client.Counter, { name: 'tabella_automation_attempts_total', help: 'Attempts to run an automation, by outcome. A failed attempt may be retried, so failures are attempts, not lost work.', labelNames: ['outcome'] }),
  attemptDuration: metric(client.Histogram, { name: 'tabella_automation_attempt_duration_seconds', help: 'How long an automation attempt took (successes and failures).', buckets: [0.01, 0.05, 0.25, 1, 2.5, 5, 10, 30] }),
  queueJobs: metric(client.Gauge, { name: 'tabella_automation_queue_jobs', help: 'Jobs in the automation queue by state, as of the last successful sample.', labelNames: ['state'] }),
  queueSample: metric(client.Gauge, { name: 'tabella_automation_queue_sample_timestamp_seconds', help: 'When the queue was last sampled successfully. An old value means the numbers are stale, not that the queue is empty.' }),
  aiCalls: metric(client.Counter, { name: 'tabella_ai_calls_total', help: 'Calls to the language model, by category (field, test) and outcome.', labelNames: ['category', 'outcome'] }),
  liveListener: metric(client.Gauge, { name: 'tabella_live_listener_connected', help: 'Whether the server is listening for database changes to push to open pages: 1 or 0.' }),
  sse: metric(client.Gauge, { name: 'tabella_sse_connections', help: 'Open pages currently receiving live updates.' }),
  build: metric(client.Gauge, { name: 'tabella_build_info', help: 'Always 1; the labels say which version and deployed revision is running.', labelNames: ['version', 'revision'] }),
};
m.build.set({ version: VERSION, revision: BUILD || 'unknown' }, 1);
m.autoEnabled.set(0); m.autoStarted.set(0); m.liveListener.set(0);
for (const outcome of ['success', 'failure', 'skipped']) m.attempts.inc({ outcome }, 0); // series exist from the start

// ---- requests ---------------------------------------------------------------------------------------------
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const UNTIMED = new Set(['/metrics', '/health', '/api/events']);
// The route as registered ("/api/rows/:schema/:table/:id"), never the address asked for. A request that ended in a
// middleware (refused host, not signed in) is "middleware"; one that matched nothing is "unmatched".
function routeLabel(c, status) {
  let path; try { path = routePath(c); } catch { path = undefined; }
  if (!path || path === '*' || path === '/*' || path === '/api/*') return status === 404 ? 'unmatched' : 'middleware';
  return path;
}
// Goes first, outside everything else, so the time includes waiting for a connection, the work and the commit, and
// every request is counted exactly once with the status that was actually sent.
export function httpMetrics() {
  return async (c, next) => {
    const start = process.hrtime.bigint();
    let failed = false;
    try { await next(); } catch (e) { failed = true; throw e; }
    finally {
      const status = failed ? 500 : c.res?.status || 500;
      const method = METHODS.has(c.req.method) ? c.req.method : 'OTHER', route = routeLabel(c, status);
      m.requests.inc({ method, route, status: String(status) });
      if (!UNTIMED.has(route)) m.duration.observe({ method, route }, Number(process.hrtime.bigint() - start) / 1e9);
    }
  };
}

// ---- the scrape endpoint ------------------------------------------------------------------------------------
// The token is read from a file (a mounted secret), re-read when the file changes. No file, an empty file or an
// unreadable one means nobody gets in.
let tokenCache = { file: null, mtime: 0, hash: null };
function tokenHash() {
  const file = process.env.METRICS_TOKEN_FILE;
  if (!file) return null;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (tokenCache.file !== file || tokenCache.mtime !== mtime) {
      const token = fs.readFileSync(file, 'utf8').trim();
      tokenCache = { file, mtime, hash: token.length >= 16 ? crypto.createHash('sha256').update(token).digest() : null };
    }
    return tokenCache.hash;
  } catch { return null; }
}
export function metricsHandler() {
  return async c => {
    c.header('Cache-Control', 'no-store');
    const want = tokenHash();
    if (!want) return c.text('Metrics are not configured on this server.\n', 503);
    const given = /^Bearer (.+)$/.exec(c.req.header('authorization') || '')?.[1] || '';
    if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), want)) return c.text('Unauthorized\n', 401, { 'WWW-Authenticate': 'Bearer' });
    return c.body(await registry.metrics(), 200, { 'Content-Type': registry.contentType }); // no database involved
  };
}

// ---- pools, read at scrape time from numbers pg already keeps -------------------------------------------------
export function watchPools(pools) { // { requests: pool, auth: pool, admin: pool|null }
  m.poolConnections.collect = function () {
    for (const [name, pool] of Object.entries(pools)) if (pool) {
      this.set({ pool: name, state: 'total' }, pool.totalCount); this.set({ pool: name, state: 'idle' }, pool.idleCount); this.set({ pool: name, state: 'waiting' }, pool.waitingCount);
    }
  };
  for (const [name, pool] of Object.entries(pools)) if (pool) m.poolMax.set({ pool: name }, pool.options.max);
}

// ---- samplers: every 30 s in the background, one at a time, with real timeouts --------------------------------
const timers = [];
function every(ms, fn) {
  let running = false;
  const tick = async () => { if (running) return; running = true; try { await fn(); } catch {} finally { running = false; } };
  const t = setInterval(tick, ms); t.unref(); timers.push(t); tick();
}
// Database readiness: a fresh connection as the server's own role, one query, both bounded; the socket is destroyed on
// timeout so nothing is left running. Uses no pool, so a stuck pool can't hide a healthy database or the reverse.
export function startDbProbe(connectionString, intervalMs = 30000) {
  every(intervalMs, async () => {
    const probe = new pg.Client({ connectionString, connectionTimeoutMillis: 3000, query_timeout: 3000, statement_timeout: 3000, application_name: 'tabella-probe' });
    probe.on('error', () => {});
    let ok = false;
    try { await probe.connect(); await probe.query('SELECT 1'); ok = true; } catch {}
    finally { probe.end().catch(() => {}); if (!ok) probe.connection?.stream?.destroy(); }
    m.probeSuccess.set(ok ? 1 : 0); m.probeTime.setToCurrentTime();
  });
}
// Queue inventory from pg-boss's own statistics. A failed sample leaves the last numbers and the old timestamp.
export function startQueueSampler(getStats, intervalMs = 30000) {
  let pending = null; // a sample that hasn't come back yet: wait for it rather than stacking another on the queue's connections
  every(intervalMs, async () => {
    if (pending) return;
    pending = Promise.resolve().then(getStats).finally(() => { pending = null; });
    const stats = await Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000).unref())]);
    const s = Array.isArray(stats) ? stats.at(-1) : stats;
    if (!s || [s.readyCount, s.activeCount, s.deferredCount, s.failedCount].some(n => typeof n !== 'number')) return;
    m.queueJobs.set({ state: 'ready' }, s.readyCount); m.queueJobs.set({ state: 'active' }, s.activeCount);
    m.queueJobs.set({ state: 'deferred' }, s.deferredCount); m.queueJobs.set({ state: 'failed' }, s.failedCount);
    m.queueSample.setToCurrentTime();
  });
}
export function stopSamplers() { for (const t of timers.splice(0)) clearInterval(t); }
