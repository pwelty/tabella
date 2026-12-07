// SPDX-License-Identifier: AGPL-3.0-or-later
// Admin screens and API for automations, the button that runs one on a record, and the address an outside service
// calls to start one (an incoming webhook).
import crypto from 'node:crypto';
import { automationsPage, automationEditorPage } from '../views-account.mjs';
import { listGroups } from './access.mjs';
import { getRow } from './data.mjs';
import { CONDITION_OPS } from './automations.mjs';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const CRON = /^(\S+\s+){4}\S+$/;
const SCHEDULES = { hourly: '0 * * * *', daily: '0 9 * * *', weekly: '0 9 * * 1' };
const TRIGGERS = ['created', 'updated', 'field_changed', 'matches', 'deleted', 'button', 'schedule', 'webhook'];
const HAS_RECORD = ['created', 'updated', 'field_changed', 'matches', 'button'];
const token = () => crypto.randomBytes(24).toString('base64url');

// before: the automation as stored (when editing), so its secrets and its webhook address stay the same.
function clean(b, cat, before = null) {
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(422, 'Give the automation a name.');
  const type = b.trigger?.type;
  if (!TRIGGERS.includes(type)) throw new HttpError(422, 'Choose when it runs.');
  const trigger = { type };
  let table = null;
  if (type === 'schedule') {
    trigger.cron = SCHEDULES[b.trigger.every] || String(b.trigger.cron || '').trim();
    if (b.trigger.every && SCHEDULES[b.trigger.every] && b.trigger.time && /^\d{1,2}:\d{2}$/.test(b.trigger.time) && b.trigger.every !== 'hourly') {
      const [h, m] = b.trigger.time.split(':').map(Number); trigger.cron = `${m} ${h} * * ${b.trigger.every === 'weekly' ? '1' : '*'}`; trigger.time = b.trigger.time;
    }
    if (!CRON.test(trigger.cron)) throw new HttpError(422, 'Choose a schedule (or a five-part cron expression).');
    trigger.every = b.trigger.every || 'custom'; trigger.tz = String(b.trigger.tz || 'America/New_York');
  } else if (type === 'webhook') {
    trigger.token = before?.trigger?.type === 'webhook' && before.trigger.token ? before.trigger.token : token();
  } else {
    table = cat.tables[b.table];
    if (!table || table.isJunction) throw new HttpError(422, 'Choose the table to watch.');
    if (type === 'field_changed') {
      trigger.fields = [...new Set([].concat(b.trigger.fields ?? b.trigger.field ?? []))].filter(f => table.columns.some(c => c.name === f));
      if (!trigger.fields.length) throw new HttpError(422, 'Choose the field or fields to watch.');
    }
    if (type === 'button') { trigger.label = String(b.trigger.label || name).trim().slice(0, 40); }
  }
  const raw = b.condition?.rules ? b.condition : b.condition?.field ? { match: 'and', rules: [b.condition] } : null;
  let condition = null;
  if (raw && table) {
    const rules = raw.rules.slice(0, 10).filter(r => r?.field).map(r => {
      if (!table.columns.some(c => c.name === r.field)) throw new HttpError(422, 'A condition names a field this table doesn’t have.');
      return { field: String(r.field), op: CONDITION_OPS.includes(r.op) ? r.op : 'is', value: String(r.value ?? '').slice(0, 500) };
    });
    if (rules.length) condition = { match: raw.match === 'or' ? 'or' : 'and', rules };
  }
  if (type === 'matches' && !condition) throw new HttpError(422, 'Add at least one condition: the automation runs when a record starts to match them.');
  const old = (before?.actions || []).filter(a => a.type === 'webhook');
  const actions = (Array.isArray(b.actions) ? b.actions : []).slice(0, 10).map(a => {
    if (a.type === 'update_record') {
      if (!HAS_RECORD.includes(type)) throw new HttpError(422, 'Updating the record needs a trigger that has a record (created, updated, field changed, starts matching, or the button).');
      const values = Object.fromEntries(Object.entries(Object(a.values)).filter(([k]) => table.columns.some(c => c.name === k)));
      if (!Object.keys(values).length) throw new HttpError(422, 'Choose the field to set.');
      return { type: 'update_record', values };
    }
    if (a.type === 'create_record') { if (!cat.tables[a.table]) throw new HttpError(422, 'Choose the table to add a record to.'); return { type: 'create_record', table: a.table, values: Object(a.values) }; }
    if (a.type === 'webhook') {
      if (!/^https?:\/\/\S+$/i.test(a.url || '')) throw new HttpError(422, 'Enter the webhook address (http:// or https://).');
      const headers = Object.fromEntries(Object.entries(Object(a.headers)).slice(0, 5).filter(([k, v]) => /^[A-Za-z][A-Za-z0-9-]{0,60}$/.test(k) && typeof v === 'string' && v && v.length <= 1000 && !/[\r\n]/.test(v) && !/^(host|content-length|content-type|x-tabella-signature)$/i.test(k)));
      // The signing secret is made here and kept for as long as the address stays the same.
      const secret = old.find(o => o.url === a.url && o.secret)?.secret || token();
      return { type: 'webhook', url: a.url, secret, ...(Object.keys(headers).length ? { headers } : {}) };
    }
    if (a.type === 'email') { if (!a.to) throw new HttpError(422, 'Enter who the email goes to.'); return { type: 'email', to: String(a.to), subject: String(a.subject || ''), body: String(a.body || '') }; }
    throw new HttpError(422, 'Choose what it does.');
  });
  if (!actions.length) throw new HttpError(422, 'Add at least one action.');
  return { name, trigger, condition, actions, schema_name: table?.schema || null, table_name: table?.name || null };
}

