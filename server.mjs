// SPDX-License-Identifier: AGPL-3.0-or-later
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { layout, recordView, printView } from './views.mjs';
import { makeAuth, instanceSecret } from './src/auth.mjs';
import { makeAccounts, makeSetupToken } from './src/accounts.mjs';
import { registerPublicAccountRoutes, registerAccountRoutes } from './src/account-routes.mjs';
import { registerBuildRoutes } from './src/build-routes.mjs';
import { registerAuditMiddleware, registerHistoryRoutes, recordHistory } from './src/history-routes.mjs';
import { migrate } from './scripts/migrate.mjs';
import { requireMcpAuth } from '@better-auth/mcp';
import { oauthProviderAuthServerMetadata, verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { makeMcpHandler } from './src/mcp.mjs';
import { makeAutomations } from './src/automations.mjs';
import { registerAutomationRoutes, registerHookRoutes } from './src/automation-routes.mjs';
import { registerImportRoutes } from './src/import-routes.mjs';
import { formLink, shareForm, unshareForm, publicForm, submitForm } from './src/forms.mjs';
import { publicFormPage } from './views-account.mjs';
import { makeKeys } from './src/apikeys.mjs';
import { buildsIn } from './src/access.mjs';
import { sniff, makeThumbs, ensureThumbs } from './src/thumbs.mjs';
import { revertChange, restoreDeleted } from './src/undo.mjs';
import { makeWebhooks, registerWebhookRoutes, WEBHOOK_QUEUE } from './src/webhooks.mjs';
import { registerButtonRoutes } from './src/buttons.mjs';
import { makeAi } from './src/ai.mjs';
import { registerVoteRoutes } from './src/votes.mjs';
import { makeAgents } from './src/agents.mjs';
import { registerTemplateRoutes } from './src/templates.mjs';
import { makeMailbox } from './src/mailbox.mjs';
import { makeMailForms, CODE as FORM_CODE } from './src/mailforms.mjs';
import { makeMailKeys, KEY as KEY_CODE } from './src/mailkeys.mjs';
import { registerCommentRoutes, dropComments, tableReaders, makeAssignmentNotifier } from './src/comments.mjs';
import { m as metrics, httpMetrics, metricsHandler, watchPools, startDbProbe, startQueueSampler, stopSamplers } from './src/metrics.mjs';
import { waitFor, wrongPassword, signedIn, pauseMessage } from './src/lockout.mjs';
import { VERSION, BUILD, versionLabel } from './src/version.mjs';
import { registerWorkspaceAdmin } from './src/workspace-admin.mjs';
import { readSettings, writeSettings } from './src/settings.mjs';
import { appearance, appearanceAttrs, defaultFontCss, randomPalette } from './src/themes.mjs';
import { setCardFonts } from './views-account.mjs';
import { registerApiV1 } from './src/api-v1.mjs';
import { consentPage } from './views-account.mjs';
import { discover, publicTable, q, qt } from './src/catalog.mjs';
import { listRows, getRow, updateRow, insertRow, deleteRow, addLink, removeLink, pickerOptions, pgMessage, UserError, FILTER_OPS, summarize } from './src/data.mjs';

// Keep PostgreSQL's own text for dates and timestamps: no timezone shifts, no JS Date rounding.
for (const oid of [1082, 1114, 1184, 1083, 1266]) pg.types.setTypeParser(oid, v => v);

// All configuration comes from the environment so the same code runs on a Mac or in a container.
const port = Number(process.env.PORT || 4318);
const host = process.env.HOST || '127.0.0.1';
const allowedHosts = (process.env.ALLOWED_HOSTS || `127.0.0.1:${port},localhost:${port}`).split(',').map(s => s.trim()).filter(Boolean);
const schemas = process.env.TABELLA_SCHEMAS ? process.env.TABELLA_SCHEMAS.split(',').map(s => s.trim()).filter(Boolean) : null;
const filesDir = path.resolve(process.env.FILES_DIR || 'storage/attachments');
const FILE_SIZES = ['original', 'small', 'card_cover'];

const prefix = process.env.TABELLA_ROLE_PREFIX || 'tabella_';
const authenticator = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
// Connection budget per server: requests 5 (DB_POOL_MAX), accounts 2, admin 2, job queue 2, listeners 2.
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DB_POOL_MAX || 5), idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000, statement_timeout: 15000, lock_timeout: 5000, application_name: 'tabella' });
// An idle connection that PostgreSQL drops (a restart, a network cut) must not take the server down with it: the pool
// discards it and the next request opens a fresh one.
db.on('error', e => console.error('database connection lost:', e.message));
// The administrator connection is optional. With it the server keeps its own schema up to date at start-up and
// can create accounts, groups and grants (after checking the person is an admin). Ordinary requests never use it.
const adminPool = process.env.ADMIN_DATABASE_URL ? new pg.Pool({ connectionString: process.env.ADMIN_DATABASE_URL, max: 2, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000, application_name: 'tabella-admin' }) : null;
adminPool?.on('error', e => console.error('admin database connection lost:', e.message));
if (adminPool) await migrate(process.env.ADMIN_DATABASE_URL, authenticator);
const accounts = makeAccounts({ adminPool, prefix, authenticator, smtpUrl: process.env.SMTP_URL, mailFrom: process.env.MAIL_FROM });
if (adminPool) await accounts.ensureBase();
const secret = await instanceSecret(db);
const auth = makeAuth({ connectionString: process.env.DATABASE_URL, secret, sendLink: accounts.sendLink,
  baseURL: process.env.BETTER_AUTH_URL || `http://127.0.0.1:${port}`, trustedOrigins: allowedHosts.flatMap(h => ['http://' + h, 'https://' + h]) });
// First run: no accounts yet, so print a one-time link for creating the first administrator.
let setupToken = null;
if (adminPool && !(await accounts.userCount())) setupToken = makeSetupToken();

// The catalog depends on who is asking: discovery runs as the account's role, so it lists only what that role
// may read and marks editable only what it may change. Cached per role for 15 s.
// Access changes bump the generation, so a discovery that was already running when grants changed is not cached.
const catalogs = new Map();
let catalogGeneration = 0;
async function catalog(c, fresh = false) {
  const role = c.get('user').pgRole, hit = catalogs.get(role);
  if (!fresh && hit && hit.gen === catalogGeneration && Date.now() - hit.at < 15000) return hit.cat;
  const gen = catalogGeneration;
  const cat = await discover(c.get('db'), { schemas });
  if (gen === catalogGeneration) catalogs.set(role, { cat, at: Date.now(), gen });
  return cat;
}
async function tableFrom(c) {
  const cat = await catalog(c);
  const t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
  if (!t || t.isJunction) throw new UserError('Table not found or not readable by your database role.', 404);
  return { cat, t };
}

// Tells the browser which attachment files exist locally so it shows the local copy when there is one.
let localFiles = new Set(), localAt = 0;
async function localFileNames() {
  if (Date.now() - localAt > 30000) {
    try { localFiles = new Set((await db.query('SELECT name FROM tabella.files')).rows.map(r => r.name)); }
    catch { localFiles = new Set(); }
    localAt = Date.now();
  }
  return localFiles;
}
async function markLocal(t, rows) {
  const fileCols = t.columns.filter(c => c.kind === 'file').map(c => c.name);
  if (!fileCols.length) return rows;
  const names = await localFileNames();
  for (const r of rows) for (const col of fileCols) {
    if (Array.isArray(r[col])) r[col] = r[col].map(f => ({ name: f.name, visible_name: f.visible_name, mime_type: f.mime_type, size: f.size,
      is_image: f.is_image, image_width: f.image_width, image_height: f.image_height, url: f.url, local: names.has(f.name) }));
  }
  return rows;
}

