// SPDX-License-Identifier: AGPL-3.0-or-later
// Agents over MCP, end to end on tabella_test: OAuth discovery, dynamic client registration, sign-in and consent in
// a real browser, token exchange with PKCE, MCP tool calls as the approving person's PostgreSQL role, history
// marking agent changes, and disconnecting an agent from My account. Live database unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { makeAgents, agentRoleName } from '../src/agents.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'agents-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 3, url = `http://127.0.0.1:${port}`;
const checks = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };
async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try { return JSON.stringify((await c.query(`SELECT (SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'tabella\\_test\\_%') r, (SELECT count(*) FROM tabella_auth."user") u`).catch(() => ({ rows: [] }))).rows); }
  finally { await c.end(); }
}
const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
const CB = 'http://127.0.0.1:9/callback';

async function connectAgent(account, name, { readOnly = false, groups = null } = {}) {
  const meta = await (await fetch(url + '/.well-known/oauth-authorization-server')).json();
  const client = await (await fetch(meta.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [CB], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url'), challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const au = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: CB, scope: 'openid profile email offline_access', state: 's1', code_challenge: challenge, code_challenge_method: 'S256', resource: url + '/mcp' })) au.searchParams.set(k, v);
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  let code = null;
  await p.route('http://127.0.0.1:9/**', r => { code = new URL(r.request().url()).searchParams.get('code'); r.fulfill({ body: 'done' }); });
  await p.goto(au.href);
  await expect(p).toHaveURL(/\/login\?/);
  await p.fill('[name=email]', account.email); await p.fill('[name=password]', account.password); await p.click('#login-form button');
  await expect(p).toHaveURL(/\/consent\?/);
  await expect(p.locator('h1')).toContainText(`Connect ${name}`);
  await p.screenshot({ path: path.join(out, `consent-${name.replace(/\W+/g, '-')}.png`) });
  if (readOnly) await p.check('[name=agent-mode][value=read]');
  if (groups) { await p.check('[name=agent-mode][value=own]'); for (const g of groups) await p.check(`[name=agent-group][value="${g}"]`); }
  await p.click('[data-consent=allow]');
  await expect.poll(() => code, { timeout: 8000 }).toBeTruthy();
  const tok = await (await fetch(meta.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier, resource: url + '/mcp' }) })).json();
  expect(tok.access_token).toBeTruthy();
  return { token: tok.access_token, clientId: client.client_id, page: p };
}
async function mcp(token, method, params) {
  const r = await fetch(url + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await r.text();
  const data = body.startsWith('{') ? JSON.parse(body) : JSON.parse(body.split('\n').find(l => l.startsWith('data: ')).slice(6));
  return data.result ?? { isError: true, content: [{ type: 'text', text: data.error?.message || 'error' }] };
}
const tool = async (token, name, args = {}) => { const r = await mcp(token, 'tools/call', { name, arguments: args }); return { error: !!r.isError, text: r.content[0].text, json: (() => { try { return JSON.parse(r.content[0].text); } catch { return null; } })() }; };

let failure;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const as = await (await fetch(url + '/.well-known/oauth-authorization-server')).json();
  const pr = await (await fetch(url + '/.well-known/oauth-protected-resource')).json();
  expect(as.registration_endpoint).toBe(url + '/api/auth/oauth2/register'); expect(pr.resource).toBe(url + '/mcp');
  const anon = await fetch(url + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  expect(anon.status).toBe(401); expect(anon.headers.get('www-authenticate')).toContain('resource_metadata=');
  check('Discovery documents served; the MCP endpoint refuses requests without a token and points to its metadata');

  const alice = await connectAgent(urls.accounts.alice, 'Alice Agent');
  check('An agent registers itself, the person signs in and approves on the consent page, and the agent gets a token (PKCE)');

  await mcp(alice.token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const tools = (await mcp(alice.token, 'tools/list', {})).tools.map(t => t.name);
  expect(tools).toEqual(['tabella_schema', 'tabella_records', 'tabella_write']); // no building tool: Alice builds nowhere
  const lt = await tool(alice.token, 'tabella_schema', { action: 'tables' });
  expect(lt.json.map(w => w.workspace)).toEqual(['archive', 'gallery', 'public']);
  const desc = await tool(alice.token, 'tabella_schema', { action: 'describe', table: 'Paintings' });
  expect((await tool(alice.token, 'tabella_schema', { action: 'describe' })).text).toContain('The describe action needs a table');
  expect(desc.json.fields.find(f => f.name === 'status').options).toEqual(['Available', 'Sold', 'Not For Sale']);
  const found = await tool(alice.token, 'tabella_records', { table: 'gallery.paintings', filters: [{ field: 'status', op: 'is', value: 'Sold' }] });
  expect(found.json.records.map(r => r.title)).toEqual(['Harbour']);
  const up = await tool(alice.token, 'tabella_write', { table: 'gallery.paintings', changes: [{ action: 'update', id: 11, values: { where_am_i: 'Moved by agent' } }] });
  expect(up.error).toBe(false);
  const created = { json: (await tool(alice.token, 'tabella_write', { table: 'gallery.paintings', changes: [{ action: 'create', values: { title: 'Agent study', themes: ['Sea'] } }] })).json[0].created };
  expect(created.json.title).toBe('Agent study');
  expect((await tool(alice.token, 'tabella_records', { table: 'gallery.paintings', id: created.json.id })).json.title).toBe('Agent study');
  expect((await one(`SELECT where_am_i FROM gallery.paintings WHERE id=11`)).where_am_i).toBe('Moved by agent');
  check('Tools list, describe, search with filters, update and create records as the approving person', tools);

  const bob = await connectAgent(urls.accounts.bob, 'Bob Agent');
  expect((await mcp(bob.token, 'tools/list', {})).tools.map(t => t.name)).toEqual(['tabella_schema', 'tabella_records']); // Bob can only read: no write tools at all
  expect((await tool(bob.token, 'tabella_schema', { action: 'tables' })).json.map(w => w.workspace)).toEqual(['public']);
  const hidden = await tool(bob.token, 'tabella_records', { table: 'gallery.paintings' });
  expect(hidden.error).toBe(true); expect(hidden.text).toContain('No table');
  const refused = await tool(bob.token, 'tabella_write', { table: 'public.artworks', changes: [{ action: 'update', id: 1, values: { notes: 'agent' } }] });
  expect(refused.error).toBe(true); expect(refused.text).toContain('tabella_write');
  check('A second person’s agent sees only that person’s tables, and a person who can only read gives their agent no write tools');

  const hist = await one(`SELECT actor, source, changed FROM tabella.changes WHERE table_name='paintings' AND row_id='11' ORDER BY id DESC LIMIT 1`).catch(() => null);
  // gallery.paintings is imported (not tracked by default); track it and make one more change to see the source
  if (!hist) {
    await db.query(`CREATE TRIGGER tabella_history AFTER INSERT OR UPDATE OR DELETE ON gallery.paintings FOR EACH ROW EXECUTE FUNCTION tabella.log_change('id')`);
    await tool(alice.token, 'tabella_write', { table: 'gallery.paintings', changes: [{ action: 'update', id: 11, values: { where_am_i: 'Moved again' } }] });
  }
  const h = await one(`SELECT actor, source FROM tabella.changes WHERE table_name='paintings' AND row_id='11' ORDER BY id DESC LIMIT 1`);
  expect(h).toEqual({ actor: 'alice@example.test (agent: Alice Agent)', source: 'mcp' }); // named, as the consent page promises
  check('History marks agent changes with the person, the agent and source “mcp”', h);

  // ---- the fuller tool set ----
  const write = (token, table, changes) => tool(token, 'tabella_write', { table, changes });
  const ups = await write(alice.token, 'gallery.paintings', [{ action: 'upsert', match: ['title'], values: { title: 'Agent study', status: 'Sold' } }]);
  expect([ups.json[0].updated.status, ups.json[0].updated.id]).toEqual(['Sold', created.json.id]);
  expect(Object.keys((await write(alice.token, 'gallery.paintings', [{ action: 'upsert', match: ['title'], values: { title: 'Brand new', status: 'Available' } }])).json[0])).toEqual(['created']);
  const count = async () => (await one('SELECT count(*)::int n FROM gallery.paintings')).n, n0 = await count();
  const batch = await write(alice.token, 'gallery.paintings', [{ action: 'create', values: { title: 'B1' } }, { action: 'create', values: { title: 'B2' } }, { action: 'update', id: 11, values: { notes: 'batched' } }]);
  expect([batch.json.length, batch.json[2].updated.notes, await count()]).toEqual([3, 'batched', n0 + 2]);
  const broken = await write(alice.token, 'gallery.paintings', [{ action: 'create', values: { title: 'B3' } }, { action: 'update', id: 11, values: { price: 'not a number' } }]);
  expect(broken.error).toBe(true); expect(broken.text).toContain('Change #2 (update)'); expect(await count()).toBe(n0 + 2); // all or nothing
  const noAction = await write(alice.token, 'gallery.paintings', [{ id: 11, values: { notes: 'x' } }]);
  expect(noAction.error).toBe(true); // every change names its action: nothing is a write by default
  await db.query(`INSERT INTO tabella.views (schema_name, table_name, name, type, position, config) VALUES ('gallery', 'paintings', 'Sold ones', 'grid', 1, '{"filters":[{"column":"status","op":"is","value":"Sold"}],"sort":[{"column":"title","dir":"desc"}]}')`);
  expect((await tool(alice.token, 'tabella_schema', { action: 'views', table: 'gallery.paintings' })).json.map(v => [v.name, v.filters.length])).toEqual([['Sold ones', 1]]);
  expect((await tool(alice.token, 'tabella_records', { table: 'gallery.paintings', view: 'Sold ones' })).json.records.map(r => r.title)).toEqual(['Harbour', 'Agent study']);
  const grouped = await tool(alice.token, 'tabella_records', { table: 'gallery.paintings', filters: [{ match: 'or', filters: [{ field: 'title', op: 'is', value: 'B1' }, { field: 'title', op: 'is', value: 'B2' }] }], limit: 1 });
  expect([grouped.json.matching, grouped.json.returned, grouped.json.next_offset]).toEqual([2, 1, 1]);
  const linked = await write(alice.token, 'gallery.paintings', [{ action: 'link', id: 12, link_field: 'link:painting_places:painting_id', target_id: 2 }]);
  expect(linked.error).toBe(false); expect((await one('SELECT count(*)::int n FROM gallery.painting_places WHERE painting_id = 12')).n).toBe(1);
  expect((await write(alice.token, 'gallery.paintings', [{ action: 'unlink', id: 12, link_field: 'link:painting_places:painting_id', target_id: 2 }])).error).toBe(false);
  expect((await write(alice.token, 'public.artworks', [{ action: 'comment', id: 1, body: 'Checked by the agent.' }])).error).toBe(false);
  expect((await tool(alice.token, 'tabella_records', { table: 'public.artworks', id: 1, comments: true })).json.comments.map(c => [c.author, c.body])).toEqual([['Alice Editor', 'Checked by the agent.']]);
  expect((await one(`SELECT author_role::text FROM tabella.comments`)).author_role).toBe(urls.accounts.alice.role); // written as her, under row-level security
  const notAi = await write(alice.token, 'gallery.paintings', [{ action: 'generate', id: 11, field: 'title' }]);
  expect(notAi.error).toBe(true); expect(notAi.text).toContain('No AI field');
  // Structure: no building tool for Alice; an administrator's agent has one.
  expect((await tool(alice.token, 'tabella_build', { action: 'add_field', table: 'public.artworks', label: 'Sneaky', type: 'text' })).error).toBe(true);
  const olive = await connectAgent(urls.accounts.olive, 'Olive Agent');
  expect((await mcp(olive.token, 'tools/list', {})).tools.map(t => t.name)).toEqual(['tabella_schema', 'tabella_records', 'tabella_build']); // she can change no table yet, but she builds
  const studio = await (await olive.page.request.post(url + '/api/workspaces', { headers: { Origin: url }, data: { label: 'Agent studio' } })).json();
  const madeTable = await tool(olive.token, 'tabella_build', { action: 'create_table', workspace: studio.schema, label: 'Agent leads' });
  if (madeTable.error) console.error('CREATE_TABLE', madeTable.text);
  expect(madeTable.error).toBe(false);
  const addedField = await tool(olive.token, 'tabella_build', { action: 'add_field', table: madeTable.json.key, label: 'Stage', type: 'single_select', options: ['New', 'Won'] });
  if (addedField.error) console.error('ADD_FIELD', addedField.text, JSON.stringify(madeTable.json));
  expect(addedField.error).toBe(false);
  expect((await tool(olive.token, 'tabella_build', { action: 'add_field', table: madeTable.json.key, label: 'Pitch', type: 'ai', prompt: 'Pitch {Name} in one line.' })).error).toBe(false);
  expect((await mcp(olive.token, 'tools/list', {})).tools.map(t => t.name)).toEqual(['tabella_schema', 'tabella_records', 'tabella_write', 'tabella_build']); // her new table is hers to change
  // An agent's vote is its person's one vote, given once and taken back.
  expect((await tool(olive.token, 'tabella_build', { action: 'add_field', table: madeTable.json.key, label: 'Votes', type: 'votes' })).error).toBe(false);
  const lead = (await write(olive.token, madeTable.json.key, [{ action: 'create', values: { name: 'Lead' } }])).json[0].created, voteCount = async () => (await one('SELECT count(*)::int n FROM tabella.votes')).n;
  const voted = await write(olive.token, madeTable.json.key, [{ action: 'vote', id: lead.id, field: 'Votes' }, { action: 'vote', id: lead.id, field: 'Votes' }]);
  expect([voted.error, await voteCount()]).toEqual([false, 1]);
  expect((await write(olive.token, madeTable.json.key, [{ action: 'unvote', id: lead.id, field: 'Votes' }])).error).toBe(false); expect(await voteCount()).toBe(0);
  const fields = (await tool(olive.token, 'tabella_schema', { action: 'describe', table: madeTable.json.key })).json.fields;
  expect(fields.find(f => f.label === 'Stage').options).toEqual(['New', 'Won']); expect(fields.find(f => f.label === 'Pitch').type).toBe('long_text');
  expect((await tool(olive.token, 'tabella_build', { action: 'add_field', table: madeTable.json.key, label: 'Press', type: 'button' })).error).toBe(true);
  check('Four tools, each with a required action: upsert, an all-or-nothing list of changes, views and paging, links, comments (written as the person), AI fields, and tables and fields only for administrators and builders');

  // ---- an agent approved to read only ----
  const reader = await connectAgent(urls.accounts.olive, 'Olive Reader', { readOnly: true });
  expect((await mcp(reader.token, 'tools/list', {})).tools.map(t => t.name)).toEqual(['tabella_schema', 'tabella_records']); // although Olive builds and writes
  expect((await tool(reader.token, 'tabella_records', { table: madeTable.json.key })).json.records.map(r => r.name)).toEqual(['Lead']);
  const n0reader = await one(`SELECT count(*)::int n FROM ${madeTable.json.key.split('.').map(x => pg.escapeIdentifier(x)).join('.')}`);
  expect((await tool(reader.token, 'tabella_write', { table: madeTable.json.key, changes: [{ action: 'create', values: { name: 'Sneaky' } }] })).error).toBe(true);
  expect(await one(`SELECT count(*)::int n FROM ${madeTable.json.key.split('.').map(x => pg.escapeIdentifier(x)).join('.')}`)).toEqual(n0reader);
  expect((await mcp(olive.token, 'tools/list', {})).tools.map(t => t.name)).toContain('tabella_write'); // her other agent keeps what she gave it
  await reader.page.goto(url + '/account');
  await expect(reader.page.locator('tr', { hasText: 'Olive Reader' })).toContainText('Read only'); await expect(reader.page.locator('tr', { hasText: 'Olive Agent' })).toContainText('As you');
  check('An agent approved to read only gets the read tools alone, whatever its person may do; My account shows which agents may write');

  // ---- an agent with access of its own: a role of its own, in only the groups its person chose ----
  const A = urls.accounts.alice, archive = PREFIX + 'g_archive_reader', gallery = PREFIX + 'g_gallery_editor';
  const own = await connectAgent(A, 'Alice Archivist', { groups: [archive, gallery] });
  await own.page.goto(url + '/account');
  expect((await tool(own.token, 'tabella_schema', { action: 'tables' })).json.map(w => w.workspace)).toEqual(['archive', 'gallery']); // not her public tables
  expect((await tool(own.token, 'tabella_write', { table: 'gallery.paintings', changes: [{ action: 'update', id: 11, values: { notes: 'by the archivist' } }] })).error).toBe(false);
  expect(await one(`SELECT actor, source FROM tabella.changes WHERE table_name = 'paintings' ORDER BY id DESC LIMIT 1`)).toEqual({ actor: `${A.email} (agent: Alice Archivist)`, source: 'mcp' });
  const agentRole = (await one(`SELECT agent_role FROM tabella_auth.agent_access a JOIN tabella_auth."oauthClient" c ON c."clientId" = a."clientId" WHERE c.name = 'Alice Archivist'`)).agent_role;
  expect(agentRole).toMatch(new RegExp('^' + PREFIX + 'a_[0-9a-f]{16}$'));
  expect((await db.query(`SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 ORDER BY 1`, [agentRole])).rows.map(r => r.rolname)).toEqual([archive, gallery, PREFIX + 'user']);
  await expect(own.page.locator('tr', { hasText: 'Alice Archivist' })).toContainText('Its own'); await expect(own.page.locator('tr', { hasText: 'Alice Archivist' })).toContainText('Archive readers');
  // Its person can give it only groups she is in herself.
  {
    const pool = new pg.Pool({ connectionString: urls.admin }), ag = makeAgents({ adminPool: pool, authPool: pool, prefix: PREFIX, authenticator: urls.appRole });
    const alice = (await one(`SELECT id, email, role, "pgRole" FROM tabella_auth."user" WHERE email = $1`, [A.email]));
    expect((await ag.offer(alice)).map(g => g.role).sort()).toEqual([archive, gallery, PREFIX + 'g_public_editor'].sort());
    await expect(ag.choose(alice, 'some-client', { mode: 'own', groups: [PREFIX + 'g_public_reader'] })).rejects.toThrow('groups you are in yourself');
    await expect(ag.choose(alice, 'some-client', { mode: 'own', groups: [] })).rejects.toThrow('at least one group');
    expect((await db.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [agentRoleName(PREFIX, alice.id, 'some-client')])).rowCount).toBe(0);
    await pool.end();
  }
  // Never more than its person: when Alice leaves the group, so does her agent, on its next call.
  await db.query(`REVOKE ${archive} FROM ${A.role}`);
  expect((await tool(own.token, 'tabella_schema', { action: 'tables' })).json.map(w => w.workspace)).toEqual(['gallery']);
  expect((await db.query(`SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 AND g.rolname = $2`, [agentRole, archive])).rowCount).toBe(0);
  await db.query(`GRANT ${archive} TO ${A.role}`);
  own.page.once('dialog', d => d.accept()); await own.page.goto(url + '/account'); await own.page.locator('tr', { hasText: 'Alice Archivist' }).locator('[data-click="disconnect-agent"]').click();
  await expect(own.page.locator('tr', { hasText: 'Alice Archivist' })).toHaveCount(0);
  expect((await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [agentRole])).rowCount).toBe(0); // its role goes with it
  check('An agent can have access of its own: its own PostgreSQL role in only the groups its person chose from hers, named in History, never more than she has, gone when disconnected');

  await alice.page.goto(url + '/account');
  await expect(alice.page.locator('text=Alice Agent')).toBeVisible();
  alice.page.once('dialog', d => d.accept());
  await alice.page.locator('[data-click="disconnect-agent"]').click();
  await expect(alice.page.locator('text=Alice Agent')).toHaveCount(0);
  const after = await tool(alice.token, 'tabella_schema', { action: 'tables' });
  expect(after.error).toBe(true); expect(after.text).toContain('disconnected');
  expect((await tool(bob.token, 'tabella_schema', { action: 'tables' })).error).toBe(false);
  check('Disconnecting an agent on My account stops its existing token at once; other agents keep working');

  // Deleting an account takes its own-access agents' roles with it.
  {
    const pool = new pg.Pool({ connectionString: urls.admin }), ag = makeAgents({ adminPool: pool, authPool: pool, prefix: PREFIX, authenticator: urls.appRole });
    const bobRow = await one(`SELECT id, email, role, "pgRole" FROM tabella_auth."user" WHERE email = $1`, [urls.accounts.bob.email]);
    await ag.choose(bobRow, 'bob-client', { mode: 'own', groups: [PREFIX + 'g_public_reader'] });
    const bobAgent = agentRoleName(PREFIX, bobRow.id, 'bob-client');
    expect((await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [bobAgent])).rowCount).toBe(1);
    const gone = await olive.page.request.delete(url + `/api/admin/users/${bobRow.id}`, { headers: { Origin: url } });
    expect(gone.status()).toBe(200);
    expect((await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [bobAgent])).rowCount).toBe(0);
    expect((await db.query(`SELECT count(*)::int n FROM tabella_auth.agent_access WHERE "userId" = $1`, [bobRow.id])).rows[0].n).toBe(0);
    await pool.end();
    check('Deleting an account removes its agents’ own roles too');
  }
} catch (e) { failure = e; console.error(e); console.error(log.split('\n').slice(-15).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); await db.end();
  if (liveBefore === await liveFingerprint()) check('Live database roles and accounts unchanged'); else failure ||= new Error('Live database changed');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
