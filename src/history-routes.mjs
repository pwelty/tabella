// SPDX-License-Identifier: AGPL-3.0-or-later
// History and audit: the admin History screen (record changes and admin actions), per-workspace tracking switches,
// and a middleware that writes successful admin and structure actions to tabella.admin_log.
import { historyPage } from '../views-account.mjs';
import { setSchemaTracking, schemaTables, audit } from './history.mjs';
import { listWorkspaces } from './workspace-admin.mjs';

const ACTIONS = [
  [/^POST \/api\/admin\/users$/, 'Invited a person'], [/^POST \/api\/admin\/users\/[^/]+\/link$/, 'Made a sign-in link'],
  [/^PUT \/api\/admin\/users\/[^/]+\/role$/, 'Changed a role'], [/^POST \/api\/admin\/users\/[^/]+\/two-factor\/reset$/, 'Turned off two-step sign-in for someone'], [/^POST \/api\/admin\/users\/[^/]+\/disable$/, 'Disabled an account'],
  [/^POST \/api\/admin\/users\/[^/]+\/enable$/, 'Enabled an account'], [/^PUT \/api\/admin\/users\/[^/]+\/groups$/, 'Changed groups'],
  [/^DELETE \/api\/admin\/users\/[^/]+$/, 'Deleted an account'], [/^POST \/api\/admin\/groups$/, 'Created a group'],
  [/^DELETE \/api\/admin\/groups\/[^/]+$/, 'Deleted a group'], [/^PUT \/api\/admin\/groups\/[^/]+\/access$/, 'Changed table access'],
  [/^PUT \/api\/admin\/settings$/, 'Changed settings'], [/^PUT \/api\/forms\/\d+$/, 'Shared a form publicly'], [/^DELETE \/api\/forms\/\d+$/, 'Stopped sharing a form'], [/^PUT \/api\/admin\/history$/, 'Changed history tracking'],
  [/^POST \/api\/workspaces$/, 'Created a workspace'], [/^PATCH \/api\/admin\/workspaces\/[^/]+$/, 'Renamed a workspace'], [/^PUT \/api\/admin\/workspaces\/[^/]+\/members$/, 'Changed a workspace’s members'], [/^PUT \/api\/admin\/workspaces\/[^/]+\/builders$/, 'Changed a workspace’s builders'], [/^POST \/api\/history\/\d+\/restore$/, 'Restored a deleted record'], [/^PATCH \/api\/workspaces\/[^/]+$/, 'Renamed a workspace'],
  [/^DELETE \/api\/workspaces\/[^/]+$/, 'Deleted a workspace'], [/^POST \/api\/workspaces\/[^/]+\/tables$/, 'Created a table'],
  [/^PATCH \/api\/tables\/[^/]+\/[^/]+$/, 'Renamed a table'], [/^DELETE \/api\/tables\/[^/]+\/[^/]+$/, 'Deleted a table'],
  [/^POST \/api\/tables\/[^/]+\/[^/]+\/fields$/, 'Added a field'], [/^PATCH \/api\/tables\/[^/]+\/[^/]+\/fields\/[^/]+$/, 'Changed a field'],
  [/^DELETE \/api\/tables\/[^/]+\/[^/]+\/fields\/[^/]+$/, 'Deleted a field'],
  [/^POST \/api\/import\/csv\/[^/]+$/, 'Imported a CSV'], [/^POST \/api\/import\/source$/, 'Started an import from another app'], [/^POST \/api\/demo$/, 'Added the demo workspace'], [/^POST \/api\/import\/connections$/, 'Saved an import connection'], [/^PATCH \/api\/import\/connections\/\d+$/, 'Changed an import connection'], [/^DELETE \/api\/import\/connections\/\d+$/, 'Deleted an import connection'],
  [/^POST \/api\/admin\/automations$/, 'Created an automation'], [/^DELETE \/api\/admin\/automations\/[^/]+$/, 'Deleted an automation'], [/^PATCH \/api\/admin\/automations\/[^/]+$/, 'Switched an automation'],
];