const sampleMs = Number(process.env.METRICS_SAMPLE_MS) || 30000; // how often the background readiness and queue samples run
const httpsOnly = /^https:/i.test(process.env.BETTER_AUTH_URL || '');
const app = new Hono();
app.use('*', httpMetrics()); // first: counts and times every request, whatever answers it (src/metrics.mjs)
app.use('*', async (c, next) => {
  const h = c.req.header('host');
  // /health says only that the server answers and which version, so it answers any name: the container's own health
  // check and outside probes reach it as 127.0.0.1:4318 or app:4318, whatever APP_PORT and ALLOWED_HOSTS say.
  if (!allowedHosts.includes(h) && c.req.path !== '/health') return c.text('Host not allowed', 403);
  // Same-origin check guards cookie-authenticated writes. Endpoints that never use cookies (OAuth client
  // registration, token exchange, and the bearer-token MCP endpoint) are called by servers and send no Origin.
  // Public forms (/f/…) are anonymous: no cookie is used, and with no-referrer browsers send "Origin: null" for them.
  // Incoming webhooks (/hooks/…) are called by other servers; their long random address is the key.
  // The REST API (/api/v1/…) takes keys in the Authorization header only, which another site cannot make a browser send.
  const cookieFree = ['/api/auth/oauth2/register', '/api/auth/oauth2/token', '/api/auth/oauth2/revoke', '/api/auth/oauth2/introspect', '/mcp'].includes(c.req.path) || c.req.path.startsWith('/f/') || c.req.path.startsWith('/hooks/') || c.req.path.startsWith('/api/v1/');
  if (!['GET', 'HEAD'].includes(c.req.method) && !cookieFree) {
    const origin = c.req.header('origin');
    if (!origin || !['http://' + h, 'https://' + h].includes(origin)) return c.text('Same-origin request required', 403);
  }
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  if (httpsOnly) c.header('Strict-Transport-Security', 'max-age=31536000'); // the public address is https: browsers should never try http
  c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  if (!c.req.path.startsWith('/files/')) c.header('Cache-Control', 'no-store');
  await next();
});
const tooLarge = c => c.json({ error: 'That request is too large.' }, 413);
const bigBody = bodyLimit({ maxSize: 105 * 1024 * 1024, onError: tooLarge }), formBody = bodyLimit({ maxSize: 27 * 1024 * 1024, onError: tooLarge }), csvBody = bodyLimit({ maxSize: 21 * 1024 * 1024, onError: tooLarge }), smallBody = bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge });
// Only attachment uploads, CSV files and public forms sent with files (27 MB, and only read once the link is known
// to be a form with an attachment field) are large; everything else is capped at 1 MB, so nobody
// can make the server read a huge body before it knows who is asking.
app.use('*', (c, next) => (c.req.path.startsWith('/api/files/') || /^\/api\/v1\/records\/[^/]+\/[^/]+\/[^/]+\/files\//.test(c.req.path) ? bigBody : c.req.path === '/api/import/csv' ? csvBody : c.req.path.startsWith('/f/') && /^multipart\/form-data/i.test(c.req.header('content-type') || '') ? formBody : smallBody)(c, next));
app.get('/assets/uqr.mjs', serveStatic({ path: './node_modules/uqr/dist/index.mjs' }));
app.get('/assets/tabulator.js', serveStatic({ path: './node_modules/tabulator-tables/dist/js/tabulator.min.js' }));
app.get('/assets/tabulator.css', serveStatic({ path: './node_modules/tabulator-tables/dist/css/tabulator.min.css' }));
app.get('/assets/htmx.js', serveStatic({ path: './node_modules/htmx.org/dist/htmx.min.js' }));
// The home-screen manifest: public like the other assets, with the media type browsers expect.
app.get('/assets/manifest.webmanifest', c => c.body(fs.readFileSync('./public/manifest.webmanifest'), 200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' }));
app.get('/assets/*', serveStatic({ root: './public', rewriteRequestPath: p => p.replace('/assets', '') }));
// For the monitoring system only: its own bearer token (a mounted file), no session, no database. Registered here, after
// the Host check and before anything that needs a person or a connection.
app.get('/metrics', metricsHandler());
// Public (the container's health check uses it): says only that the server and its database answer, and which version.
app.get('/health', async c => { await db.query('SELECT 1'); return c.json({ ok: true, version: VERSION, build: BUILD }); });

// ---- accounts ----
// The client address comes from the socket, or from the proxy's header only when TRUST_PROXY is set; a header the
// browser sends itself is never trusted.
const clientIp = c => (process.env.TRUST_PROXY && (c.req.header('x-forwarded-for') || '').split(',').pop().trim()) || c.env?.incoming?.socket?.remoteAddress || 'unknown';
const forwardAuth = async c => {
  // Only canonical paths reach the auth library: its router forgives a trailing slash, doubled slashes and the like,
  // which would let a request slip past the routes here that guard sign-up and pace sign-in.
  if (!/^\/api\/auth(\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)+$/.test(c.req.path)) return c.json({ error: 'Not found.' }, 404);
  const headers = new Headers(c.req.raw.headers);
  // Behind a trusted proxy the last entry is the one that proxy added; anything before it came from the visitor and could be made up.
  headers.set('x-forwarded-for', clientIp(c));
  // Password sign-in is also paced per account (src/lockout.mjs), on top of the per-address rate limit.
  if (c.req.method === 'POST' && c.req.path === '/api/auth/sign-in/email') {
    const text = await c.req.raw.clone().text();
    let email = ''; try { email = JSON.parse(text).email || ''; } catch {}
    const wait = waitFor(email);
    if (wait) return c.json({ message: pauseMessage(wait), code: 'ACCOUNT_PAUSED' }, 429, { 'Retry-After': String(wait) });
    const res = await auth.handler(new Request(c.req.raw, { headers }));
    if (res.status === 401 || res.status === 403 && !(await res.clone().text()).includes('BANNED')) wrongPassword(email); else if (res.ok) signedIn(email);
    return res;
  }
  return auth.handler(new Request(c.req.raw, { headers }));
};
const apiKeys = makeKeys(db);
// Whether fonts may be loaded from Google Fonts (Admin → Settings); remembered until the setting changes.
let googleFontsOn = null;
async function fontsAllowed() {
  if (googleFontsOn === null) { googleFontsOn = adminPool ? (await accounts.settings()).google_fonts !== false : true; setCardFonts(googleFontsOn ? defaultFontCss() : null); }
  return googleFontsOn;
}
const accountCtx = { fontsChanged: () => { googleFontsOn = null; fontsAllowed().catch(() => {}); }, secret, apiKeys, auth, accounts, adminPool, prefix, forwardAuth, filesDir, catalog: (c, fresh) => catalog(c, fresh), setupToken: () => setupToken, clearSetupToken: () => { setupToken = null; }, invalidate: () => { catalogGeneration++; catalogs.clear(); } };
registerPublicAccountRoutes(app, accountCtx);
app.on(['GET', 'POST'], '/api/auth/*', forwardAuth);

registerHookRoutes(app, { adminPool, automations: () => accountCtx.automations }); // incoming webhooks: no account
// ---- Tabella's mailbox and the forms it emails (src/mailbox.mjs, src/mailforms.mjs) ----
let mailForms = null, mailKeys = null;
// A reply is for a form (T- code) or for a key (K- code); the subject says which, the body if the subject doesn't.
const mailIn = m => { const s = String(m.subject || ''), forKey = FORM_CODE.test(s) ? false : KEY_CODE.test(s) ? true : !FORM_CODE.test(m.text || '') && KEY_CODE.test(m.text || ''); return forKey ? mailKeys.handle(m) : mailForms.handle(m); };
const mailbox = makeMailbox({ adminPool, secret, onMessage: mailIn });
mailForms = makeMailForms({ adminPool, db, mailbox, prefix, authenticator, secret });
const ownerCatalog = async () => { const k = await adminPool.connect(); try { await k.query('BEGIN READ ONLY'); return await discover(k, { schemas }); } finally { await k.query('ROLLBACK').catch(() => {}); k.release(); } };
mailKeys = makeMailKeys({ adminPool, db, mailbox, mailForms, prefix, authenticator, catalog: ownerCatalog });
accountCtx.mailKeys = mailKeys;
accountCtx.mailbox = mailbox;
const ai = makeAi({ adminPool, secret });
accountCtx.ai = ai;
// Another way in for replies, for a workflow tool that reads the mailbox itself: POST the message here with the key
// shown in Settings. No account; the key is the secret.
const mailKey = crypto.createHmac('sha256', secret).update('tabella mail ingest').digest('base64url');
accountCtx.mailKey = mailKey;
app.post('/hooks/mail', async c => {
  const given = (c.req.header('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!adminPool || given.length !== mailKey.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(mailKey))) return c.json({ error: 'Not allowed.' }, 401);
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b.text !== 'string') return c.json({ error: 'Send JSON with "from", "subject", "text", "messageId" and "inReplyTo" (or "references").' }, 400);
  const r = await mailIn({ from: String(b.from || '').slice(0, 200), subject: String(b.subject || '').slice(0, 300), text: b.text.slice(0, 300000), messageId: b.messageId ? String(b.messageId) : null, auto: b.auto === true,
    refs: [b.inReplyTo, b.references].flat().filter(x => typeof x === 'string').join(' ').slice(0, 4000), auth: ['pass', 'fail'].includes(b.auth) ? b.auth : 'none' });
  return c.json({ status: r.status, reply: r.reply || null });
});

// ---- public forms: no account; each link inserts as its own role (src/forms.mjs) ----
async function openForm(c) {
  const link = adminPool && await publicForm(adminPool, c.req.param('token'));
  const allowed = link && (await accounts.settings()).public_forms === true;
  return { link, allowed };
}
app.get('/f/:token', async c => {
  const { link, allowed } = await openForm(c);
  if (!link) return c.html(publicFormPage(null, { missing: true }), 404);
  c.header('Cache-Control', 'no-store');
  return c.html(publicFormPage(link, { closed: !allowed }), allowed ? 200 : 403);
});
app.post('/f/:token', async c => {
  const { link, allowed } = await openForm(c);
  if (!link) return c.html(publicFormPage(null, { missing: true }), 404);
  if (!allowed) return c.html(publicFormPage(link, { closed: true }), 403);
  if (!link.fields.some(f => f.kind === 'file') && !(Number(c.req.header('content-length')) <= 1024 * 1024)) return tooLarge(c); // no attachment field: no large bodies
  const body = await c.req.parseBody({ all: true }).catch(() => ({}));
  try { await submitForm(db, adminPool, link, body, clientIp(c), filesDir); localAt = 0; return c.html(publicFormPage(link, { done: true })); }
  catch (e) { if (!(e instanceof UserError)) throw e; return c.html(publicFormPage(link, { error: e.message, values: Object.fromEntries(Object.entries(body).filter(([, v]) => typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string')))) }), e.status || 422); }
});

// ---- MCP for agents: OAuth metadata, consent, and the MCP endpoint (POST only) ----
const publicURL = (process.env.BETTER_AUTH_URL || `http://127.0.0.1:${port}`).replace(/\/$/, '');
const authServerMetadata = oauthProviderAuthServerMetadata(auth);
for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/api/auth']) app.get(p, c => authServerMetadata(c.req.raw));
// The protected-resource document is served by the auth plugin; expose it at the root paths clients look for.
for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) app.get(p, c => c.json({
  resource: `${publicURL}/mcp`, authorization_servers: [`${publicURL}/api/auth`], bearer_methods_supported: ['header'], resource_name: 'Tabella',
  scopes_supported: ['openid', 'profile', 'email', 'offline_access'] }));
app.get('/consent', async c => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  const query = new URL(c.req.url).search.slice(1);
  if (!session) return c.redirect('/login?' + query);
  const params = await verifyOAuthQueryParams(query, (await auth.$context).secret);
  if (!params) return c.html(consentPage({ error: 'This approval link has expired. Start connecting again from your agent.' }));
  const clientId = new URLSearchParams(query).get('client_id');
  const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: c.req.raw.headers }).catch(() => null);
  if (!client) return c.html(consentPage({ error: 'Unknown agent.' }));
  return c.html(consentPage({ user: session.user, client, scope: new URLSearchParams(query).get('scope') || '', groups: await agents.offer(session.user) }));
});
// The choice on the consent page, sent just before approving: as the person, read only, or access of its own (src/agents.mjs).
const agents = makeAgents({ adminPool, authPool: auth.pool, prefix, authenticator });
accountCtx.agents = agents;
app.post('/api/agent-access', async c => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) throw new UserError('Please sign in again.', 401);
  const b = await c.req.json().catch(() => ({}));
  const query = String(b.oauth_query || '');
  if (!(await verifyOAuthQueryParams(query, (await auth.$context).secret))) throw new UserError('This approval link has expired. Start connecting again from your agent.', 400);
  const clientId = new URLSearchParams(query).get('client_id');
  try { return c.json(await agents.choose(session.user, clientId, { mode: b.mode, groups: b.groups })); } catch (e) { throw new UserError(e.message, e.status || 500); }
});
let commentApi = null; // set where the comment routes are registered, further down
const mcpHandler = makeMcpHandler({ db, schemas, adminPool, prefix, ai, agents, invalidate: () => accountCtx.invalidate?.(), comments: () => commentApi, viewsOf: (t, rows) => rows.map(v => viewFor(t, v)),
  userById: async (id, clientId) => id ? (await db.query(`SELECT u.id, u.email, u.name, u.role, u."pgRole", u.banned,
  EXISTS (SELECT 1 FROM tabella_auth."oauthConsent" oc WHERE oc."userId" = u.id AND oc."clientId" = $2) AS consented,
  coalesce((SELECT a.read_only FROM tabella_auth.agent_access a WHERE a."userId" = u.id AND a."clientId" = $2), false) AS read_only,
  (SELECT a.agent_role FROM tabella_auth.agent_access a WHERE a."userId" = u.id AND a."clientId" = $2) AS agent_role,
  (SELECT cl.name FROM tabella_auth."oauthClient" cl WHERE cl."clientId" = $2) AS agent_name FROM tabella_auth."user" u WHERE u.id = $1`, [id, clientId || ''])).rows[0] : null });
const mcpPost = requireMcpAuth(auth, (request, claims) => mcpHandler.fetch(request, { authInfo: { token: '', clientId: String(claims.azp || claims.client_id || ''), scopes: String(claims.scope || '').split(' '), extra: { userId: claims.sub } } }), { resource: `${publicURL}/mcp` });
app.post('/mcp', c => mcpPost(c.req.raw));
// ---- live updates: PostgreSQL NOTIFY (from the history trigger) pushed to open pages as Server-Sent Events ----
// Registered before the per-request transaction (a stream must not hold a pooled connection). Each page only hears
// about tables its person can read (from their role's catalog), refreshed every minute.
const liveClients = new Set();
let liveListener = null, liveRetry = null, shuttingDown = false;
// Keeps one LISTEN connection alive: if it drops or can't be opened (PostgreSQL restarting, the network cut), it is
// tried again every five seconds until it holds, so live updates come back by themselves.
function keepLive() {
  if (shuttingDown || liveRetry) return;
  liveRetry = setTimeout(() => { liveRetry = null; startLive().catch(e => { console.error('live updates', e.message); keepLive(); }); }, 5000);
}
async function startLive() {
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000, application_name: 'tabella-live' });
  const lost = () => { if (liveListener === listener) { liveListener = null; metrics.liveListener.set(0); keepLive(); } };
  listener.on('error', e => { console.error('live updates', e.message); lost(); });
  listener.on('end', lost);
  listener.on('notification', n => {
    let ev; try { ev = JSON.parse(n.payload); } catch { return; }
    const key = `${ev.schema}.${ev.table}`;
    for (const cl of liveClients) if (cl.tables.has(key)) cl.send({ table: key, op: ev.op, id: ev.id, source: ev.source });
  });
  try { await listener.connect(); await listener.query('LISTEN tabella_changes'); }
  catch (e) { listener.end().catch(() => {}); throw e; }
  liveListener = listener;
  metrics.liveListener.set(1);
}
metrics.sse.collect = function () { this.set(liveClients.size); }; // the real number of open streams, read when scraped
async function readableTables(user) {
  const client = await db.connect();
  try {
    await client.query('BEGIN'); await client.query("SELECT set_config('role', $1, true)", [user.pgRole]);
    const cat = await discover(client, { schemas });
    await client.query('COMMIT');
    // A link change counts as a change to both linked tables.
    const keys = new Set(Object.keys(cat.tables));
    const map = new Map();
    // Tables with row rules: this person may not be able to see the row that changed, so they are told only that
    // the table changed, never which record.
    const guarded = new Set((await client.query(`SELECT n.nspname || '.' || c.relname AS key FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relrowsecurity AND n.nspname NOT LIKE 'tabella%'`).catch(() => ({ rows: [] }))).rows.map(r => r.key));
    for (const t of Object.values(cat.tables)) if (t.isJunction) map.set(t.key, t.fks.map(f => f.ref));
    return { keys, map, guarded };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}
app.get('/api/events', async c => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user?.pgRole) return c.json({ error: 'Please sign in again.' }, 401);
  let access;
  try { access = await readableTables(session.user); } catch { return c.json({ error: 'This account is disabled.' }, 403); }
  return streamSSE(c, async stream => {
    const cl = { role: session.user.pgRole, push: (event, data) => stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {}), tables: new Set(access.keys), send: ev => {
      const targets = access.map.get(ev.table) || [ev.table];
      const quiet = access.guarded.has(ev.table) || targets.some(tk => access.guarded.has(tk));
      for (const tk of targets) stream.writeSSE({ event: 'change', data: JSON.stringify(quiet ? { table: tk, via: ev.table } : { ...ev, table: tk, via: ev.table }) }).catch(() => {});
    } };
    for (const [j] of access.map) cl.tables.add(j);
    liveClients.add(cl);
    const refresh = setInterval(async () => { try { access = await readableTables(session.user); cl.tables = new Set([...access.keys]); } catch { stream.close(); } }, 60000);
    stream.onAbort(() => { liveClients.delete(cl); clearInterval(refresh); });
    await stream.writeSSE({ event: 'ready', data: '{}' });
    while (!stream.aborted && !stream.closed) { await stream.sleep(25000); await stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => {}); }
    liveClients.delete(cl); clearInterval(refresh);
  });
});

