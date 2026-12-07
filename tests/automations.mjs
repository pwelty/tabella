// SPDX-License-Identifier: AGPL-3.0-or-later
// Automations end to end on tabella_test: made in the admin screen and the API, triggered by changes from the app and
// from plain SQL, run through the pg-boss queue as their own PostgreSQL roles, with run history, failures and retries,
// webhooks, schedules ("Run now"), the on/off switch, and no loops. Live database unchanged.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd(), stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(root, 'artifacts', 'automations-' + stamp); fs.mkdirSync(out, { recursive: true });
const port = Number(process.env.TEST_PORT || 4319) + 4, url = `http://127.0.0.1:${port}`;
const checks = [];
const check = (name, detail) => { checks.push({ name, detail }); console.log('PASS', name); };
async function liveFingerprint() {
  const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL }); await c.connect();
  try { return JSON.stringify((await c.query(`SELECT (SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'tabella\\_test\\_%') r, (SELECT string_agg(nspname, ',' ORDER BY nspname) FROM pg_namespace) n`)).rows); }
  finally { await c.end(); }
}
const liveBefore = await liveFingerprint();
const urls = await resetTestDatabase();
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const hooks = [];
const hookServer = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { hooks.push({ ...JSON.parse(b || '{}'), __headers: req.headers, __raw: b }); res.end('ok'); }); });
await new Promise(r => hookServer.listen(0, '127.0.0.1', r));
const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: path.join(root, 'tests/fixtures/files') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch();
const one = async (sql, a) => (await db.query(sql, a)).rows[0];
const poll = (fn, expected, timeout = 20000) => expect.poll(fn, { timeout, intervals: [300, 500, 1000] }).toEqual(expected);
let failure;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(url + '/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 } }); const p = await ctx.newPage();
  const errors = []; p.on('pageerror', e => errors.push(e.message));
  const o = urls.accounts.olive;
  await p.goto(url + '/login'); await p.fill('[name=email]', o.email); await p.fill('[name=password]', o.password);
  await Promise.all([p.waitForURL(url + '/'), p.click('#login-form button')]);
  const api = async (method, u, data) => { const r = await p.request[method](url + u, { headers: { Origin: url }, data }); if (r.status() >= 400) throw new Error(`${method} ${u} ${r.status()} ${await r.text()}`); return r.json(); };
  const ws = await api('post', '/api/workspaces', { label: 'Shop' });
  await api('post', '/api/workspaces/shop/tables', { label: 'Orders' });
  await api('post', '/api/workspaces/shop/tables', { label: 'Tasks' });
  await api('post', '/api/tables/shop/orders/fields', { label: 'Status', type: 'single_select', options: ['Open', 'Paid'] });
  await api('post', '/api/tables/shop/orders/fields', { label: 'Note', type: 'text' });
  const group = ws.group;

  // 1) made in the screen: when Status changes, only if Paid, set Note
  await p.goto(url + '/admin/automations'); await p.locator('#new-automation').click();
  await p.locator('#auto-name').fill('Note paid orders');
  await p.locator('#auto-when').selectOption('field_changed');
  await p.locator('#auto-table').selectOption('shop.orders');
  await p.locator('[data-watch=status]').check();
  await p.locator('#auto-add-rule').click();
  await p.locator('[data-m="rules.0.field"]').selectOption('status'); await p.locator('[data-m="rules.0.value"]').fill('Paid');
  await p.locator('[data-add="actions.0.set"]').click();
  await p.locator('[data-m="actions.0.set.0.field"]').selectOption('note'); await p.locator('[data-m="actions.0.set.0.value"]').fill('Paid: {Name}');
  await p.locator(`[data-group="${group}"]`).check();
  await p.locator('#auto-save').click(); await p.waitForURL(/\/admin\/automations\/\d+$/);
  await p.goto(url + '/admin/automations');
  await expect(p.locator('.auto-card h2')).toHaveText(['Note paid orders']);
  const a1 = await one(`SELECT id, run_role FROM tabella.automations WHERE name='Note paid orders'`);
  expect(a1.run_role).toBe(`${PREFIX}auto_${a1.id}`);
  expect((await one(`SELECT pg_has_role($1, $2, 'MEMBER') m`, [a1.run_role, group])).m).toBe(true);
  check('Automation made in the admin screen gets its own PostgreSQL role in the chosen group', a1);

  // 2) by API: when an order is created, add a task and call a webhook
  await api('post', '/api/admin/automations', { name: 'Task per order', table: 'shop.orders', trigger: { type: 'created' }, groups: [group], actions: [{ type: 'create_record', table: 'shop.tasks', values: { name: 'Ship {Name}' } }] });
  await api('post', '/api/admin/automations', { name: 'Tell the webhook', table: 'shop.orders', trigger: { type: 'created' }, groups: [group], actions: [{ type: 'webhook', url: hookUrl }] });

  // a change through the app...
  await api('post', '/api/rows/shop/orders', { values: { name: 'Order A', status: 'Open' } });
  await poll(async () => (await db.query(`SELECT name FROM shop.tasks ORDER BY id`)).rows.map(r => r.name), ['Ship Order A']);
  await poll(() => hooks.map(h => h.record?.name), ['Order A']);
  // ...and one by plain SQL both trigger automations
  await db.query(`INSERT INTO shop.orders (name, status) VALUES ('Order B', 'Open')`);
  await poll(async () => (await db.query(`SELECT name FROM shop.tasks ORDER BY id`)).rows.map(r => r.name), ['Ship Order A', 'Ship Order B']);
  await db.query(`UPDATE shop.orders SET status = 'Paid' WHERE name = 'Order B'`);
  await poll(async () => (await one(`SELECT note FROM shop.orders WHERE name='Order B'`)).note, 'Paid: Order B');
  await db.query(`UPDATE shop.orders SET status = 'Open', note = NULL WHERE name = 'Order A'`); // condition false: no note
  await new Promise(r => setTimeout(r, 3000));
  expect((await one(`SELECT note FROM shop.orders WHERE name='Order A'`)).note).toBe(null);
  const src = await one(`SELECT actor, source FROM tabella.changes WHERE table_name='tasks' ORDER BY id DESC LIMIT 1`);
  expect(src).toEqual({ actor: 'automation: Task per order', source: 'automation' });
  expect(hooks.length).toBe(2); // the automation's own task inserts did not start anything
  check('Changes from the app and from plain SQL start automations: create a record, update with a condition and a {Field} template, call a webhook; automation changes are marked and start no others');

  // failure: an automation whose access doesn't include the target table fails, is retried, and says why
  await api('post', '/api/admin/automations', { name: 'Wrong access', table: 'shop.orders', trigger: { type: 'created' }, groups: [`${PREFIX}g_public_reader`], actions: [{ type: 'create_record', table: 'shop.tasks', values: { name: 'x' } }] });
  await db.query(`INSERT INTO shop.orders (name) VALUES ('Order C')`);
  const bad = (await one(`SELECT id FROM tabella.automations WHERE name='Wrong access'`)).id;
  await poll(async () => (await db.query(`SELECT status FROM tabella.automation_runs WHERE automation_id=$1 LIMIT 1`, [bad])).rows.map(r => r.status), ['failed']);
  const err = await one(`SELECT detail->>'error' e FROM tabella.automation_runs WHERE automation_id=$1 ORDER BY id LIMIT 1`, [bad]);
  expect(err.e).toContain('doesn’t include the table');
  check('An automation without access to a table fails with a plain reason in its run history (PostgreSQL decides), and is retried', err);

  // schedule + run now; switch off
  await api('post', '/api/admin/automations', { name: 'Daily digest', trigger: { type: 'schedule', every: 'daily', time: '08:30' }, groups: [group], actions: [{ type: 'create_record', table: 'shop.tasks', values: { name: 'Daily check' } }] });
  const sched = await one(`SELECT id, trigger FROM tabella.automations WHERE name='Daily digest'`);
  expect(sched.trigger.cron).toBe('30 8 * * *');
  await api('post', `/api/admin/automations/${sched.id}/run`, {});
  await poll(async () => (await db.query(`SELECT count(*)::int n FROM shop.tasks WHERE name='Daily check'`)).rows[0].n, 1);
  const scheds = (await db.query(`SELECT key, cron FROM tabella_jobs.schedule`)).rows;
  expect(scheds.some(s => s.key === String(sched.id) && s.cron === '30 8 * * *')).toBe(true);
  await p.goto(url + '/admin/automations');
  await p.locator(`[data-auto="${a1.id}"] [data-auto-toggle]`).uncheck(); await expect(p.locator('#toast')).toContainText('Automation off');
  await db.query(`UPDATE shop.orders SET status = 'Paid' WHERE name = 'Order A'`);
  await new Promise(r => setTimeout(r, 3000));
  expect((await one(`SELECT note FROM shop.orders WHERE name='Order A'`)).note).toBe(null);
  await p.reload();
  await expect(p.locator(`[data-auto="${a1.id}"] .admin-table`)).toContainText('Done');
  await p.screenshot({ path: path.join(out, '01-automations.png'), fullPage: true });
  expect(errors).toEqual([]);
  check('Scheduled automation: cron stored in the queue, “Run now” works; switching an automation off stops it; run history on the screen');

  // ---- edit and test ----
  await p.goto(url + `/admin/automations/${a1.id}`);
  await expect(p.locator('#auto-name')).toHaveValue('Note paid orders'); await expect(p.locator('[data-watch=status]')).toBeChecked();
  await p.locator('[data-m="actions.0.set.0.value"]').fill('Settled: {Name} (was {Status (before)})');
  await p.locator('#auto-add-step').click(); await p.locator('[data-m="actions.1.type"]').selectOption('webhook'); await p.locator('[data-m="actions.1.url"]').fill(hookUrl);
  await Promise.all([p.waitForResponse(r => r.url().endsWith(`/api/admin/automations/${a1.id}`) && r.request().method() === 'PUT'), p.locator('#auto-save').click()]);
  await expect(p.locator('#toast')).toContainText('Saved');
  const edited = await one('SELECT name, run_role, trigger, condition, actions FROM tabella.automations WHERE id = $1', [a1.id]);
  expect(edited.run_role).toBe(a1.run_role); expect(edited.trigger).toEqual({ type: 'field_changed', fields: ['status'] });
  expect(edited.condition).toEqual({ match: 'and', rules: [{ field: 'status', op: 'is', value: 'Paid' }] });
  expect(edited.actions[0]).toEqual({ type: 'update_record', values: { note: 'Settled: {Name} (was {Status (before)})' } });
  expect(edited.actions[1].secret).toMatch(/^[A-Za-z0-9_-]{30,}$/);
  await expect(p.locator('input[aria-label="Signing secret"]')).toHaveValue(edited.actions[1].secret);
  // Try it on Order B (Paid): shows what it would do; nothing changes, nothing is sent.
  const orderB = (await one(`SELECT id, note FROM shop.orders WHERE name = 'Order B'`)), sent = hooks.length, runsBefore = (await one('SELECT count(*)::int n FROM tabella.automation_runs')).n;
  await p.locator('#auto-test [name=record]').fill(String(orderB.id)); await p.locator('#auto-test-run').click();
  await expect(p.locator('#auto-test-result')).toContainText(`It would run on record ${orderB.id}`);
  await expect(p.locator('#auto-test-result')).toContainText('Note → “Settled: Order B (was Paid)”');
  await expect(p.locator('#auto-test-result .auto-pre')).toContainText('"name": "Order B"');
  const orderA = (await one(`SELECT id FROM shop.orders WHERE name = 'Order A'`));
  await db.query(`UPDATE shop.orders SET status = 'Open' WHERE id = $1`, [orderA.id]);
  await p.locator('#auto-test [name=record]').fill(String(orderA.id)); await p.locator('#auto-test-run').click();
  await expect(p.locator('#auto-test-result')).toContainText('It would not run');
  expect((await one(`SELECT note FROM shop.orders WHERE id = $1`, [orderB.id])).note).toBe(orderB.note);
  expect([hooks.length, (await one('SELECT count(*)::int n FROM tabella.automation_runs')).n]).toEqual([sent, runsBefore]);
  expect(errors).toEqual([]);
  check('An automation is edited in place (same role and history; a signing secret is made for its webhook) and tested on a real record: the result is shown, nothing is changed or sent');

  // ---- “starts to match” with several conditions; the webhook says what changed and is signed ----
  await api('post', '/api/admin/automations', { name: 'Sold once', table: 'shop.orders', trigger: { type: 'matches' }, groups: [group],
    condition: { match: 'and', rules: [{ field: 'status', op: 'is', value: 'Paid' }, { field: 'note', op: 'not_contains', value: 'skip' }] }, actions: [{ type: 'webhook', url: hookUrl, headers: { 'X-Key': 'k1' } }] });
  const sold = await one(`SELECT id, actions FROM tabella.automations WHERE name = 'Sold once'`);
  const soldCalls = () => hooks.filter(h => h.automation?.name === 'Sold once');
  await db.query(`INSERT INTO shop.orders (name, status) VALUES ('Order D', 'Open'), ('Order E', 'Open')`);
  await db.query(`UPDATE shop.orders SET status = 'Paid' WHERE name = 'Order D'`);
  await poll(() => soldCalls().map(h => [h.record?.name, h.previous, h.event.type, h.event.changed]), [['Order D', { status: 'Open' }, 'matches', ['status']]]);
  const call = soldCalls()[0];
  expect(call.__headers['x-tabella-signature']).toBe('sha256=' + crypto.createHmac('sha256', sold.actions[0].secret).update(call.__raw).digest('hex'));
  expect([call.__headers['x-key'], call.__headers['x-tabella-event']]).toEqual(['k1', 'matches']);
  await db.query(`UPDATE shop.orders SET name = 'Order D2' WHERE name = 'Order D'`); // still matching: not again
  await db.query(`UPDATE shop.orders SET status = 'Paid', note = 'skip this' WHERE name = 'Order E'`); // second condition fails
  await new Promise(r => setTimeout(r, 3000));
  expect(soldCalls().length).toBe(1);
  expect((await api('post', '/api/admin/automations', { name: 'No conditions', table: 'shop.orders', trigger: { type: 'matches' }, groups: [group], actions: [{ type: 'webhook', url: hookUrl }] }).catch(e => e.message))).toContain('422');
  check('“Starts to match” runs once when a record first meets every condition; the webhook carries the record, the previous values and the changed fields, a valid signature and any extra headers');

  // ---- a button on the record ----
  await api('post', '/api/admin/automations', { name: 'Flag it', table: 'shop.orders', trigger: { type: 'button', label: 'Flag' }, groups: [group], actions: [{ type: 'update_record', values: { note: 'Flagged: {Name}' } }] });
  const flag = await one(`SELECT id FROM tabella.automations WHERE name = 'Flag it'`);
  await p.goto(url + `/#/shop/orders?record=${orderA.id}`);
  await expect(p.locator('#record-buttons [data-press]')).toHaveText(['⚡ Flag']);
  await p.locator('#record-buttons [data-press]').click(); await expect(p.locator('#toast')).toContainText('“Flag” started');
  await poll(async () => (await one(`SELECT note FROM shop.orders WHERE id = $1`, [orderA.id])).note, 'Flagged: Order A');
  expect((await one(`SELECT status, detail->>'by' AS by FROM tabella.automation_runs WHERE automation_id = $1`, [flag.id]))).toEqual({ status: 'ok', by: o.email });
  expect((await p.request.post(`${url}/api/automations/${flag.id}/press`, { headers: { Origin: url }, data: { record: 999999 } })).status()).toBe(404);
  expect((await p.request.post(`${url}/api/automations/${sold.id}/press`, { headers: { Origin: url }, data: { record: orderA.id } })).status()).toBe(404); // not a button
  check('A button automation shows in the record panel; pressing it runs the automation on that record and the run says who pressed it');

  // ---- an incoming webhook ----
  await api('post', '/api/admin/automations', { name: 'Inbound', trigger: { type: 'webhook' }, groups: [group], actions: [{ type: 'create_record', table: 'shop.tasks', values: { name: 'From n8n: {payload.title} ({payload.order.total})' } }] });
  const inbound = await one(`SELECT id, trigger FROM tabella.automations WHERE name = 'Inbound'`);
  const hookIn = (tok, body, type = 'application/json') => fetch(`${url}/hooks/${tok}`, { method: 'POST', headers: { 'Content-Type': type }, body }); // no cookie, no Origin: another server
  expect((await hookIn(inbound.trigger.token, JSON.stringify({ title: 'New lead', order: { total: 42 } }))).status).toBe(202);
  await poll(async () => (await db.query(`SELECT name FROM shop.tasks WHERE name LIKE 'From n8n%'`)).rows.map(r => r.name), ['From n8n: New lead (42)']);
  expect((await hookIn('x'.repeat(32), '{}')).status).toBe(404);
  expect((await hookIn(inbound.trigger.token, '{not json')).status).toBe(400);
  await api('put', `/api/admin/automations/${inbound.id}`, { name: 'Inbound renamed', trigger: { type: 'webhook' }, groups: [group], actions: [{ type: 'create_record', table: 'shop.tasks', values: { name: 'x' } }] });
  expect((await one('SELECT trigger FROM tabella.automations WHERE id = $1', [inbound.id])).trigger.token).toBe(inbound.trigger.token); // the address survives an edit
  await api('patch', `/api/admin/automations/${inbound.id}`, { enabled: false });
  expect((await hookIn(inbound.trigger.token, '{}')).status).toBe(409);
  const tested = await api('post', `/api/admin/automations/${inbound.id}/test`, { payload: { title: 'Dry' } });
  expect(tested.actions[0]).toMatchObject({ type: 'create_record', table: 'shop.tasks' });
  expect((await one(`SELECT count(*)::int n FROM shop.tasks WHERE name = 'x'`)).n).toBe(0);
  check('An incoming webhook starts its automation with no account, and its JSON body fills {payload.…}; wrong addresses, bad JSON and a switched-off automation are refused; the address survives edits');

  // ---- button fields ----
  await p.goto(url + '/#/shop/orders'); await p.reload(); await expect(p.locator('#page-title')).toContainText('Orders');
  await p.locator('#add-field').click();
  await p.locator('#field-form [name=label]').fill('Look up'); await p.locator('#field-type').selectOption('button');
  await p.locator('#field-form [name=btn_text]').fill('Open'); await p.locator('#field-form [name=btn_url]').fill(`${hookUrl}?q={Name}&s={Status}`);
  await p.locator('#field-add').click(); await expect(p.locator('#toast')).toContainText('Field “Look up” added');
  const rowA = p.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Order A' });
  await expect(rowA.locator('[data-button]')).toHaveText('Open');
  const [popup] = await Promise.all([ctx.waitForEvent('page'), rowA.locator('[data-button]').click()]);
  await popup.waitForURL(/\/hook\?q=/); expect(popup.url()).toBe(`${hookUrl}?q=Order%20A&s=Open`); await popup.close();
  await expect(p.locator('#drawer')).toBeHidden(); await expect(p.locator('.tabulator-editing')).toHaveCount(0); // the button was pressed, not the row
  expect((await db.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema = 'shop' AND table_name = 'orders' AND column_name LIKE 'calc%'`)).rows[0].n).toBe(0); // no column: a button holds no data
  // A button that runs an automation, asking first; and one that calls a webhook.
  await api('post', '/api/tables/shop/orders/fields', { label: 'Flag', type: 'button', button: { text: 'Flag it', action: 'automation', automation: flag.id, style: 'primary', confirm: 'Flag this order?' } });
  await api('post', '/api/tables/shop/orders/fields', { label: 'Framer', type: 'button', button: { text: 'Send to framer', action: 'webhook', url: hookUrl, who: 'editors' } });
  const cat = await api('get', '/api/catalog?fresh=1'), cols = cat.tables['shop.orders'].columns.filter(c => c.kind === 'button');
  expect(cols.map(c => c.button)).toEqual([{ text: 'Open', action: 'url', style: 'plain', confirm: null, who: 'everyone' }, { text: 'Flag it', action: 'automation', style: 'primary', confirm: 'Flag this order?', who: 'everyone' }, { text: 'Send to framer', action: 'webhook', style: 'plain', confirm: null, who: 'editors' }]);
  expect(JSON.stringify(cat)).not.toContain(hookUrl.replace('/hook', '')); // neither addresses nor secrets reach the browser
  await p.reload(); await expect(p.locator('#grid .tabulator-table .tabulator-row').first().locator('[data-button]')).toHaveCount(3); await p.screenshot({ path: path.join(out, '04-buttons.png') });
  await db.query(`UPDATE shop.orders SET note = NULL WHERE id = $1`, [orderB.id]);
  await p.goto(url + `/#/shop/orders?record=${orderB.id}`); await p.reload();
  const flagButton = p.locator('#drawer [data-button]', { hasText: 'Flag it' });
  let asked = ''; p.once('dialog', d => { asked = d.message(); d.accept(); });
  await flagButton.click(); await expect(p.locator('#toast')).toContainText('“Flag it” started'); expect(asked).toBe('Flag this order?');
  await poll(async () => (await one(`SELECT note FROM shop.orders WHERE id = $1`, [orderB.id])).note, 'Flagged: Order B');
  const framer = cols[2].name, sentBefore = hooks.length;
  const pressed = await api('post', `/api/buttons/shop/orders/${orderB.id}/${encodeURIComponent(framer)}`);
  expect(pressed).toEqual({ sent: 200 });
  const delivered = hooks.at(-1), settings = await api('get', `/api/buttons/shop/orders/${encodeURIComponent(framer)}/settings`);
  expect([hooks.length, delivered.button, delivered.event.type, delivered.event.by, delivered.record.name]).toEqual([sentBefore + 1, { field: 'Framer', text: 'Send to framer' }, 'button', o.email, 'Order B']);
  expect(delivered.__headers['x-tabella-signature']).toBe('sha256=' + crypto.createHmac('sha256', settings.secret).update(delivered.__raw).digest('hex'));
  // Someone who can only read the table: the link works, the editors-only button doesn't, and it shows as off.
  const bob = urls.accounts.bob;
  await db.query(`GRANT USAGE ON SCHEMA shop TO ${pg.escapeIdentifier(bob.role)}; GRANT SELECT ON shop.orders TO ${pg.escapeIdentifier(bob.role)}`);
  const bctx = await browser.newContext(); const bp = await bctx.newPage();
  await bp.goto(url + '/login'); await bp.fill('[name=email]', bob.email); await bp.fill('[name=password]', bob.password); await Promise.all([bp.waitForURL(url + '/'), bp.click('#login-form button')]);
  const asBob = (column, id = orderB.id) => bp.request.post(`${url}/api/buttons/shop/orders/${id}/${encodeURIComponent(column)}`, { headers: { Origin: url } });
  expect((await asBob(framer)).status()).toBe(403);
  expect(await (await asBob(cols[0].name)).json()).toEqual({ open: `${hookUrl}?q=Order%20B&s=Paid` });
  expect((await asBob(cols[0].name, 999999)).status()).toBe(404);
  await bp.goto(url + '/#/shop/orders'); await expect(bp.locator('#grid .tabulator-table .tabulator-row').first().locator('[data-button][aria-disabled=true]')).toHaveText('Send to framer');
  await bctx.close();
  // Edit and delete.
  await p.goto(url + '/#/shop/orders'); await p.reload(); await expect(p.locator('#page-title')).toContainText('Orders');
  await api('patch', `/api/tables/shop/orders/fields/${encodeURIComponent(framer)}`, { button: { text: 'To the framer', action: 'webhook', url: hookUrl, style: 'danger', who: 'everyone' } });
  const after = await api('get', `/api/buttons/shop/orders/${encodeURIComponent(framer)}/settings`);
  expect([after.text, after.style, after.secret]).toEqual(['To the framer', 'danger', settings.secret]); // same address: same secret
  expect((await api('post', '/api/tables/shop/orders/fields', { label: 'Bad', type: 'button', button: { text: 'x', action: 'url', url: 'javascript:alert(1)' } }).catch(e => e.message))).toContain('422');
  await api('delete', `/api/tables/shop/orders/fields/${encodeURIComponent(cols[0].name)}`);
  expect((await api('get', '/api/catalog?fresh=1')).tables['shop.orders'].columns.filter(c => c.kind === 'button').length).toBe(2);
  expect(errors).toEqual([]);
  check('Button fields: a button in every row that opens a link built from the record, runs an automation (asking first) or calls a signed webhook; kept to editors when set so; its address and secret never reach the browser');

  await p.goto(url + `/admin/automations/${sold.id}`); await p.locator('#auto-test-run').click(); await expect(p.locator('#auto-test-result')).toContainText('It would'); await p.screenshot({ path: path.join(out, '02-editor.png'), fullPage: true });
  await p.goto(url + '/admin/automations'); await p.screenshot({ path: path.join(out, '03-list.png'), fullPage: true });
  await p.locator(`[data-auto="${bad}"] [data-click="auto-delete"]`).click({ trial: true });
  p.once('dialog', d => d.accept()); await p.locator(`[data-auto="${bad}"] [data-click="auto-delete"]`).click();
  await expect(p.locator(`[data-auto="${bad}"]`)).toHaveCount(0);
  expect((await one(`SELECT count(*)::int n FROM pg_roles WHERE rolname=$1`, [`${PREFIX}auto_${bad}`])).n).toBe(0);
  check('Deleting an automation removes its role');
} catch (e) { failure = e; console.error(e); console.error('RUNS', JSON.stringify((await db.query(`SELECT a.name, r.status, r.detail FROM tabella.automation_runs r JOIN tabella.automations a ON a.id = r.automation_id ORDER BY r.id DESC LIMIT 6`)).rows)); console.error(log.split('\n').slice(-20).join('\n')); }
finally {
  await browser.close(); server.kill('SIGTERM'); hookServer.close(); await db.end();
  if (liveBefore === await liveFingerprint()) check('Live database roles and schemas unchanged'); else failure ||= new Error('Live database changed');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ passed: !failure, checks, failure: failure?.stack }, null, 2));
  console.log('ARTIFACTS', out); if (failure) process.exitCode = 1;
}
