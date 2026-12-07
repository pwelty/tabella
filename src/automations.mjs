// SPDX-License-Identifier: AGPL-3.0-or-later
// Automations driven by PostgreSQL's own change log. A row change from anywhere (Tabella, an agent, a script, plain
// SQL) lands in tabella.changes; this engine reads new changes (woken by NOTIFY, and on a timer as a backstop, from a
// stored cursor so nothing is missed across restarts), finds matching automations, and queues a job in pg-boss
// (maintained Postgres-backed queue: retries with backoff, cron schedules). A job runs the actions in one transaction
// as the automation's own NOLOGIN role, with source 'automation' so its own changes don't trigger automations again.
import pg from 'pg';
import crypto from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { discover } from './catalog.mjs';
import { safeFetch } from './outbound.mjs';
import { m as metrics } from './metrics.mjs';
import { getRow, insertRow, updateRow, pgMessage } from './data.mjs';
import { ensureRole, addToGroup, removeFromGroup, groupsOf } from './access.mjs';

const QUEUE = 'tabella-automation';
const id = pg.escapeIdentifier;

export const automationRole = (prefix, autoId) => `${prefix}auto_${autoId}`;

// Fill {Field} placeholders from a record, by field label or name.
// Fill {Field} placeholders from a record, by field label or name. {Field (before)} gives the value the field had
// before the change that started the automation; {payload.name} a value from an incoming webhook's JSON.
export function fillTemplate(value, t, record, before = null, payload = null) {
  if (typeof value !== 'string') return value;
  const show = v => v == null ? '' : Array.isArray(v) ? v.map(x => x?.label ?? x).join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return value.replace(/\{([^}]+)\}/g, (m, raw) => {
    let name = raw.trim(), from = record;
    if (/^payload(\.|$)/i.test(name)) return show(name.split('.').slice(1).reduce((o, k) => (o == null ? o : o[k]), payload));
    const was = /^(.*)\s+\(before\)$/i.exec(name);
    if (was) { name = was[1].trim(); from = before; }
    if (!from) return '';
    const col = t?.columns.find(c => c.label.toLowerCase() === name.toLowerCase() || c.name === name);
    return show(col ? from[col.name] : from[name]);
  });
}
// Conditions: { match: 'and' | 'or', rules: [{ field, op, value }] }, or one bare rule (how they were first stored).
const OPS = {
  is: (s, v) => s === v, is_not: (s, v) => s !== v,
  contains: (s, v) => s.toLowerCase().includes(v.toLowerCase()), not_contains: (s, v) => !s.toLowerCase().includes(v.toLowerCase()),
  empty: s => s === '', not_empty: s => s !== '',
  gt: (s, v) => s !== '' && (isFinite(s) && isFinite(v) && v !== '' ? Number(s) > Number(v) : s > v),
  lt: (s, v) => s !== '' && (isFinite(s) && isFinite(v) && v !== '' ? Number(s) < Number(v) : s < v),
};
export const CONDITION_OPS = Object.keys(OPS);
export function holds(cond, record) {
  const rules = (cond?.rules || (cond?.field ? [cond] : [])).filter(r => r?.field);
  if (!rules.length) return true;
  const one = r => { const v = record?.[r.field]; const s = v == null ? '' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? String(v) : String(v); return (OPS[r.op] || OPS.is)(s, String(r.value ?? '')); };
  return cond.match === 'or' ? rules.some(one) : rules.every(one);
}
function triggerMatches(a, ch) {
  if (a.schema_name !== ch.schema_name || a.table_name !== ch.table_name) return false;
  const tr = a.trigger || {};
  if (tr.type === 'created') return ch.op === 'INSERT';
  if (tr.type === 'deleted') return ch.op === 'DELETE';
  if (tr.type === 'updated') return ch.op === 'UPDATE';
  if (tr.type === 'field_changed') return ch.op === 'UPDATE' && (tr.fields || [tr.field]).some(f => (ch.changed || []).includes(f));
  if (tr.type === 'matches') return ch.op === 'INSERT' || ch.op === 'UPDATE'; // whether it *started* matching is decided when it runs
  return false;
}
// What a webhook receives is signed with the action's secret, so the receiver can tell it came from this Tabella.
export const sign = (secret, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
export function makeAutomations({ adminUrl, adminPool, db, prefix, authenticator, mailer, schemas, onChanges, onFailure, log = console }) {
  let boss = null, listener = null, timer = null, scanning = false, again = false, stopped = false;
  const extra = new Map(); // other queues that share this pg-boss (webhook deliveries)

  async function cursor() {
    const r = (await adminPool.query(`SELECT value FROM tabella.settings WHERE key = 'automation_cursor'`)).rows[0];
    if (r) return Number(r.value);
    // First start: begin from now, not from the whole history.
    const max = Number((await adminPool.query('SELECT coalesce(max(id), 0) AS m FROM tabella.changes')).rows[0].m);
    await adminPool.query(`INSERT INTO tabella.settings (key, value) VALUES ('automation_cursor', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(max)]);
    return max;
  }
  async function scan() {
    if (scanning) { again = true; return; }
    scanning = true;
    try {
      do {
        again = false;
        const from = await cursor();
        const changes = (await adminPool.query(`SELECT id, schema_name, table_name, op, row_id, source, changed FROM tabella.changes WHERE id > $1 ORDER BY id LIMIT 500`, [from])).rows;
        if (!changes.length) break;
        if (onChanges) await onChanges(changes).catch(e => log.error('after changes', e.message)); // assignment notices
        const autos = (await adminPool.query(`SELECT * FROM tabella.automations WHERE enabled AND trigger->>'type' <> 'schedule'`)).rows;
        for (const ch of changes) {
          if (ch.source === 'automation') continue; // no loops: automations don't trigger automations
          for (const a of autos.filter(a => triggerMatches(a, ch))) await boss.send(QUEUE, { automationId: a.id, changeId: Number(ch.id) }, { singletonKey: `${a.id}:${ch.id}`, retryLimit: 3, retryDelay: 5, retryBackoff: true });
        }
        await adminPool.query(`UPDATE tabella.settings SET value = $1, updated_at = now() WHERE key = 'automation_cursor'`, [JSON.stringify(Number(changes.at(-1).id))]);
        if (changes.length === 500) again = true;
      } while (again);
      metrics.scanSuccess.setToCurrentTime(); // a whole scan finished, even if it found nothing to do
    } catch (e) { metrics.scanErrors.inc(); log.error('automations scan', e.message); }
    finally { scanning = false; }
  }

  // The record an automation works on when no change started it (a test, or the button on a record): read whole.
  async function recordFor(a, recordId) {
    const tbl = `${id(a.schema_name)}.${id(a.table_name)}`;
    const pk = (await adminPool.query(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = $1::regclass AND i.indisprimary`, [tbl])).rows[0]?.attname;
    if (!pk) return null;
    const r = recordId != null
      ? await adminPool.query(`SELECT to_jsonb(r) AS j, r.${id(pk)}::text AS k FROM ${tbl} r WHERE r.${id(pk)}::text = $1`, [String(recordId)])
      : await adminPool.query(`SELECT to_jsonb(r) AS j, r.${id(pk)}::text AS k FROM ${tbl} r ORDER BY r.${id(pk)} DESC LIMIT 1`);
    return r.rows[0] ? { op: 'UPDATE', schema_name: a.schema_name, table_name: a.table_name, row_id: r.rows[0].k, new: r.rows[0].j, old: r.rows[0].j, changed: [], at: new Date() } : null;
  }

  // Does what one automation does for one change, schedule tick, button press or incoming webhook, in one
  // transaction as the automation's own role. dry: everything is worked out and then rolled back, and nothing leaves
  // the building (webhooks and emails are described, not sent). event: 'test', 'button' or 'webhook' when no change
  // in a table started it. Returns { skipped: why | null, actions: [...] }.
  async function execute(a, ch, { dry = false, event = null, by = null, payload = null } = {}) {
    const done = [];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('role', $1, true)", [a.run_role]);
      await client.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', 'automation', true)", [`automation: ${a.name}`]);
      const cat = await discover(client, { schemas });
      const t = a.schema_name ? cat.tables[`${a.schema_name}.${a.table_name}`] : null;
      const record = ch?.new || ch?.old || null, tr = a.trigger || {};
      const fill = v => fillTemplate(v, t, record, ch?.old || null, payload);
      let skipped = null;
      if (ch && tr.type === 'matches' && !event) { if (!holds(a.condition, ch.new) || (ch.op === 'UPDATE' && holds(a.condition, ch.old))) skipped = 'The record didn’t start matching the conditions with this change.'; }
      else if (ch && !holds(a.condition, record)) skipped = 'The conditions don’t hold for this record.';
      if (skipped) { await client.query('ROLLBACK'); return { skipped, actions: [] }; }
      for (const act of a.actions || []) {
        if (act.type === 'update_record') {
          if (!t || !ch?.row_id || ch.op === 'DELETE') throw new Error('Nothing to update: this automation needs a record that still exists.');
          const values = Object.fromEntries(Object.entries(act.values || {}).map(([k, v]) => [k, fill(v)]));
          await updateRow(client, cat, t, ch.row_id, values, {});
          done.push({ type: 'update_record', id: ch.row_id, values });
        } else if (act.type === 'create_record') {
          const target = cat.tables[act.table];
          if (!target) throw new Error(`This automation’s access doesn’t include the table ${act.table}.`);
          const values = Object.fromEntries(Object.entries(act.values || {}).map(([k, v]) => [k, fill(v)]));
          const row = await insertRow(client, cat, target, values);
          done.push({ type: 'create_record', table: act.table, id: row[target.idColumn], values });
        } else if (act.type === 'webhook') {
          if (!/^https?:\/\//i.test(act.url || '')) throw new Error('The webhook address must start with http:// or https://.');
          const current = t && ch?.row_id != null && ch.op !== 'DELETE' ? await getRow(client, cat, t, ch.row_id).catch(() => null) : null;
          const previous = ch?.op === 'UPDATE' && !event ? Object.fromEntries((ch.changed || []).map(k => [k, ch.old?.[k] ?? null])) : null;
          const body = JSON.stringify({ automation: { id: a.id, name: a.name },
            event: ch ? { type: event || tr.type, op: event ? event.toUpperCase() : ch.op, table: `${ch.schema_name}.${ch.table_name}`, id: ch.row_id, changed: ch.changed || [], at: ch.at, ...(by ? { by } : {}) } : { type: event || 'schedule', op: (event || 'schedule').toUpperCase() },
            record: current || record, previous, ...(payload ? { payload } : {}) });
          const headers = { 'Content-Type': 'application/json', 'User-Agent': 'Tabella-Automations', 'X-Tabella-Event': event || tr.type, ...(act.secret ? { 'X-Tabella-Signature': sign(act.secret, body) } : {}), ...(act.headers || {}) };
          if (dry) { done.push({ type: 'webhook', url: act.url, would_send: JSON.parse(body) }); continue; }
          const res = await safeFetch(act.url, { method: 'POST', headers, signal: AbortSignal.timeout(10000), body });
          if (!res.ok) throw new Error(`The webhook answered ${res.status}.`);
          done.push({ type: 'webhook', status: res.status });
        } else if (act.type === 'email') {
          const mail = { to: fill(act.to), subject: fill(act.subject || a.name), text: fill(act.body || '') };
          if (dry) { done.push({ type: 'email', would_send: mail }); continue; }
          if (!mailer) throw new Error('Email isn’t set up on this Tabella (SMTP_URL).');
          await mailer.sendMail({ from: process.env.MAIL_FROM || 'Tabella <no-reply@localhost>', ...mail });
          done.push({ type: 'email', to: mail.to });
        }
      }
      await client.query(dry ? 'ROLLBACK' : 'COMMIT');
      return { skipped: null, actions: done };
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  }

  // Runs one queued job and writes it into the run history. A failure is retried by pg-boss with backoff; when the
  // last try has failed, whoever made the automation is told.
  async function run(job) {
    const { automationId, changeId, recordId, by, payload } = job.data;
    const a = (await adminPool.query('SELECT * FROM tabella.automations WHERE id = $1', [automationId])).rows[0];
    if (!a || !a.enabled) { metrics.attempts.inc({ outcome: 'skipped' }); return; }
    const began = process.hrtime.bigint(), took = () => Number(process.hrtime.bigint() - began) / 1e9;
    const attempt = (job.retryCount ?? 0) + 1;
    const note = (status, detail) => adminPool.query(`INSERT INTO tabella.automation_runs (automation_id, change_id, status, attempt, detail) VALUES ($1, $2, $3, $4, $5)`, [a.id, changeId || null, status, attempt, JSON.stringify(detail)]);
    try {
      const ch = changeId ? (await adminPool.query('SELECT * FROM tabella.changes WHERE id = $1', [changeId])).rows[0] : recordId != null ? await recordFor(a, recordId) : null;
      if (recordId != null && !ch) throw Object.assign(new Error('That record no longer exists.'), { final: true });
      const r = await execute(a, ch, { event: recordId != null ? 'button' : payload ? 'webhook' : null, by, payload });
      if (r.skipped) { metrics.attempts.inc({ outcome: 'skipped' }); return; }
      metrics.attempts.inc({ outcome: 'success' }); metrics.attemptDuration.observe(took());
      await note('ok', { actions: r.actions, ...(by ? { by } : {}) });
    } catch (e) {
      metrics.attempts.inc({ outcome: 'failure' }); metrics.attemptDuration.observe(took());
      const error = pgMessage(e) || e.message;
      await note('failed', { error, ...(by ? { by } : {}) });
      if (onFailure && (e.final || (job.retryCount ?? 0) >= (job.retryLimit ?? 0))) await onFailure(a, error, attempt).catch(x => log.error('automation failure notice', x.message));
      if (e.final) return; // retrying can't help
      throw e; // pg-boss retries with backoff
    }
  }

  const engine = {
    async start() {
      boss = new PgBoss({ connectionString: adminUrl, schema: 'tabella_jobs', max: 2 }); // keep the connection budget small
      boss.on('error', e => log.error('pg-boss', e.message));
      await boss.start();
      await boss.createQueue(QUEUE).catch(() => {});
      await boss.work(QUEUE, { batchSize: 1, pollingIntervalSeconds: 0.5, includeMetadata: true }, async jobs => { for (const j of jobs) await run(j); });
      for (const [name, handler] of extra) { await boss.createQueue(name).catch(() => {}); await boss.work(name, { batchSize: 1, pollingIntervalSeconds: 0.5, includeMetadata: true }, async jobs => { for (const j of jobs) await handler(j); }); }
      listener = new pg.Client({ connectionString: adminUrl });
      listener.on('error', e => log.error('automations listener', e.message));
      listener.on('notification', () => scan());
      await listener.connect(); await listener.query('LISTEN tabella_changes');
      timer = setInterval(scan, 15000);
      await engine.syncSchedules();
      await scan();
      metrics.autoStarted.set(1); // only once everything above worked
    },
    queueStats: () => boss.getQueueStats(QUEUE),
    addQueue(name, handler) { extra.set(name, handler); }, // before start()
    send: (name, data, options) => boss.send(name, data, options),
    async stop() { stopped = true; metrics.autoStarted.set(0); clearInterval(timer); await listener?.end().catch(() => {}); await boss?.stop({ graceful: false }).catch(() => {}); },
    scan,
    async syncSchedules() {
      for (const s of await boss.getSchedules(QUEUE).catch(() => [])) await boss.unschedule(QUEUE, s.key);
      for (const a of (await adminPool.query(`SELECT * FROM tabella.automations WHERE enabled AND trigger->>'type' = 'schedule'`)).rows)
        await boss.schedule(QUEUE, a.trigger.cron, { automationId: a.id }, { key: String(a.id), tz: a.trigger.tz || 'UTC' }).catch(e => log.error('schedule', a.id, e.message));
    },
    async runNow(automationId) { return boss.send(QUEUE, { automationId }, { retryLimit: 0 }); },
    // The button on a record, and an incoming webhook: queued like any other run, so they appear in the run history.
    async runOn(automationId, recordId, by) { return boss.send(QUEUE, { automationId, recordId: String(recordId), by }, { retryLimit: 0 }); },
    async runHook(automationId, payload) { return boss.send(QUEUE, { automationId, payload }, { retryLimit: 3, retryDelay: 5, retryBackoff: true }); },
    // Try an automation on a real record (the newest one unless told which) without changing or sending anything.
    async test(automationId, recordId, payload) {
      const a = (await adminPool.query('SELECT * FROM tabella.automations WHERE id = $1', [automationId])).rows[0];
      if (!a) throw Object.assign(new Error('No such automation.'), { status: 404 });
      const ch = a.schema_name ? await recordFor(a, recordId || null) : null;
      if (a.schema_name && !ch) throw Object.assign(new Error(recordId ? 'There is no record with that id in the table.' : 'The table has no records yet to test with.'), { status: 422 });
      try { return { record: ch ? { id: ch.row_id } : null, ...(await execute(a, ch, { dry: true, event: 'test', payload: payload || (a.trigger?.type === 'webhook' ? {} : null) })) }; }
      catch (e) { return { record: ch ? { id: ch.row_id } : null, skipped: null, actions: [], error: pgMessage(e) || e.message }; }
    },
    // The automation's own role: member of the chosen groups (inherit, no switching), switchable by the server.
    async setRole(autoId, groups) {
      const role = automationRole(prefix, autoId);
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await ensureRole(c, role);
        await c.query(`GRANT ${id(prefix + 'user')} TO ${id(role)} WITH INHERIT TRUE, SET FALSE`).catch(() => {});
        const current = await groupsOf(c, { role, prefix });
        for (const g of current.filter(g => !groups.includes(g))) await removeFromGroup(c, { role, group: g });
        for (const g of groups.filter(g => !current.includes(g))) await addToGroup(c, { role, group: g });
        await c.query(`GRANT ${id(role)} TO ${id(authenticator)} WITH INHERIT FALSE, SET TRUE`);
        await c.query('UPDATE tabella.automations SET run_role = $1 WHERE id = $2', [role, autoId]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
      return role;
    },
    async dropRole(autoId) {
      const role = automationRole(prefix, autoId);
      await adminPool.query(`DROP ROLE IF EXISTS ${id(role)}`).catch(e => log.error('drop automation role', e.message));
    },
  };
  return engine;
}