// Everything else needs a signed-in account, and runs inside one transaction as that account's PostgreSQL role.
// SET LOCAL ends with the transaction, so a pooled connection never carries one person's role into the next request.
app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/assets/')) return next();
  let user, source = 'app', readOnly = false;
  if (c.req.path.startsWith('/api/v1/')) {
    // The REST API: a personal key, never a browser session.
    const k = await apiKeys.resolve(c.req.header('authorization'));
    if (!k) return c.json({ error: 'Send a valid API key as “Authorization: Bearer tab_…”. Make one in My account.' }, 401);
    ({ user, readOnly } = k); source = 'api';
  } else {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session?.user?.pgRole) return c.req.method === 'GET' && (c.req.path === '/' || c.req.path === '/account' || c.req.path.startsWith('/admin') || c.req.path.startsWith('/print/')) ? c.redirect('/login') : c.json({ error: 'Please sign in again.' }, 401);
    user = session.user;
  }
  c.set('user', user); c.set('readOnly', readOnly);
  const client = await db.connect();
  let done = false;
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN'); // a read-only key: PostgreSQL refuses every write
    try {
      await client.query("SELECT set_config('role', $1, true)", [user.pgRole]);
      // Read by the history trigger: who did it, and whether it came through the app or the API.
      await client.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', $2, true)", [user.email, source]);
    }
    catch (e) {
      if (e.code === '42501' || e.code === '22023' || e.code === '42704') { await client.query('ROLLBACK'); done = true; return c.json({ error: 'This account is disabled. Ask the administrator.' }, 403); }
      throw e;
    }
    c.set('db', client);
    // Pages are drawn with the person's own look (colours, fonts, sizes; src/themes.mjs); read under their role like everything else.
    if (c.req.method === 'GET' && !c.req.path.startsWith('/api/') && !c.req.path.startsWith('/files/')) {
      const prefs = await readSettings(client); c.set('prefs', prefs); const googleFonts = await fontsAllowed(); c.set('user', { ...user, look: appearanceAttrs(prefs, { googleFonts }), fontCss: appearance(prefs, { googleFonts }).fontCss });
    }
    await next();
    const committed = !(c.error || c.res.status >= 400);
    await client.query(committed ? 'COMMIT' : 'ROLLBACK');
    done = true;
    // Things that must happen only after the change is really saved (notifications), outside the person's transaction.
    if (committed && c.get('afterCommit')) c.get('afterCommit')().catch(e => console.error('after commit:', e.message));
  } finally {
    if (!done) await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
});
registerAuditMiddleware(app, accountCtx);
registerApiV1(app, { catalog: (c, fresh) => catalog(c, fresh),
  viewConfig: async (c, t, id) => { // a saved view's filters and order, as this person may see them
    const v = /^\d+$/.test(String(id)) && (await c.get('db').query('SELECT * FROM tabella.views WHERE id = $1 AND schema_name = $2 AND table_name = $3', [Number(id), t.schema, t.name])).rows[0];
    if (!v) throw new UserError('No such view on this table.', 404);
    return viewFor(t, v).config;
  } });