export function registerAuditMiddleware(app, ctx) {
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.req.method === 'GET' || c.res.status >= 400 || !c.get('user')) return;
    const key = `${c.req.method} ${c.req.path.replace(/^\/api\/v1\/(workspaces|tables)\//, '/api/$1/')}`; // the REST API's structure changes are logged the same
    const hit = ACTIONS.find(([re]) => re.test(key));
    if (!hit) return;
    let body = {};
    try { body = await c.req.json(); } catch {}
    for (const k of Object.keys(body)) if (/password|token|secret/i.test(k)) delete body[k];
    await audit(ctx.adminPool, { actor: c.get('user').email, action: hit[1], target: decodeURIComponent(c.req.path.replace(/^\/api\//, '')), detail: body });
  });
}

export function registerHistoryRoutes(app, ctx) {
  app.get('/admin/history', async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    if (!ctx.adminPool) return c.text('History needs ADMIN_DATABASE_URL.', 503);
    const tab = c.req.query('tab') === 'admin' ? 'admin' : 'changes';
    const f = { schema: c.req.query('schema') || '', table: c.req.query('table') || '', who: c.req.query('who') || '', op: c.req.query('op') || '', before: Number(c.req.query('before')) || null };
    const names = Object.fromEntries((await ctx.adminPool.query(`SELECT "pgRole", name, email FROM tabella_auth."user"`)).rows.map(r => [r.pgRole, r]));
    let rows;
    if (tab === 'admin') {
      rows = (await ctx.adminPool.query(`SELECT * FROM tabella.admin_log WHERE ($1::bigint IS NULL OR id < $1) AND ($2 = '' OR actor ILIKE '%' || $2 || '%') ORDER BY id DESC LIMIT 100`, [f.before, f.who])).rows;
    } else {
      rows = (await ctx.adminPool.query(`SELECT id, at, schema_name, table_name, op, row_id, actor, db_role, source, changed, old, new FROM tabella.changes
        WHERE ($1::bigint IS NULL OR id < $1) AND ($2 = '' OR schema_name = $2) AND ($3 = '' OR table_name = $3)
          AND ($4 = '' OR coalesce(actor, '') ILIKE '%' || $4 || '%' OR db_role ILIKE '%' || $4 || '%') AND ($5 = '' OR op = $5)
        ORDER BY id DESC LIMIT 100`, [f.before, f.schema, f.table, f.who, f.op])).rows;
    }
    const schemas = (await ctx.adminPool.query(`SELECT DISTINCT schema_name FROM tabella.changes ORDER BY 1`)).rows.map(r => r.schema_name);
    return c.html(historyPage(c.get('user'), { tab, rows, filters: f, names, schemas }));
  });

  // Turn history on or off for a whole workspace (adds or removes the trigger on its tables).
  app.put('/api/admin/history', async c => {
    if (c.get('user').role !== 'admin' || !ctx.adminPool) return c.json({ error: 'Only administrators can do that.' }, 403);
    const { schema, on } = await c.req.json().catch(() => ({}));
    if (!(await listWorkspaces(ctx.adminPool)).some(w => w.schema === schema)) return c.json({ error: 'No such workspace.' }, 404);
    const client = await ctx.adminPool.connect();
    try { await client.query('BEGIN'); await client.query(`SET LOCAL lock_timeout = '5s'`); await setSchemaTracking(client, schema, !!on); await client.query('COMMIT'); }
    catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
    return c.json({ ok: true, tables: await schemaTables(ctx.adminPool, schema) });
  });
}

// Recent changes to one record. The caller has already read the record as the person (getRow), so they may see it;
// the history is read on the administrator connection, and shows only the fields this person may read.
export async function recordHistory(adminPool, t, id) {
  if (!adminPool) return [];
  const r = (await adminPool.query(`SELECT c.id, c.at, c.op, c.actor, c.db_role, c.source, c.changed, c.old, c.new FROM tabella.changes c
    WHERE c.schema_name = $1 AND c.table_name = $2 AND c.row_id = $3 ORDER BY c.id DESC LIMIT 15`, [t.schema, t.name, String(id)])).rows;
  const readable = new Set(t.columns.map(c => c.name));
  const keep = o => o && Object.fromEntries(Object.entries(o).filter(([k]) => readable.has(k)));
  return r.map(x => ({ ...x, old: keep(x.old), new: keep(x.new), changed: (x.changed || []).filter(k => readable.has(k)) }))
    .filter(x => x.op !== 'UPDATE' || x.changed.length);
}
