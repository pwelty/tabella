// SPDX-License-Identifier: AGPL-3.0-or-later
// Webhook subscriptions: "tell this address whenever a record in this table is created, updated or deleted".
// The plain way for a workflow tool (n8n, Zapier, a script) to follow a table without polling. A subscription belongs
// to the person who made it (in My account or through the API) and is theirs alone by row-level security.
// Each delivery reads the record AS ITS OWNER'S ROLE, so a webhook never carries a field or a record its owner
// couldn't open in the app. Deliveries are queued (pg-boss), retried with backoff, and signed with the
// subscription's secret: X-Tabella-Signature: sha256=<HMAC of the body>.
// Any member may make one, so a member's webhook may only reach the public internet (strict outbound checks, the
// connection itself checked): never this server, its private network or its tailnet. An administrator's may.
import crypto from 'node:crypto';
import { discover } from './catalog.mjs';
import { getRow, UserError } from './data.mjs';
import { checkUrl, safeFetch } from './outbound.mjs';
import { sign } from './automations.mjs';

export const WEBHOOK_QUEUE = 'tabella-webhook';
const EVENTS = { INSERT: 'created', UPDATE: 'updated', DELETE: 'deleted' };
const GIVE_UP = 20; // deliveries in a row that failed for good, after which a subscription is switched off

export const WEBHOOKS_SQL = `
CREATE TABLE IF NOT EXISTS tabella.webhooks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, role name NOT NULL DEFAULT current_user, owner text NOT NULL,
  schema_name text NOT NULL, table_name text NOT NULL, events text[] NOT NULL CHECK (events <@ ARRAY['created','updated','deleted'] AND cardinality(events) > 0),
  url text NOT NULL CHECK (length(url) <= 2000), secret text NOT NULL, enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz, last_status text, failures integer NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS webhooks_table ON tabella.webhooks (schema_name, table_name) WHERE enabled;
COMMENT ON TABLE tabella.webhooks IS 'Webhook subscriptions: an address told about record changes in one table. Row-level security: a role sees and changes only its own; deliveries read records as that role.';
ALTER TABLE tabella.webhooks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_webhooks ON tabella.webhooks;
CREATE POLICY own_webhooks ON tabella.webhooks USING (role = current_user) WITH CHECK (role = current_user AND tabella.can_read_table(schema_name, table_name));`;
export const WEBHOOK_GRANTS = group => `
  GRANT INSERT (owner, schema_name, table_name, events, url, secret), UPDATE (events, url, enabled), DELETE ON tabella.webhooks TO ${group};`;

const shape = w => ({ id: Number(w.id), table: `${w.schema_name}.${w.table_name}`, events: w.events, url: w.url, enabled: w.enabled, created_at: w.created_at,
  last_delivery: w.last_at ? { at: w.last_at, status: w.last_status } : null, failures: w.failures });
const cleanEvents = list => { const e = [...new Set([].concat(list ?? []))].filter(x => Object.values(EVENTS).includes(x)); if (!e.length) throw new UserError('Choose at least one of: created, updated, deleted.'); return e; };