app.get('/', c => c.html(layout(c.get('user'))));
// A person's own settings (src/settings.mjs): preferences and where they were.
app.get('/api/me/settings', async c => c.json(await readSettings(c.get('db'))));
// A fresh random palette (three colours with readable contrast). Nothing is saved until the page sends it back.
app.get('/api/me/palette', c => c.json(randomPalette()));
app.put('/api/me/settings', async c => c.json(await writeSettings(c.get('db'), await c.req.json().catch(() => ({})), { googleFonts: await fontsAllowed() })));
registerAccountRoutes(app, accountCtx);
registerBuildRoutes(app, accountCtx);
registerHistoryRoutes(app, accountCtx);
const pushToRole = (role, event, data) => { for (const cl of liveClients) if (cl.role === role) cl.push(event, data); };
commentApi = registerCommentRoutes(app, { catalog: (c, fresh) => catalog(c, fresh), adminPool, accounts, publicURL, pushToRole });
registerWorkspaceAdmin(app, accountCtx);
// Automations need the admin connection (their job queue lives in schema tabella_jobs).
const templates = registerTemplateRoutes(app, { catalog: (c, fresh) => catalog(c, fresh), adminPool, prefix });
registerButtonRoutes(app, { catalog: (c, fresh) => catalog(c, fresh), adminPool, automations: () => accountCtx.automations });
// AI fields (src/ai.mjs): fill one field of one record, as the person.
app.post('/api/ai/:schema/:table/:id/:column', async c => {
  if (c.get('readOnly')) throw new UserError('This key is read-only.', 403);
  const cat = await catalog(c), t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
  if (!t) throw new UserError('No such table.', 404);
  return c.json(await ai.generate({ db: c.get('db'), cat, t, column: c.req.param('column'), id: c.req.param('id'), actor: c.get('user').email }));
});
const webhooks = adminPool ? makeWebhooks({ adminPool, db, schemas, queue: { send: (...a) => accountCtx.automations.send(...a) } }) : null;
registerWebhookRoutes(app, { catalog: (c, fresh) => catalog(c, fresh), deliverNow: (w, body, type) => { if (!webhooks) throw new UserError('Webhooks need ADMIN_DATABASE_URL on the server.', 503); return webhooks.deliverNow(w, body, type); } });
const tellPeople = adminPool ? makeAssignmentNotifier({ adminPool, accounts, publicURL, pushToRole, adminCatalog: async () => { const k = await adminPool.connect(); try { await k.query('BEGIN READ ONLY'); return await discover(k, { schemas }); } finally { await k.query('ROLLBACK').catch(() => {}); k.release(); } } }) : null;
const automations = adminPool ? makeAutomations({ adminUrl: process.env.ADMIN_DATABASE_URL, adminPool, db, prefix, authenticator, schemas,
  // Every batch of new changes: tell the people concerned (assignments, follows), then queue webhook deliveries.
  onChanges: async changes => { await tellPeople(changes).catch(e => console.error('notices', e.message)); await webhooks.onChanges(changes); },
  // When an automation has failed for the last time, whoever made it hears by email (when email is set up).
  onFailure: async (a, error, attempts) => { if (/@/.test(a.created_by || '')) await accounts.send({ to: a.created_by, subject: `Automation “${a.name}” failed`,
    text: `The automation “${a.name}” failed${attempts > 1 ? ` after ${attempts} tries` : ''}:\n\n${error}\n\nIts run history: ${publicURL}/admin/automations/${a.id}` }); },
  mailer: process.env.SMTP_URL ? (await import('nodemailer')).default.createTransport(process.env.SMTP_URL) : null }) : null;
