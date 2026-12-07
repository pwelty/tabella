// SPDX-License-Identifier: AGPL-3.0-or-later
// Admin → Workspaces: every workspace in the database, whether or not the administrator is a member of it. Shows its
// tables and members, and lets an administrator rename it, change who its members are, and delete it (only those
// made in Tabella). Membership is the workspace's members group, an ordinary PostgreSQL role.
import { workspacesPage } from '../views-account.mjs';
import { addToGroup, removeFromGroup, builderRole, buildersOf } from './access.mjs';
import { renameLabel } from './build.mjs';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

export async function listWorkspaces(adminPool, prefix) {
  const rows = (await adminPool.query(`
    SELECT n.nspname AS schema, coalesce(w.label, initcap(replace(n.nspname, '_', ' '))) AS label, coalesce(w.made, false) AS made, w.members_group, w.created_at,
      (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p') AND NOT EXISTS (
         SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p' AND cardinality(k.conkey) = 2)) AS tables,
      (SELECT coalesce(sum(s.n_live_tup), 0)::bigint FROM pg_stat_user_tables s WHERE s.schemaname = n.nspname) AS records
    FROM pg_namespace n LEFT JOIN tabella.workspace_meta w ON w.schema_name = n.nspname
    WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'tabella%'
      AND (w.schema_name IS NOT NULL OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m')))
    ORDER BY coalesce(w.position, 9999), 2`)).rows;
  for (const w of rows) {
    w.members = w.members_group ? (await adminPool.query(`SELECT u.id, u.name, u.email FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
      JOIN tabella_auth."user" u ON u."pgRole" = r.rolname WHERE g.rolname = $1 ORDER BY lower(u.name)`, [w.members_group])).rows : null;
    w.builders = await buildersOf(adminPool, { prefix, schema: w.schema });
  }
  return rows;
}

export function registerWorkspaceAdmin(app, ctx) {
  const admin = c => { if (c.get('user').role !== 'admin' || !ctx.adminPool) throw new HttpError(403, 'Only administrators can do that.'); };
  const find = async c => { const w = (await listWorkspaces(ctx.adminPool, ctx.prefix)).find(x => x.schema === c.req.param('schema')); if (!w) throw new HttpError(404, 'No such workspace.'); return w; };

  app.get('/admin/workspaces', async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    if (!ctx.adminPool) return c.text('This screen needs ADMIN_DATABASE_URL.', 503);
    return c.html(workspacesPage(c.get('user'), { workspaces: await listWorkspaces(ctx.adminPool, ctx.prefix), people: (await ctx.accounts.list()).filter(u => u.pgRole) }));
  });
  app.patch('/api/admin/workspaces/:schema', async c => {
    admin(c);
    const w = await find(c), b = await c.req.json().catch(() => ({}));
    try { await renameLabel(ctx.adminPool, { schema: w.schema, label: b.label }); } catch (e) { throw new HttpError(e.status || 422, e.message); }
    ctx.invalidate();
    return c.json({ ok: true });
  });
  // Who is a member: the list replaces the members group's membership.
  app.put('/api/admin/workspaces/:schema/members', async c => {
    admin(c);
    const w = await find(c), b = await c.req.json().catch(() => ({}));
    if (!w.members_group) throw new HttpError(422, 'This workspace was not made in Tabella, so it has no members group. Give groups access to its tables in Groups & access.');
    const people = (await ctx.accounts.list()).filter(u => u.pgRole), want = new Set((Array.isArray(b.users) ? b.users : []).map(String));
    if ([...want].some(x => !people.some(u => u.id === x))) throw new HttpError(422, 'Unknown person.');
    const have = new Set(w.members.map(m => m.id));
    const client = await ctx.adminPool.connect();
    try {
      await client.query('BEGIN');
      for (const u of people) {
        if (want.has(u.id) && !have.has(u.id)) await addToGroup(client, { role: u.pgRole, group: w.members_group });
        if (!want.has(u.id) && have.has(u.id)) await removeFromGroup(client, { role: u.pgRole, group: w.members_group });
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    ctx.invalidate();
    return c.json({ members: [...want].length });
  });
  // Who may build: the list replaces the membership of the workspace's builders role.
  app.put('/api/admin/workspaces/:schema/builders', async c => {
    admin(c);
    const w = await find(c), b = await c.req.json().catch(() => ({}));
    const people = (await ctx.accounts.list()).filter(u => u.pgRole), want = new Set((Array.isArray(b.users) ? b.users : []).map(String));
    if ([...want].some(x => !people.some(u => u.id === x))) throw new HttpError(422, 'Unknown person.');
    const have = new Set(w.builders.map(m => m.id)), group = builderRole(ctx.prefix, w.schema);
    const client = await ctx.adminPool.connect();
    try {
      await client.query('BEGIN');
      for (const u of people) {
        if (want.has(u.id) && !have.has(u.id)) await addToGroup(client, { role: u.pgRole, group });
        if (!want.has(u.id) && have.has(u.id)) await removeFromGroup(client, { role: u.pgRole, group });
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    ctx.invalidate();
    return c.json({ builders: want.size });
  });
}
