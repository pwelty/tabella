// SPDX-License-Identifier: AGPL-3.0-or-later
// The public REST API, version 1, for scripts and other apps. Every request carries a personal API key and runs as
// that person's PostgreSQL role (src/apikeys.mjs), so it sees and changes exactly what they may in the app.
// Records are plain JSON keyed by field name; links come as lists of {id, label}. Reference: docs/API.md.
import { listRows, getRow, insertRow, updateRow, deleteRow, upsertRow, pgMessage, UserError } from './data.mjs';

const BATCH_MAX = 500;

export function registerApiV1(app, { catalog, viewConfig }) {
  const tableOf = async c => {
    const cat = await catalog(c);
    const t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t || t.isJunction) throw new UserError('No such table, or your account cannot read it.', 404);
    return { cat, t };
  };
  const field = c => ({ name: c.name, label: c.label, type: c.kind, editable: !!c.editable, required: !!c.notNull && !c.hasDefault && !c.identity,
    ...(c.options?.length ? { options: c.options.map(o => o.value) } : {}), ...(c.ref ? { links_to: c.ref } : {}), ...(c.formula ? { formula: c.formula } : {}), ...(c.description ? { description: c.description } : {}) });
  const record = (t, row) => { const out = {}; for (const c of t.columns) if (!c.hidden && c.name in row) out[c.name] = row[c.name]; return out; };
  const body = async c => { try { const b = await c.req.json(); if (!b || typeof b.fields !== 'object' || Array.isArray(b.fields)) throw 0; return b.fields; } catch { throw new UserError('Send JSON like {"fields": {"name": "value"}}.', 400); } };

  app.get('/api/v1/tables', async c => {
    const cat = await catalog(c);
    return c.json({ tables: cat.workspaces.flatMap(w => w.tables.map(k => cat.tables[k]).map(t => ({ table: t.key, workspace: w.label, label: t.label, fields: t.columns.filter(x => !x.hidden).length,
      can_add: !t.readOnlyReason && !!t.can_insert, can_edit: !t.readOnlyReason && !!t.can_update, can_delete: !t.readOnlyReason && !!t.can_delete }))) });
  });
  app.get('/api/v1/tables/:schema/:table', async c => {
    const { t } = await tableOf(c);
    return c.json({ table: t.key, label: t.label, id_field: t.idColumn, read_only: t.readOnlyReason || false, fields: t.columns.filter(x => !x.hidden).map(field) });
  });
  app.get('/api/v1/records/:schema/:table', async c => {
    const { cat, t } = await tableOf(c);
    let filters = [];
    try { filters = JSON.parse(c.req.query('filters') || '[]'); } catch { throw new UserError('filters must be a JSON list like [{"field":"status","op":"is","value":"Sold"}].', 400); }
    if (!Array.isArray(filters)) throw new UserError('filters must be a JSON list.', 400);
    let sort = (c.req.query('sort') || '').split(',').filter(Boolean).map(s => { const [column, dir] = s.split(':'); return { column, dir: dir === 'desc' ? 'desc' : 'asc' }; });
    // ?view=<id>: the records that saved view shows (its filters and, unless you sort yourself, its order).
    let viewFilters = [], viewMatch = null;
    if (c.req.query('view')) { const v = await viewConfig(c, t, c.req.query('view')); viewFilters = v.filters || []; viewMatch = v.match || 'and'; if (!sort.length) sort = v.sort || []; }
    const limit = Math.min(Math.max(1, Number(c.req.query('limit')) || 100), 1000);
    let mine = filters.map(function cond(f) { return Array.isArray(f?.filters) ? { match: f.match, filters: f.filters.map(cond) } : { column: f?.field ?? f?.column, op: f?.op, value: f?.value ?? '' }; });
    let match = c.req.query('match') === 'or' ? 'or' : 'and';
    if (viewMatch) { // the view's conditions AND yours: a view with "or" becomes one group, as do your own "or" conditions
      const grouped = (list, m) => list.some(f => f.filters) || m === 'and' ? (m === 'and' ? list : null) : [{ match: 'or', filters: list }];
      const a = grouped(viewFilters, viewMatch), b = grouped(mine, match);
      if (!a || !b) throw new UserError('This view (or your filters) mixes “or” with groups, which can’t be combined with more filters. Filter by the view alone, or by your filters alone.', 422);
      mine = [...a, ...b]; match = 'and';
    }
    const r = await listRows(c.get('db'), cat, t, { search: c.req.query('search') || '', filters: mine, match, sort, offset: c.req.query('offset'), limit });
    return c.json({ records: r.rows.map(row => record(t, row)), next_offset: r.next, ...(r.total !== undefined ? { total: r.total, matching: r.matching } : {}) });
  });
  app.get('/api/v1/records/:schema/:table/:id', async c => {
    const { cat, t } = await tableOf(c);
    const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
    if (!row) throw new UserError('No such record.', 404);
    return c.json(record(t, row));
  });
  app.post('/api/v1/records/:schema/:table', async c => {
    const { cat, t } = await tableOf(c);
    return c.json(record(t, await insertRow(c.get('db'), cat, t, await body(c))), 201);
  });
  app.patch('/api/v1/records/:schema/:table/:id', async c => {
    const { cat, t } = await tableOf(c);
    return c.json(record(t, await updateRow(c.get('db'), cat, t, c.req.param('id'), await body(c))));
  });
  app.delete('/api/v1/records/:schema/:table/:id', async c => {
    const { cat, t } = await tableOf(c);
    return c.json(await deleteRow(c.get('db'), cat, t, c.req.param('id')));
  });
  const upsert = async (c, cat, t, match, fields) => { const r = await upsertRow(c.get('db'), cat, t, match, fields); return { action: r.action, record: record(t, r.row) }; };
  app.post('/api/v1/records/:schema/:table/upsert', async c => {
    const { cat, t } = await tableOf(c);
    const b = await c.req.json().catch(() => { throw new UserError('Send JSON like {"match": ["email"], "fields": {"email": "a@b.c", "name": "Ada"}}.', 400); });
    if (!b || typeof b.fields !== 'object' || Array.isArray(b.fields)) throw new UserError('Send JSON like {"match": ["email"], "fields": {"email": "a@b.c", "name": "Ada"}}.', 400);
    const r = await upsert(c, cat, t, b.match, b.fields);
    return c.json(r, r.action === 'created' ? 201 : 200);
  });
  // Many changes in one request and one transaction: all of them happen, or none.
  app.post('/api/v1/records/:schema/:table/batch', async c => {
    const { cat, t } = await tableOf(c);
    const b = await c.req.json().catch(() => { throw new UserError('Send JSON with any of "create", "update", "upsert" and "delete".', 400); });
    const list = v => (v === undefined ? [] : Array.isArray(v) ? v : (() => { throw new UserError('"create", "update" and "delete" are lists.', 400); })());
    const create = list(b?.create), update = list(b?.update), del = list(b?.delete), ups = list(b?.upsert?.records);
    const n = create.length + update.length + del.length + ups.length;
    if (!n) throw new UserError('Send at least one of "create": [{"fields": {…}}], "update": [{"id": 1, "fields": {…}}], "upsert": {"match": ["email"], "records": [{"fields": {…}}]}, "delete": [1, 2].', 400);
    if (n > BATCH_MAX) throw new UserError(`${BATCH_MAX} changes at most in one request (this one has ${n}).`, 413);
    const out = { created: [], updated: [], upserted: [], deleted: [] };
    const at = (kind, i, e) => new UserError(`${kind} #${i + 1}: ${(pgMessage(e) || e.message).replace(/ ?Nothing was saved\.$/, '')} Nothing in this request was saved.`, (typeof e.status === 'number' && e.status) || (e.code === '42501' || e.code === '25006' ? 403 : 422));
    const fieldsOf = x => { if (!x || typeof x.fields !== 'object' || Array.isArray(x.fields)) throw new UserError('each item needs "fields": {…}.', 400); return x.fields; };
    for (const [i, x] of create.entries()) try { out.created.push(record(t, await insertRow(c.get('db'), cat, t, fieldsOf(x)))); } catch (e) { throw at('create', i, e); }
    for (const [i, x] of update.entries()) try { if (x?.id === undefined || x.id === null) throw new UserError('each update needs the record’s "id".', 400); out.updated.push(record(t, await updateRow(c.get('db'), cat, t, x.id, fieldsOf(x)))); } catch (e) { throw at('update', i, e); }
    for (const [i, x] of ups.entries()) try { out.upserted.push(await upsert(c, cat, t, b.upsert.match, fieldsOf(x))); } catch (e) { throw at('upsert', i, e); }
    for (const [i, id] of del.entries()) try { await deleteRow(c.get('db'), cat, t, id); out.deleted.push(id); } catch (e) { throw at('delete', i, e); }
    return c.json(out);
  });
  app.get('/api/v1/me', c => { const u = c.get('user'); return c.json({ name: u.name, email: u.email, administrator: u.role === 'admin', read_only_key: !!c.get('readOnly') }); });
}