accountCtx.automations = automations; accountCtx.publicURL = publicURL;
if (automations) automations.addQueue(WEBHOOK_QUEUE, job => webhooks.deliver(job));
registerAutomationRoutes(app, accountCtx);
registerImportRoutes(app, accountCtx);
// Sharing a form view as a public link (administrators; only when public forms are allowed in Settings).
async function formView(c) {
  const v = (await c.get('db').query('SELECT * FROM tabella.views WHERE id = $1', [Number(c.req.param('id')) || 0])).rows[0];
  if (!v || v.type !== 'form') throw new UserError('No such form.', 404);
  const cat = await catalog(c, true), t = cat.tables[`${v.schema_name}.${v.table_name}`];
  if (!t) throw new UserError('No such form.', 404);
  return { v, t };
}
app.get('/api/forms/:id', async c => {
  const { v } = await formView(c);
  const link = c.get('user').role === 'admin' && adminPool ? await formLink(adminPool, v.id) : null;
  return c.json({ allowed: adminPool ? (await accounts.settings()).public_forms === true : false, canShare: c.get('user').role === 'admin' && !!adminPool,
    link: link ? { url: `${publicURL}/f/${link.token}`, submissions: link.submissions, last: link.last_submission, fields: link.fields.map(f => f.label) } : null });
});
app.put('/api/forms/:id', async c => {
  if (c.get('user').role !== 'admin' || !adminPool) throw new UserError('Only administrators can share forms.', 403);
  if ((await accounts.settings()).public_forms !== true) throw new UserError('Public forms are off. An administrator can allow them in Settings.', 403);
  const { v, t } = await formView(c);
  const hidden = new Set(v.config?.hidden || []), order = v.config?.order || [];
  // The same fields, in the same order, as the form view shows (public/app.js viewColumns).
  const pos = x => x.name === t.displayColumn ? -1 : (order.indexOf(x.name) + 1 || 1e6);
  const names = t.columns.filter(x => !x.hidden && !hidden.has(x.name)).sort((a, b) => pos(a) - pos(b)).map(x => x.name);
  const r = await shareForm(adminPool, { viewId: v.id, t, names, title: v.name, intro: v.config?.intro, prefix, authenticator, actor: c.get('user').email });
  await mailForms.regrant(v.id, t); // emails asking to correct a record keep working
  return c.json({ url: `${publicURL}/f/${r.token}`, fields: r.fields.map(f => f.label) });
});
// Email a form: its questions go out, and the replies come back as records (src/mailforms.mjs).
app.post('/api/forms/:id/email', async c => {
  if (c.get('user').role !== 'admin' || !adminPool) throw new UserError('Only administrators can email forms.', 403);
  const { v, t } = await formView(c);
  const b = await c.req.json().catch(() => ({}));
  const hidden = new Set(v.config?.hidden || []), order = v.config?.order || [];
  const pos = x => x.name === t.displayColumn ? -1 : (order.indexOf(x.name) + 1 || 1e6);
  const names = t.columns.filter(x => !x.hidden && !hidden.has(x.name)).sort((a, b2) => pos(a) - pos(b2)).map(x => x.name);
  // (The record is looked up by send() on the administrator connection: reading it here, inside this request's
  // transaction, would hold a lock on the table that sharing the form then waits for.)
  return c.json(await mailForms.send({ view: v, t, names, title: v.name, intro: v.config?.intro, to: b.to, note: typeof b.note === 'string' ? b.note.trim().slice(0, 1000) : undefined, recordId: b.record ?? null, actor: c.get('user').email }), 201);
});
app.get('/api/forms/:id/email', async c => {
  if (c.get('user').role !== 'admin' || !adminPool) return c.json({ ready: false, sent: [] });
  const { v } = await formView(c);
  return c.json({ ready: await mailbox.ready(), sent: await mailForms.recent(v.id) });
});
app.delete('/api/forms/:id', async c => {
  if (c.get('user').role !== 'admin' || !adminPool) throw new UserError('Only administrators can share forms.', 403);
  const { v } = await formView(c);
  return c.json({ removed: await unshareForm(adminPool, { viewId: v.id }) });
});

app.get('/api/catalog', async c => {
  const cat = await catalog(c, c.req.query('fresh') === '1');
  const tables = {};
  for (const ws of cat.workspaces) for (const key of ws.tables) tables[key] = publicTable(cat.tables[key]);
  return c.json({ workspaces: cat.workspaces, tables, filterOps: FILTER_OPS, me: { admin: c.get('user').role === 'admin', canBuild: c.get('user').role === 'admin' && !!adminPool,
    builds: adminPool && c.get('user').role !== 'admin' ? await buildsIn(adminPool, { prefix, role: c.get('user').pgRole, schemas: cat.workspaces.map(w => w.name) }) : [], settings: await readSettings(c.get('db')), database: (await c.get('db').query('SELECT current_database() AS d')).rows[0].d } });
});
app.get('/api/rows/:schema/:table', async c => {
  const { cat, t } = await tableFrom(c);
  const json = name => { try { return JSON.parse(c.req.query(name) || '[]'); } catch { throw new UserError(`Invalid ${name}.`, 400); } };
  const result = await listRows(c.get('db'), cat, t, { search: c.req.query('q'), sort: json('sort'), filters: json('filters'), match: c.req.query('match'), offset: c.req.query('offset'), limit: c.req.query('limit') });
  await markLocal(t, result.rows);
  return c.json(result);
});

// The summary bar: aggregates over every record that matches the view's search and filters.
app.get('/api/summary/:schema/:table', async c => {
  const { cat, t } = await tableFrom(c);
  const json = (name, empty) => { try { return JSON.parse(c.req.query(name) || empty); } catch { throw new UserError(`Invalid ${name}.`, 400); } };
  return c.json(await summarize(c.get('db'), cat, t, { search: c.req.query('q'), filters: json('filters', '[]'), match: c.req.query('match') }, json('calcs', '{}')));
});

