// SPDX-License-Identifier: AGPL-3.0-or-later
// Routes for building structure: workspaces, tables, fields. Administrators build anywhere and are the only ones who
// make, rename or delete a workspace; a workspace's builders (src/access.mjs) shape the tables and fields inside it.
// The work itself runs on the administrator connection (see src/build.mjs) and the catalog is refreshed afterwards.
import pg from 'pg';
import { buildsIn, dropBuilders } from './access.mjs';
import { createWorkspace, createTable, addField, FIELD_TYPES, renameLabel, setOptions, changeType, deleteField, deleteTable, deleteWorkspace, refreshLookupView, setButton, setPrompt, describeField, syncTable, syncableFields, syncedCopies, deleteSyncedTable } from './build.mjs';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const body = async c => { try { return await c.req.json(); } catch { throw new HttpError(400, 'Invalid request body.'); } };

export function registerBuildRoutes(app, ctx) {
  const builder = c => {
    if (!ctx.adminPool) throw new HttpError(503, 'Building needs ADMIN_DATABASE_URL on the server.');
    if (c.get('user').role !== 'admin') throw new HttpError(403, 'Only administrators can make, rename or delete a workspace.');
  };
  // Tables and fields: administrators, and the builders of that workspace (who must also be able to open it).
  const builderOf = async (c, ...schemas) => {
    if (!ctx.adminPool) throw new HttpError(503, 'Building needs ADMIN_DATABASE_URL on the server.');
    const user = c.get('user');
    if (user.role === 'admin') return;
    const wanted = [...new Set(schemas)], visible = (await ctx.catalog(c)).workspaces.map(w => w.name);
    const ok = await buildsIn(ctx.adminPool, { prefix: ctx.prefix, role: user.pgRole, schemas: wanted.filter(s => visible.includes(s)) });
    if (ok.length !== wanted.length) throw new HttpError(403, 'You can’t change the structure of this workspace. An administrator can make you one of its builders.');
  };
  const wrap = fn => async c => {
    try { return await fn(c); }
    catch (e) { if (e.code === '55P03') throw new HttpError(409, 'Someone is using that table right now; nothing was changed. Try again in a moment.');
      if ((e.code === '2BP01' || e.code === '0A000') && c.req.param('table') && (await syncedCopies(ctx.adminPool, `${c.req.param('schema')}.${c.req.param('table')}`).catch(() => [])).length) throw new HttpError(409, 'A synced copy of this table in another workspace shows that field, so it can’t be changed or deleted here. Delete the copy first, then sync it again.');
      throw e; }
  };

  app.get('/api/field-types', c => c.json(Object.entries(FIELD_TYPES).map(([type, t]) => ({ type, label: t.label }))));

  app.post('/api/workspaces', wrap(async c => {
    builder(c);
    const { label } = await body(c);
    const user = c.get('user');
    const r = await createWorkspace(ctx.adminPool, { prefix: ctx.prefix, label, creatorRole: user.pgRole, creatorId: user.id });
    ctx.invalidate();
    return c.json(r, 201);
  }));

  app.post('/api/workspaces/:schema/tables', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const { label } = await body(c);
    const r = await createTable(ctx.adminPool, { schema: c.req.param('schema'), label });
    ctx.invalidate();
    return c.json(r, 201);
  }));

  // A synced table: a live read-only copy, in this workspace, of a table in another (src/build.mjs syncTable).
  // For builders of this workspace, of tables they can themselves see, with the fields they can themselves see.
  app.get('/api/workspaces/:schema/syncable', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const cat = await ctx.catalog(c);
    return c.json(Object.values(cat.tables).filter(t => t.schema !== c.req.param('schema') && !t.isJunction && !t.hiddenTable && t.idColumn && !t.syncedFrom && (t.relkind === 'r' || t.relkind === 'p'))
      .map(t => ({ key: t.key, label: t.label, workspace: cat.workspaces.find(w => w.name === t.schema)?.label || t.schema, fields: syncableFields(t).map(f => ({ name: f.name, label: f.label })) })));
  }));
  app.post('/api/workspaces/:schema/synced', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const b = await body(c), cat = await ctx.catalog(c), source = cat.tables[String(b.source || '')];
    if (!source || source.isJunction || source.syncedFrom || (source.relkind !== 'r' && source.relkind !== 'p')) throw new HttpError(404, 'That table isn’t there, or you can’t see it.');
    // A copy is a view, read with its owner's rights: it shows every row, whatever row rules the source has. So a
    // table with row rules can only be synced by an administrator, who can see every row anyway.
    if (c.get('user').role !== 'admin' && (await c.get('db').query(`SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)`, [`${pg.escapeIdentifier(source.schema)}.${pg.escapeIdentifier(source.name)}`])).rows[0]?.relrowsecurity)
      throw new HttpError(403, `${source.label} has row rules, and a synced copy shows every row, so only an administrator can sync it.`);
    const r = await syncTable(ctx.adminPool, { source, schema: c.req.param('schema'), label: b.label, columns: b.columns, creatorRole: c.get('user').pgRole }).catch(e => { throw new HttpError(e.status || 500, e.message); });
    ctx.invalidate();
    return c.json(r, 201);
  }));

  app.post('/api/tables/:schema/:table/fields', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const b = await body(c);
    const cat = await ctx.catalog(c, true);
    const t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t) throw new HttpError(404, 'No such table.');
    const target = b.type === 'link' ? cat.tables[b.target] : null;
    if (b.type === 'link' && !target) throw new HttpError(422, 'Choose the table to link to.');
    if (target) await builderOf(c, target.schema); // a link adds a field to the other table too
    const r = await addField(ctx.adminPool, { t, target, cat, calc: b.calc, label: b.label, type: b.type, button: b.button, prompt: b.prompt, options: b.type === 'formula' ? { formula: b.formula } : b.options });
    ctx.invalidate();
    return c.json(r, 201);
  }));

  // After a field change, rebuild the table's companion lookup view (and those of tables linked to it).
  const refreshViews = async (c, schema) => {
    const cat = await ctx.catalog(c, true);
    const client = await ctx.adminPool.connect();
    try { for (const t of Object.values(cat.tables).filter(x => x.schema === schema && !x.isJunction && x.relkind !== 'v')) await refreshLookupView(client, cat, t); }
    finally { client.release(); }
  };
  const tableOf = async (c, fresh = true) => {
    const cat = await ctx.catalog(c, fresh);
    const t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t) throw new HttpError(404, 'No such table.');
    return { cat, t };
  };
  // Rename (display name), options, or type of one field.
  app.patch('/api/tables/:schema/:table/fields/:column', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const { t } = await tableOf(c), column = c.req.param('column'), b = await body(c);
    if (!t.columns.some(x => x.name === column)) throw new HttpError(404, 'No such field.');
    if (b.label !== undefined) await renameLabel(ctx.adminPool, { schema: t.schema, table: t.name, column, label: b.label });
    if (b.button !== undefined) await setButton(ctx.adminPool, { t, column, button: b.button });
    if (b.prompt !== undefined) await setPrompt(ctx.adminPool, { t, column, prompt: b.prompt });
    if (b.description !== undefined) await describeField(ctx.adminPool, { t, column, description: b.description });
    if (b.type !== undefined) await changeType(ctx.adminPool, { t, column, type: b.type, options: b.options }).finally(() => refreshViews(c, t.schema));
    else if (b.options !== undefined) await setOptions(ctx.adminPool, { t, column, options: b.options });
    ctx.invalidate();
    return c.json({ ok: true });
  }));
  app.delete('/api/tables/:schema/:table/fields/:column', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const { t } = await tableOf(c);
    const r = await deleteField(ctx.adminPool, { t, column: c.req.param('column') }).finally(() => { ctx.invalidate(); return refreshViews(c, t.schema); });
    ctx.invalidate();
    return c.json(r);
  }));
  app.patch('/api/tables/:schema/:table', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const { t } = await tableOf(c), b = await body(c);
    await renameLabel(ctx.adminPool, { schema: t.schema, table: t.name, label: b.label });
    ctx.invalidate();
    return c.json({ ok: true });
  }));
  app.delete('/api/tables/:schema/:table', wrap(async c => {
    await builderOf(c, c.req.param('schema'));
    const { t, cat } = await tableOf(c), b = await body(c).catch(() => ({}));
    if (b.confirm !== t.label) throw new HttpError(422, `Type the table’s name, “${t.label}”, to confirm.`);
    if (t.syncedFrom) { const r = await deleteSyncedTable(ctx.adminPool, { t }); ctx.invalidate(); return c.json(r); } // a copy: the source is untouched
    const copies = await syncedCopies(ctx.adminPool, t.key);
    if (copies.length) throw new HttpError(409, `${t.label} is synced into ${copies.length === 1 ? 'another workspace' : `${copies.length} other workspaces`} (as ${copies.map(x => `“${x.label}”`).join(', ')}). Delete ${copies.length === 1 ? 'that copy' : 'those copies'} first.`);
    const r = await deleteTable(ctx.adminPool, { t, cat }).finally(() => { ctx.invalidate(); return refreshViews(c, t.schema); });
    ctx.invalidate();
    return c.json(r);
  }));
  app.patch('/api/workspaces/:schema', wrap(async c => {
    builder(c);
    const b = await body(c), schema = c.req.param('schema');
    if (!(await ctx.catalog(c, true)).workspaces.some(w => w.name === schema)) throw new HttpError(404, 'No such workspace.');
    await renameLabel(ctx.adminPool, { schema, label: b.label });
    ctx.invalidate();
    return c.json({ ok: true });
  }));
  app.delete('/api/workspaces/:schema', wrap(async c => {
    builder(c);
    const b = await body(c);
    const r = await deleteWorkspace(ctx.adminPool, { schema: c.req.param('schema'), confirm: b.confirm });
    await dropBuilders(ctx.adminPool, { prefix: ctx.prefix, schema: c.req.param('schema') });
    ctx.invalidate();
    return c.json(r);
  }));
}