export function registerAutomationRoutes(app, ctx) {
  const admin = c => {
    if (c.get('user').role !== 'admin') throw new HttpError(403, 'Only administrators can manage automations.');
    if (!ctx.adminPool || !ctx.automations) throw new HttpError(503, 'Automations need ADMIN_DATABASE_URL on the server.');
  };
  const one = async aid => (await ctx.adminPool.query('SELECT * FROM tabella.automations WHERE id = $1', [Number(aid) || 0])).rows[0] || null;
  const groupsOfAuto = async a => a.run_role ? (await ctx.adminPool.query(`SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 AND g.rolname <> $2`, [a.run_role, ctx.prefix + 'user'])).rows.map(r => r.rolname) : [];
  const chosenGroups = async b => {
    const groups = (Array.isArray(b.groups) ? b.groups : []).filter(g => typeof g === 'string');
    const known = new Set((await listGroups(ctx.adminPool, { prefix: ctx.prefix })).map(g => g.role));
    if (!groups.length || groups.some(g => !known.has(g))) throw new HttpError(422, 'Choose the groups whose access this automation runs with.');
    return groups;
  };

  app.get('/admin/automations', async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    if (!ctx.adminPool) return c.text('Automations need ADMIN_DATABASE_URL.', 503);
    const autos = (await ctx.adminPool.query(`SELECT a.*, (SELECT json_agg(r ORDER BY r.id DESC) FROM (SELECT id, at, status, attempt, detail FROM tabella.automation_runs WHERE automation_id = a.id ORDER BY id DESC LIMIT 8) r) AS runs
      FROM tabella.automations a ORDER BY a.id`)).rows;
    const groups = await listGroups(ctx.adminPool, { prefix: ctx.prefix });
    const groupsByAuto = {};
    for (const a of autos) groupsByAuto[a.id] = await groupsOfAuto(a);
    return c.html(automationsPage(c.get('user'), { autos, cat: await ctx.catalog(c, true), groups, groupsByAuto }));
  });
  // The editor: a new automation, or an existing one with its recent runs.
  app.get('/admin/automations/:id', async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    if (!ctx.adminPool) return c.text('Automations need ADMIN_DATABASE_URL.', 503);
    const isNew = c.req.param('id') === 'new', a = isNew ? null : await one(c.req.param('id'));
    if (!isNew && !a) return c.redirect('/admin/automations');
    const runs = a ? (await ctx.adminPool.query('SELECT id, at, status, attempt, detail FROM tabella.automation_runs WHERE automation_id = $1 ORDER BY id DESC LIMIT 50', [a.id])).rows : [];
    return c.html(automationEditorPage(c.get('user'), { a, runs, cat: await ctx.catalog(c, true), groups: await listGroups(ctx.adminPool, { prefix: ctx.prefix }), chosen: a ? await groupsOfAuto(a) : [],
      mailer: !!ctx.accounts.mailer, publicURL: ctx.publicURL }));
  });
  app.post('/api/admin/automations', async c => {
    admin(c);
    const b = await c.req.json().catch(() => ({}));
    const a = clean(b, await ctx.catalog(c, true));
    const groups = await chosenGroups(b);
    const row = (await ctx.adminPool.query(`INSERT INTO tabella.automations (name, schema_name, table_name, trigger, condition, actions, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [a.name, a.schema_name, a.table_name, a.trigger, a.condition, JSON.stringify(a.actions), c.get('user').email])).rows[0];
    await ctx.automations.setRole(row.id, groups);
    await ctx.automations.syncSchedules();
    return c.json({ id: row.id }, 201);
  });
  // Change everything about an automation; its run history, role, webhook address and signing secrets stay.
  app.put('/api/admin/automations/:id', async c => {
    admin(c);
    const before = await one(c.req.param('id'));
    if (!before) throw new HttpError(404, 'No such automation.');
    const b = await c.req.json().catch(() => ({}));
    const a = clean(b, await ctx.catalog(c, true), before);
    const groups = await chosenGroups(b);
    await ctx.adminPool.query(`UPDATE tabella.automations SET name = $1, schema_name = $2, table_name = $3, trigger = $4, condition = $5, actions = $6, updated_at = now() WHERE id = $7`,
      [a.name, a.schema_name, a.table_name, a.trigger, a.condition, JSON.stringify(a.actions), before.id]);
    await ctx.automations.setRole(before.id, groups);
    await ctx.automations.syncSchedules();
    return c.json({ id: before.id });
  });
  app.patch('/api/admin/automations/:id', async c => {
    admin(c);
    const b = await c.req.json().catch(() => ({}));
    if (typeof b.enabled === 'boolean') await ctx.adminPool.query('UPDATE tabella.automations SET enabled = $1, updated_at = now() WHERE id = $2', [b.enabled, Number(c.req.param('id'))]);
    await ctx.automations.syncSchedules();
    return c.json({ ok: true });
  });
  app.delete('/api/admin/automations/:id', async c => {
    admin(c);
    const aid = Number(c.req.param('id'));
    await ctx.adminPool.query('DELETE FROM tabella.automations WHERE id = $1', [aid]);
    await ctx.automations.dropRole(aid);
    await ctx.automations.syncSchedules();
    return c.json({ ok: true });
  });
  app.post('/api/admin/automations/:id/run', async c => {
    admin(c);
    const a = await one(c.req.param('id'));
    if (!a) throw new HttpError(404, 'No such automation.');
    if (a.trigger.type !== 'schedule') throw new HttpError(422, 'Only scheduled automations can be run by hand; the others run when their table changes.');
    await ctx.automations.runNow(a.id);
    return c.json({ ok: true });
  });
  // Try it on a real record: what it would do, with nothing changed and nothing sent.
  app.post('/api/admin/automations/:id/test', async c => {
    admin(c);
    const b = await c.req.json().catch(() => ({}));
    return c.json(await ctx.automations.test(Number(c.req.param('id')), b.record === undefined || b.record === '' ? null : b.record, b.payload && typeof b.payload === 'object' ? b.payload : null));
  });

  // ---- the button on a record: for anyone who can open that record ----
  const buttonsFor = async t => !ctx.adminPool ? [] : (await ctx.adminPool.query(`SELECT id, name, trigger FROM tabella.automations WHERE enabled AND trigger->>'type' = 'button' AND schema_name = $1 AND table_name = $2 ORDER BY id`, [t.schema, t.name])).rows;
  app.get('/api/automations/buttons/:schema/:table', async c => {
    const t = (await ctx.catalog(c)).tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t) throw new HttpError(404, 'No such table, or your account cannot read it.');
    return c.json((await buttonsFor(t)).map(a => ({ id: a.id, label: a.trigger.label || a.name })));
  });
  app.post('/api/automations/:id/press', async c => {
    if (!ctx.adminPool || !ctx.automations) throw new HttpError(503, 'Automations need ADMIN_DATABASE_URL on the server.');
    const a = await one(c.req.param('id')), b = await c.req.json().catch(() => ({}));
    const cat = await ctx.catalog(c), t = a && cat.tables[`${a.schema_name}.${a.table_name}`];
    if (!a || !a.enabled || a.trigger.type !== 'button' || !t) throw new HttpError(404, 'That button isn’t there any more.');
    if (!(await getRow(c.get('db'), cat, t, b.record))) throw new HttpError(404, 'This record no longer exists, or you can’t see it.'); // as the person: row rules apply
    await ctx.automations.runOn(a.id, b.record, c.get('user').email);
    return c.json({ ok: true, label: a.trigger.label || a.name }, 202);
  });
}

// ---- incoming webhooks: POST /hooks/<token> starts the automation with that address. No account: the long random
// address is the key, as with any webhook. Registered before sign-in is required (server.mjs). ----
const recent = new Map();
export function registerHookRoutes(app, ctx) {
  app.post('/hooks/:token', async (c, next) => {
    const tok = c.req.param('token');
    if (tok === 'mail') return next(); // replies to emailed forms have their own door (server.mjs)
    if (!ctx.adminPool || !ctx.automations() || !/^[A-Za-z0-9_-]{20,}$/.test(tok)) return c.json({ error: 'No such webhook.' }, 404);
    const a = (await ctx.adminPool.query(`SELECT id, enabled FROM tabella.automations WHERE trigger->>'type' = 'webhook' AND trigger->>'token' = $1`, [tok])).rows[0];
    if (!a) return c.json({ error: 'No such webhook.' }, 404);
    if (!a.enabled) return c.json({ error: 'This automation is switched off.' }, 409);
    const now = Date.now(), calls = (recent.get(tok) || []).filter(t => now - t < 60000);
    if (calls.length >= 120) return c.json({ error: 'Too many calls. Try again in a minute.' }, 429);
    calls.push(now); recent.set(tok, calls);
    let payload = {};
    const type = c.req.header('content-type') || '';
    if (/json/i.test(type)) { try { payload = await c.req.json(); } catch { return c.json({ error: 'The body isn’t valid JSON.' }, 400); } }
    else if (/form/i.test(type)) payload = await c.req.parseBody().catch(() => ({}));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = { value: payload };
    await ctx.automations().runHook(a.id, payload);
    return c.json({ ok: true }, 202);
  });
}