// ---- saved views (tabella.views) ----
function cleanConfig(t, config = {}) {
  const names = new Set(t.columns.map(c => c.name));
  const cols = list => (Array.isArray(list) ? list : []).filter(n => typeof n === 'string' && names.has(n));
  const TINT = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'brown', 'purple', 'pink', 'gray'], RULE_OPS = ['is', 'is_not', 'contains', 'not_contains', 'gt', 'lt', 'has', 'has_not', 'empty', 'not_empty', 'option'];
  const colorRules = (list, cell) => (Array.isArray(list) ? list : []).slice(0, 20).filter(r => names.has(r?.column) && RULE_OPS.includes(r.op) && (!cell || names.has(r.field)))
    .map(r => ({ ...(cell ? { field: r.field } : {}), column: r.column, op: r.op, value: r.value == null ? '' : String(r.value).slice(0, 200), color: TINT.includes(r.color) ? r.color : 'yellow' }));
  const dateField = n => names.has(n) && ['date', 'timestamp', 'created_time', 'modified_time'].includes(t.columns.find(c => c.name === n).kind) ? n : undefined;
  // Conditions about fields this person can see; a group ({ match, filters }) keeps its own and/or, one level deep.
  const conditions = list => (Array.isArray(list) ? list : []).slice(0, 30)
    .filter(f => names.has(f?.column) && (FILTER_OPS[t.columns.find(c => c.name === f.column).kind] || []).includes(f.op))
    .map(f => ({ column: f.column, op: f.op, value: typeof f.value === 'string' || typeof f.value === 'boolean' ? f.value : f.value == null ? '' : String(f.value) }));
  return {
    filters: (Array.isArray(config.filters) ? config.filters : []).slice(0, 30)
      .flatMap(f => Array.isArray(f?.filters) ? [{ match: f.match === 'or' ? 'or' : 'and', filters: conditions(f.filters) }] : conditions([f])),
    match: config.match === 'or' ? 'or' : 'and',
    sort: (Array.isArray(config.sort) ? config.sort : []).slice(0, 5).filter(s => names.has(s?.column)).map(s => ({ column: s.column, dir: s.dir === 'desc' ? 'desc' : 'asc' })),
    order: cols(config.order), hidden: cols(config.hidden),
    widths: Object.fromEntries(Object.entries(config.widths || {}).filter(([k, v]) => names.has(k) && Number.isFinite(v) && v > 20 && v < 2000).map(([k, v]) => [k, Math.round(v)])),
    cover: names.has(config.cover) && t.columns.find(c => c.name === config.cover).kind === 'file' ? config.cover : undefined,
    groupBy: names.has(config.groupBy) && ['single_select', 'text', 'boolean', 'number', 'date', 'fk', 'email', 'url', 'person', 'currency', 'created_by', 'modified_by'].includes(t.columns.find(c => c.name === config.groupBy).kind) ? config.groupBy : undefined,
    dateField: names.has(config.dateField) && ['date', 'timestamp', 'created_time', 'modified_time'].includes(t.columns.find(c => c.name === config.dateField).kind) ? config.dateField : undefined,
    month: typeof config.month === 'string' && /^\d{4}-\d{2}$/.test(config.month) ? config.month : undefined,
    frozen: Number.isInteger(config.frozen) && config.frozen >= 0 && config.frozen <= 5 ? config.frozen : undefined, rowHeight: ['short', 'medium', 'tall', 'extra'].includes(config.rowHeight) ? config.rowHeight : undefined,
    // colour rules (public/colors.js) and the summary bar
    rowColors: colorRules(config.rowColors, false), cellColors: colorRules(config.cellColors, true),
    summary: Object.fromEntries(Object.entries(config.summary && typeof config.summary === 'object' ? config.summary : {}).filter(([k, v]) => names.has(k) && ['sum', 'avg', 'min', 'max', 'count', 'empty', 'unique', 'checked'].includes(v)).slice(0, 40)),
    // timeline and Gantt: the two date fields, the zoom, and (Gantt) the link field that says what depends on what
    startField: dateField(config.startField), endField: dateField(config.endField), zoom: ['day', 'week', 'month'].includes(config.zoom) ? config.zoom : undefined,
    dependsOn: names.has(config.dependsOn) && t.columns.find(c => c.name === config.dependsOn).kind === 'link' ? config.dependsOn : undefined,
    intro: typeof config.intro === 'string' ? config.intro.slice(0, 500) : undefined,
  };
}
// Views are shared, but people's fields differ (field limits). Reading a view shows only the parts about fields the
// reader can see; saving it keeps the parts about fields they can't, so one person's save never undoes another's.
const viewFor = (t, v) => ({ ...v, config: { ...Object.fromEntries(Object.entries(v.config || {}).filter(([k]) => !VIEW_KEYS.includes(k))), ...cleanConfig(t, v.config || {}) } });
const VIEW_KEYS = ['filters', 'match', 'sort', 'order', 'hidden', 'widths', 'cover', 'groupBy', 'dateField', 'month', 'startField', 'endField', 'zoom', 'dependsOn', 'rowColors', 'cellColors', 'summary', 'frozen', 'rowHeight'];
function keepUnseen(t, stored = {}, fresh) {
  const names = new Set(t.columns.map(c => c.name)), unseen = n => typeof n === 'string' && !names.has(n);
  const out = { ...fresh };
  // Conditions on fields the saver can't see stay; a group that holds any such condition is kept as it was stored.
  const hiddenFrom = f => Array.isArray(f?.filters) ? f.filters.some(g => unseen(g?.column)) : unseen(f?.column);
  out.filters = [...(fresh.filters || []), ...(Array.isArray(stored.filters) ? stored.filters : []).filter(hiddenFrom)];
  out.sort = [...(fresh.sort || []), ...(Array.isArray(stored.sort) ? stored.sort : []).filter(s => unseen(s?.column))];
  for (const k of ['rowColors', 'cellColors']) out[k] = [...(fresh[k] || []), ...(Array.isArray(stored[k]) ? stored[k] : []).filter(r => unseen(r?.column) || unseen(r?.field))];
  out.summary = { ...Object.fromEntries(Object.entries(stored.summary || {}).filter(([k]) => unseen(k))), ...(fresh.summary || {}) };
  for (const k of ['order', 'hidden']) out[k] = [...(fresh[k] || []), ...(Array.isArray(stored[k]) ? stored[k] : []).filter(unseen)];
  out.widths = { ...Object.fromEntries(Object.entries(stored.widths || {}).filter(([k]) => unseen(k))), ...(fresh.widths || {}) };
  for (const k of ['cover', 'groupBy', 'dateField', 'startField', 'endField', 'dependsOn']) if (fresh[k] === undefined && unseen(stored[k])) out[k] = stored[k];
  return out;
}
app.get('/api/views/:schema/:table', async c => {
  const { t } = await tableFrom(c);
  return c.json((await c.get('db').query('SELECT id, name, type, position, config FROM tabella.views WHERE schema_name=$1 AND table_name=$2 ORDER BY position, id', [t.schema, t.name])).rows.map(v => viewFor(t, v)));
});
app.post('/api/views/:schema/:table', async c => {
  const { t } = await tableFrom(c);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || '').trim().slice(0, 80) || 'Grid';
  const type = ['gallery', 'kanban', 'calendar', 'form', 'timeline', 'gantt'].includes(body.type) ? body.type : 'grid';
  const row = (await c.get('db').query(`INSERT INTO tabella.views(schema_name, table_name, name, type, position, config)
    VALUES ($1, $2, $3, $4, (SELECT coalesce(max(position), 0) + 1 FROM tabella.views WHERE schema_name=$1 AND table_name=$2), $5)
    RETURNING id, name, type, position, config`, [t.schema, t.name, name, type, cleanConfig(t, body.config)])).rows[0];
  return c.json(row, 201);
});
async function viewFrom(c) {
  const id = Number(c.req.param('id'));
  const v = Number.isInteger(id) && (await c.get('db').query('SELECT * FROM tabella.views WHERE id=$1', [id])).rows[0];
  if (!v) throw new UserError('View not found.', 404);
  const t = (await catalog(c)).tables[`${v.schema_name}.${v.table_name}`];
  if (!t) throw new UserError('View not found.', 404);
  return { v, t };
}
app.patch('/api/views/:id', async c => {
  const { v, t } = await viewFrom(c);
  const body = await c.req.json().catch(() => ({}));
  const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : v.name;
  if (!name) throw new UserError('A view needs a name.');
  const config = body.config !== undefined ? keepUnseen(t, v.config, cleanConfig(t, body.config)) : v.config;
  return c.json(viewFor(t, (await c.get('db').query('UPDATE tabella.views SET name=$2, config=$3, updated_at=now() WHERE id=$1 RETURNING id, name, type, position, config', [v.id, name, config])).rows[0]));
});
app.delete('/api/views/:id', async c => {
  const { v } = await viewFrom(c);
  if (v.type === 'form' && adminPool && await formLink(adminPool, v.id)) {
    if (c.get('user').role !== 'admin') throw new UserError('This form has a public link. Ask an administrator to stop sharing it first.', 403);
    await unshareForm(adminPool, { viewId: v.id }); // its role goes too
  }
  await c.get('db').query('DELETE FROM tabella.views WHERE id=$1', [v.id]);
  return c.json({ deleted: true });
});
app.get('/api/rows/:schema/:table/:id', async c => {
  const { cat, t } = await tableFrom(c);
  const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
  if (!row) return c.json({ error: 'Record not found' }, 404);
  return c.json((await markLocal(t, [row]))[0]);
});
app.patch('/api/rows/:schema/:table/:id', async c => {
  const { cat, t } = await tableFrom(c);
  let body;
  try { body = await c.req.json(); } catch { throw new UserError('Invalid request body.', 400); }
  const row = await updateRow(c.get('db'), cat, t, c.req.param('id'), body?.changes, body?.expected || {});
  return c.json((await markLocal(t, [row]))[0]);
});
app.post('/api/rows/:schema/:table', async c => {
  const { cat, t } = await tableFrom(c);
  const body = await c.req.json().catch(() => { throw new UserError('Invalid request body.', 400); });
  const row = await insertRow(c.get('db'), cat, t, body?.values || {});
  return c.json((await markLocal(t, [row]))[0], 201);
});
app.delete('/api/rows/:schema/:table/:id', async c => {
  const { cat, t } = await tableFrom(c);
  const result = await deleteRow(c.get('db'), cat, t, c.req.param('id'));
  c.set('afterCommit', () => dropComments(adminPool, t, c.req.param('id'))); // its comments go with it
  return c.json(result);
});
for (const [method, fn] of [['post', addLink], ['delete', removeLink]]) {
  app[method]('/api/links/:schema/:table/:id', async c => {
    const { cat, t } = await tableFrom(c);
    const body = await c.req.json().catch(() => { throw new UserError('Invalid request body.', 400); });
    if (body?.target === undefined || body?.target === null) throw new UserError('Choose a record to link.', 400);
    const row = await fn(c.get('db'), cat, t, c.req.param('id'), String(body.link || ''), body.target);
    return c.json((await markLocal(t, [row]))[0]);
  });
}
registerVoteRoutes(app, { tableFrom, markLocal });
app.get('/api/options/:schema/:table', async c => {
  const { t } = await tableFrom(c);
  if (!t.idColumn) throw new UserError('This table has no single-column primary key.', 400);
  return c.json(await pickerOptions(c.get('db'), t, c.req.query('q') || ''));
});
// ---- undo, from the history (src/undo.mjs): read by the server, written as the person, so PostgreSQL decides ----
app.post('/api/rows/:schema/:table/:id/revert', async c => {
  const { cat, t } = await tableFrom(c);
  const b = await c.req.json().catch(() => ({}));
  const r = await revertChange(c.get('db'), adminPool, cat, t, c.req.param('id'), b.change);
  return c.json({ row: (await markLocal(t, [r.row]))[0], fields: r.fields });
});
app.post('/api/history/:id/restore', async c => c.json(await restoreDeleted(c.get('db'), adminPool, await catalog(c), c.req.param('id')), 201));
// Person fields offer the people who can read the table.
const peopleFor = async t => t.columns.some(c => c.kind === 'person' || c.kind === 'people') ? tableReaders(adminPool, t.schema, t.name) : [];
app.get('/fragments/new/:schema/:table', async c => {
  const { cat, t } = await tableFrom(c);
  if (t.readOnlyReason || !t.can_insert) throw new UserError(t.readOnlyReason || 'Your database role cannot add records to this table.', 403);
  return c.html(recordView(cat, t, await templates.valuesFor(c, t, c.req.query('template')), { isNew: true, people: await peopleFor(t) })); // from a template: its values, to finish and save
});
app.get('/fragments/record/:schema/:table/:id', async c => {
  const { cat, t } = await tableFrom(c);
  const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
  if (!row) return c.html('<div class="drawer-body"><h2>Record not found</h2><p>It may have been deleted elsewhere.</p></div>', 404);
  await markLocal(t, [row]);
  return c.html(recordView(cat, t, row, { history: await recordHistory(adminPool, t, c.req.param('id')), dateFormat: c.get('prefs')?.date_format, people: await peopleFor(t) }));
});