// The same routes for the signed-in app (/api/webhooks) and for API keys (/api/v1/webhooks).
export function registerWebhookRoutes(app, { catalog, deliverNow }) {
  for (const base of ['/api/webhooks', '/api/v1/webhooks']) {
    const mine = async c => { const w = (await c.get('db').query('SELECT * FROM tabella.webhooks WHERE id = $1 AND role = current_user', [Number(c.req.param('id')) || 0])).rows[0]; if (!w) throw new UserError('No such webhook.', 404); return w; };
    app.get(base, async c => c.json({ webhooks: (await c.get('db').query('SELECT * FROM tabella.webhooks WHERE role = current_user ORDER BY id')).rows.map(shape) }));
    app.post(base, async c => {
      const b = await c.req.json().catch(() => ({}));
      const t = (await catalog(c)).tables[String(b.table || '')];
      if (!t || t.isJunction) throw new UserError('No such table, or your account cannot read it. Name it like "workspace.table".', 404);
      const events = cleanEvents(b.events ?? ['created', 'updated', 'deleted']);
      await checkUrl(String(b.url || ''), { strict: c.get('user').role !== 'admin' });
      if ((await c.get('db').query('SELECT count(*)::int AS n FROM tabella.webhooks WHERE role = current_user')).rows[0].n >= 50) throw new UserError('50 webhooks at most. Delete one you no longer use.');
      const secret = crypto.randomBytes(24).toString('base64url');
      const w = (await c.get('db').query(`INSERT INTO tabella.webhooks (owner, schema_name, table_name, events, url, secret) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [c.get('user').email, t.schema, t.name, events, String(b.url), secret])).rows[0];
      return c.json({ ...shape(w), secret }, 201); // the secret is shown this once
    });
    app.patch(`${base}/:id`, async c => {
      const w = await mine(c), b = await c.req.json().catch(() => ({}));
      const events = b.events !== undefined ? cleanEvents(b.events) : w.events, url = b.url !== undefined ? String(b.url) : w.url;
      if (b.url !== undefined) await checkUrl(url, { strict: c.get('user').role !== 'admin' });
      const enabled = typeof b.enabled === 'boolean' ? b.enabled : w.enabled;
      return c.json(shape((await c.get('db').query('UPDATE tabella.webhooks SET events = $2, url = $3, enabled = $4 WHERE id = $1 RETURNING *', [w.id, events, url, enabled])).rows[0]));
    });
    app.delete(`${base}/:id`, async c => { const w = await mine(c); await c.get('db').query('DELETE FROM tabella.webhooks WHERE id = $1', [w.id]); return c.json({ deleted: true }); });
    // Send a sample now, so the receiving end can be set up before anything real happens.
    app.post(`${base}/:id/test`, async c => {
      const w = await mine(c);
      const body = JSON.stringify({ webhook: { id: Number(w.id) }, event: { type: 'ping', table: `${w.schema_name}.${w.table_name}`, at: new Date().toISOString() }, record: null, previous: null });
      const r = await deliverNow(w, body, 'ping');
      return c.json({ ok: r.ok, status: r.ok ? 'delivered' : 'not delivered' }); // no more: an answer's details would map a network
    });
  }
}

export function makeWebhooks({ adminPool, db, schemas, queue, log = console }) {
  // Strict unless the subscription's owner is an administrator, checked at every delivery (people's roles change).
  const strictFor = async w => !(await adminPool.query(`SELECT 1 FROM tabella_auth."user" WHERE "pgRole" = $1 AND role = 'admin' AND coalesce(banned, false) = false`, [w.role]).catch(() => ({ rowCount: 0 }))).rowCount;
  const post = async (w, body, type) => {
    try {
      const res = await safeFetch(w.url, { method: 'POST', signal: AbortSignal.timeout(10000), body,
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Tabella-Webhooks', 'X-Tabella-Event': type, 'X-Tabella-Webhook': String(w.id), 'X-Tabella-Signature': sign(w.secret, body) } }, { strict: await strictFor(w) });
      return { ok: res.ok, status: `${res.status}` };
    } catch (e) { return { ok: false, status: String(e.message).slice(0, 200) }; }
  };
  return {
    deliverNow: (w, body, type) => post(w, body, type),
    // Called with each batch of new rows in tabella.changes (the automation engine's scan): queue a delivery for
    // every subscription that asked about that table and kind of change.
    async onChanges(changes) {
      if (!changes.length) return;
      const subs = (await adminPool.query('SELECT id, schema_name, table_name, events FROM tabella.webhooks WHERE enabled')).rows;
      for (const ch of changes) for (const w of subs)
        if (w.schema_name === ch.schema_name && w.table_name === ch.table_name && w.events.includes(EVENTS[ch.op]))
          await queue.send(WEBHOOK_QUEUE, { webhookId: Number(w.id), changeId: Number(ch.id) }, { singletonKey: `${w.id}:${ch.id}`, retryLimit: 5, retryDelay: 10, retryBackoff: true });
    },
    // One delivery. What is sent is read as the subscription's owner: their fields, their rows.
    async deliver(job) {
      const { webhookId, changeId } = job.data;
      const w = (await adminPool.query('SELECT * FROM tabella.webhooks WHERE id = $1', [webhookId])).rows[0];
      const ch = (await adminPool.query('SELECT * FROM tabella.changes WHERE id = $1', [changeId])).rows[0];
      if (!w || !w.enabled || !ch) return;
      let body = null;
      const client = await db.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query("SELECT set_config('role', $1, true)", [w.role]);
        const cat = await discover(client, { schemas }), t = cat.tables[`${w.schema_name}.${w.table_name}`];
        if (t?.idColumn) {
          const visible = new Set(t.columns.filter(c => !c.hidden).map(c => c.name));
          const only = o => o && Object.fromEntries(Object.entries(o).filter(([k]) => visible.has(k)));
          // A deleted record can't be checked against row rules any more: on a table with row rules, a deletion is told
          // by its id alone; elsewhere with the fields the owner can read.
          const rules = ch.op === 'DELETE' && (await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)`, [`"${t.schema.replace(/"/g, '""')}"."${t.name.replace(/"/g, '""')}"`])).rows[0]?.relrowsecurity;
          const record = ch.op === 'DELETE' ? (rules ? { [t.idColumn]: ch.old?.[t.idColumn] ?? ch.row_id } : only(ch.old)) : await getRow(client, cat, t, ch.row_id);
          // A record its owner can't see (a row rule, or already gone) is not sent; a deletion is told with what they could read.
          if (record) {
            const changed = (ch.changed || []).filter(k => visible.has(k));
            if (ch.op !== 'UPDATE' || changed.length) body = JSON.stringify({ webhook: { id: Number(w.id) },
              event: { type: EVENTS[ch.op], table: t.key, id: ch.row_id, changed, at: ch.at, by: ch.actor || null, source: ch.source },
              record: only(record), previous: ch.op === 'UPDATE' ? Object.fromEntries(changed.map(k => [k, ch.old?.[k] ?? null])) : null });
          }
        }
      } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
      if (!body) return;
      const r = await post(w, body, EVENTS[ch.op]);
      if (r.ok) { await adminPool.query(`UPDATE tabella.webhooks SET last_at = now(), last_status = $2, failures = 0 WHERE id = $1`, [w.id, r.status]); return; }
      const last = (job.retryCount ?? 0) >= (job.retryLimit ?? 0);
      // After the last try: count it, and stop a subscription whose address has been failing for a long time.
      await adminPool.query(`UPDATE tabella.webhooks SET last_at = now(), last_status = $2, failures = failures + $3::int, enabled = enabled AND failures + $3::int < $4 WHERE id = $1`, [w.id, r.status, last ? 1 : 0, GIVE_UP]);
      if (!last) throw new Error(`webhook ${w.id}: ${r.status}`); // pg-boss tries again later
      log.error(`webhook ${w.id} gave up on change ${changeId}: ${r.status}`);
    },
  };
}