// A record on paper: a page of its own to print or save as a PDF (views.mjs printView). ?view= lays it out with
// that view's fields, in its order. Read as the person, so it shows only what they may see.
app.get('/print/:schema/:table/:id', async c => {
  const { cat, t } = await tableFrom(c);
  const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
  if (!row) return c.html('<p style="font:14px sans-serif;padding:40px">This record no longer exists, or you can’t see it.</p>', 404);
  await markLocal(t, [row]);
  const vid = Number(c.req.query('view')), v = Number.isInteger(vid) && vid > 0 ? (await c.get('db').query('SELECT name, config FROM tabella.views WHERE id = $1 AND schema_name = $2 AND table_name = $3', [vid, t.schema, t.name])).rows[0] : null;
  const hidden = new Set(v?.config?.hidden || []), order = v?.config?.order || [];
  const fields = v ? t.columns.filter(x => !x.hidden && !hidden.has(x.name)).sort((a, b) => (order.indexOf(a.name) + 1 || 1e6) - (order.indexOf(b.name) + 1 || 1e6)).map(x => x.name) : null;
  await c.get('db').query('SAVEPOINT print_comments');
  const comments = await c.get('db').query('SELECT author_name, body, created_at FROM tabella.comments WHERE schema_name = $1 AND table_name = $2 AND row_id = $3 ORDER BY id', [t.schema, t.name, String(c.req.param('id'))]).then(r => r.rows, async () => { await c.get('db').query('ROLLBACK TO SAVEPOINT print_comments'); return []; });
  return c.html(printView(cat, t, row, { dateFormat: c.get('prefs')?.date_format, fields, viewName: v?.name || '', comments, history: await recordHistory(adminPool, t, c.req.param('id')),
    workspace: cat.workspaces.find(w => w.name === t.schema)?.label || '', printedBy: c.get('user').name || c.get('user').email }));
});

// ---- attachment uploads: bytes go to FILES_DIR/original, the file is indexed, and the record is updated as the
// signed-in person's role, so a table they can't change can't get files either. 25 MB per file.
const MAX_UPLOAD = 25 * 1024 * 1024;
async function fileColumn(c) {
  const cat = await catalog(c);
  const t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
  const col = t?.columns.find(x => x.name === c.req.param('column') && x.kind === 'file');
  if (!t || !col) throw new UserError('No such attachment field.', 404);
  if (t.readOnlyReason || !col.canUpdate) throw new UserError(t.readOnlyReason || 'Your database role cannot change this field.', 403);
  if (!adminPool) throw new UserError('Uploads need ADMIN_DATABASE_URL on the server.', 503);
  return { cat, t, col };
}
app.post('/api/files/:schema/:table/:id/:column', async c => {
  const { cat, t, col } = await fileColumn(c);
  const form = await c.req.parseBody({ all: true });
  const files = [form.file].flat().filter(f => f && typeof f === 'object' && 'arrayBuffer' in f);
  if (!files.length) throw new UserError('Choose a file to upload.', 400);
  // The record must exist and be this person's to change before any bytes are kept, so nothing is left behind.
  const idType = t.columns.find(x => x.name === t.idColumn).sqlType;
  if (!(await c.get('db').query(`SELECT 1 FROM ${qt(t)} WHERE ${q(t.idColumn)} = $1::${idType} FOR UPDATE`, [c.req.param('id')])).rowCount) throw new UserError('This record no longer exists.', 404);
  const added = [];
  for (const f of files) {
    if (f.size > MAX_UPLOAD) throw new UserError(`${f.name} is larger than 25 MB.`, 413);
    const bytes = Buffer.from(await f.arrayBuffer());
    const safe = (f.name || 'file').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-80) || 'file';
    const name = `${crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x')}_${safe}`;
    fs.mkdirSync(path.join(filesDir, 'original'), { recursive: true });
    fs.writeFileSync(path.join(filesDir, 'original', name), bytes, { mode: 0o600 });
    const type = sniff(bytes) || (/^[\w.+-]+\/[\w.+-]+$/.test(f.type) ? f.type : 'application/octet-stream');
    const sizes = ['original', ...await makeThumbs(filesDir, name, bytes)]; // small copies for grids and galleries
    await adminPool.query(`INSERT INTO tabella.files (name, mime_type, bytes, sha256, sizes) VALUES ($1, $2, $3, $4, $5)`,
      [name, type, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), sizes]);
    added.push({ name, visible_name: f.name || safe, mime_type: type, size: bytes.length, is_image: /^image\//.test(type) });
  }
  localAt = 0; // pick up the new names
  const idCol = t.columns.find(x => x.name === t.idColumn);
  const r = await c.get('db').query(`UPDATE ${qt(t)} SET ${q(col.name)} = coalesce(${q(col.name)}, '[]'::jsonb) || $1::jsonb WHERE ${q(t.idColumn)} = $2::${idCol.sqlType} RETURNING 1`, [JSON.stringify(added), c.req.param('id')]);
  if (!r.rowCount) throw new UserError('This record no longer exists.', 404);
  const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
  return c.json((await markLocal(t, [row]))[0], 201);
});
app.delete('/api/files/:schema/:table/:id/:column', async c => {
  const { cat, t, col } = await fileColumn(c);
  const { name } = await c.req.json().catch(() => ({}));
  if (typeof name !== 'string') throw new UserError('Which file?', 400);
  const idCol = t.columns.find(x => x.name === t.idColumn);
  // The file's bytes stay (other records or backups may refer to them); only this record lets go of it.
  await c.get('db').query(`UPDATE ${qt(t)} SET ${q(col.name)} = (SELECT coalesce(jsonb_agg(f), '[]'::jsonb) FROM jsonb_array_elements(coalesce(${q(col.name)}, '[]'::jsonb)) f WHERE f->>'name' <> $1)
    WHERE ${q(t.idColumn)} = $2::${idCol.sqlType}`, [name, c.req.param('id')]);
  const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
  return c.json((await markLocal(t, [row]))[0]);
});

// Local attachment copies. Only names recorded in tabella.files are served.
app.get('/files/:size/:name', async c => {
  const { size, name } = c.req.param();
  if (!FILE_SIZES.includes(size) || !/^[A-Za-z0-9._-]+$/.test(name) || !(await localFileNames()).has(name)) return c.text('Not found', 404);
  // Originals may be removed to save space; then the largest copy we still have is served.
  if (size !== 'original' && !fs.existsSync(path.join(filesDir, size, name))) await ensureThumbs(filesDir, name); // pictures from before thumbnails
  const file = (size === 'original' ? ['original', 'card_cover', 'small'] : [size, 'card_cover', 'original']).map(s => path.join(filesDir, s, name)).find(f => fs.existsSync(f));
  if (!file) return c.text('Not found', 404);
  // A file is served only if the account can read a record that refers to it.
  const cat = await catalog(c);
  let allowed = false;
  for (const t of Object.values(cat.tables)) for (const col of t.columns.filter(x => x.kind === 'file')) {
    if (allowed) break;
    allowed = (await c.get('db').query(`SELECT 1 FROM ${qt(t)} WHERE ${q(col.name)}::jsonb @> $1::jsonb LIMIT 1`, [JSON.stringify([{ name }])])).rowCount > 0;
  }
  if (!allowed) return c.text('Not found', 404);
  const bytes = fs.readFileSync(file);
  const meta = (await db.query('SELECT mime_type FROM tabella.files WHERE name=$1', [name])).rows[0];
  const type = sniff(bytes) || (size === 'original' && meta?.mime_type) || 'application/octet-stream';
  c.header('Content-Type', /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream');
  c.header('Cache-Control', 'private, max-age=86400, immutable');
  if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) c.header('Content-Disposition', 'attachment');
  return c.body(bytes);
});

// ---- the REST API reaches the rest of the app through the same handlers the screens use, under /api/v1 ----
// (records, upsert and batch are in src/api-v1.mjs; webhooks in src/webhooks.mjs). A read-only key can use only GET.
const sameAs = (method, v1, existing) => {
  const found = app.routes.find(r => r.method === method && r.path === existing);
  if (!found) throw new Error(`No ${method} ${existing} to offer as ${v1}`);
  app.on(method, v1, (c, next) => method !== 'GET' && c.get('readOnly') ? c.json({ error: 'This key is read-only.' }, 403) : found.handler(c, next));
};
for (const [method, v1, existing] of [
  ['GET', '/api/v1/views/:schema/:table', '/api/views/:schema/:table'], ['POST', '/api/v1/views/:schema/:table', '/api/views/:schema/:table'],
  ['PATCH', '/api/v1/views/:id', '/api/views/:id'], ['DELETE', '/api/v1/views/:id', '/api/views/:id'],
  ['POST', '/api/v1/records/:schema/:table/:id/links', '/api/links/:schema/:table/:id'], ['DELETE', '/api/v1/records/:schema/:table/:id/links', '/api/links/:schema/:table/:id'],
  ['GET', '/api/v1/records/:schema/:table/:id/comments', '/api/comments/:schema/:table/:id'], ['POST', '/api/v1/records/:schema/:table/:id/comments', '/api/comments/:schema/:table/:id'],
  ['PATCH', '/api/v1/comments/:cid', '/api/comments/:cid'], ['DELETE', '/api/v1/comments/:cid', '/api/comments/:cid'],
  ['PUT', '/api/v1/records/:schema/:table/:id/follow', '/api/follow/:schema/:table/:id'], ['DELETE', '/api/v1/records/:schema/:table/:id/follow', '/api/follow/:schema/:table/:id'],
  ['GET', '/api/v1/notifications', '/api/notifications'], ['POST', '/api/v1/notifications/read', '/api/notifications/read'],
  ['POST', '/api/v1/records/:schema/:table/:id/files/:column', '/api/files/:schema/:table/:id/:column'], ['DELETE', '/api/v1/records/:schema/:table/:id/files/:column', '/api/files/:schema/:table/:id/:column'],
  ['GET', '/api/v1/files/:size/:name', '/files/:size/:name'], ['GET', '/api/v1/people/:schema/:table', '/api/people/:schema/:table'],
  ['POST', '/api/v1/records/:schema/:table/:id/revert', '/api/rows/:schema/:table/:id/revert'],
  ['POST', '/api/v1/records/:schema/:table/:id/buttons/:column', '/api/buttons/:schema/:table/:id/:column'],
  ['GET', '/api/v1/field-types', '/api/field-types'], ['POST', '/api/v1/workspaces/:schema/tables', '/api/workspaces/:schema/tables'],
  ['POST', '/api/v1/tables/:schema/:table/fields', '/api/tables/:schema/:table/fields'], ['PATCH', '/api/v1/tables/:schema/:table/fields/:column', '/api/tables/:schema/:table/fields/:column'],
  ['DELETE', '/api/v1/tables/:schema/:table/fields/:column', '/api/tables/:schema/:table/fields/:column'],
  ['PATCH', '/api/v1/tables/:schema/:table', '/api/tables/:schema/:table'], ['DELETE', '/api/v1/tables/:schema/:table', '/api/tables/:schema/:table'],
]) sameAs(method, v1, existing);
app.all('/api/v1/*', c => c.json({ error: 'No such endpoint. See docs/API.md.' }, 404));

app.onError((e, c) => {
  // PostgreSQL errors get plain words; our own errors carry a status and a message for people; the auth library's
  // errors carry statusCode and body.message.
  const libStatus = typeof e.statusCode === 'number' ? e.statusCode : null;
  const message = pgMessage(e) || (libStatus && libStatus < 500 ? e.body?.message || e.message : null) || (typeof e.status === 'number' && e.status < 500 ? e.message : null);
  const status = (typeof e.status === 'number' && e.status) || libStatus || (e.code === '42501' || e.code === '25006' ? 403 : message ? 422 : 500);
  if (!message) console.error(e);
  return c.json({ error: message || 'Unable to complete the request. Please try again.', current: e.current }, status);
});

await db.query('SELECT 1');
await fontsAllowed().catch(() => {});
const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
  console.log(`${versionLabel}: http://${host}:${port}`);
  if (setupToken) console.log(`No accounts yet. Create the first administrator at: ${process.env.BETTER_AUTH_URL || `http://127.0.0.1:${port}`}/setup?token=${setupToken}`);
  if (!adminPool) console.log('ADMIN_DATABASE_URL is not set: accounts, groups and grants can only be changed with scripts.');
  metrics.autoEnabled.set(automations ? 1 : 0);
  automations?.start().then(() => startQueueSampler(() => automations.queueStats(), sampleMs)).catch(e => console.error('automations failed to start:', e.message));
  startLive().catch(e => { console.error('live updates failed to start:', e.message); keepLive(); });
  mailbox.start(); // reads replies every minute, once a mailbox is set up
  watchPools({ requests: db, auth: auth.pool, admin: adminPool });
  startDbProbe(process.env.DATABASE_URL, sampleMs);
  // Agents register themselves before anyone approves them. Registrations nobody approved within a week are removed
  // (now and once a day), so open registration can't pile up rows.
  const pruneClients = () => db.query(`DELETE FROM tabella_auth."oauthClient" c WHERE c."createdAt" < now() - interval '7 days'
    AND NOT EXISTS (SELECT 1 FROM tabella_auth."oauthConsent" k WHERE k."clientId" = c."clientId")
    AND NOT EXISTS (SELECT 1 FROM tabella_auth."oauthRefreshToken" r WHERE r."clientId" = c."clientId")`).catch(e => console.error('pruning unapproved agents:', e.message));
  pruneClients(); setInterval(pruneClients, 24 * 60 * 60 * 1000).unref();
});
async function shutdown() { shuttingDown = true; clearTimeout(liveRetry); server.close(); stopSamplers(); metrics.liveListener.set(0); await automations?.stop(); await liveListener?.end().catch(() => {}); await db.end(); await auth.pool.end(); await adminPool?.end(); process.exit(0); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
