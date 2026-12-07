// SPDX-License-Identifier: AGPL-3.0-or-later
// Record templates: named sets of starting values for a table. "New record" offers them; choosing one opens the new
// record already filled in, to finish and save as usual (nothing is added until the person saves). A template is made
// from an existing record ("Save as template" in its panel).
//
// Templates are shared by everyone who can see the table. They live in tabella.record_templates, which only the
// server's administrator connection reads; every route first finds the table in the person's own catalog, a template
// is made from a record read as that person, and what comes back is cut down to the fields they can see and fill in.
import { getRow, UserError } from './data.mjs';
import { buildsIn } from './access.mjs';

export const TEMPLATES_SQL = `
CREATE TABLE IF NOT EXISTS tabella.record_templates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, schema_name text NOT NULL, table_name text NOT NULL, name text NOT NULL,
  "values" jsonb NOT NULL DEFAULT '{}', created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (schema_name, table_name, name));
COMMENT ON TABLE tabella.record_templates IS 'Record templates: named starting values for new records of a table. Read only by the administrator connection.';`;

// The fields a template may carry: ones a person types or picks. Never the key, files, links or computed fields.
const carries = (t, c) => c.editable && !c.hidden && c.name !== t.idColumn && !['file', 'link', 'button'].includes(c.kind) && !String(c.name).startsWith('calc:');
const plainValue = v => v instanceof Date ? v.toISOString().slice(0, 10) : v;
const empty = v => v == null || v === '' || v === false || (Array.isArray(v) && !v.length);

export async function dropTemplates(db, { schema, table }) {
  await db.query(`DELETE FROM tabella.record_templates WHERE schema_name = $1 AND ($2::text IS NULL OR table_name = $2)`, [schema, table ?? null]).catch(() => {});
}

export function registerTemplateRoutes(app, { catalog, adminPool, prefix }) {
  const tableOf = async c => { const cat = await catalog(c), t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`]; if (!t || t.isJunction) throw new UserError('Table not found or not readable by your database role.', 404); return { cat, t }; };
  const need = () => { if (!adminPool) throw new UserError('Templates need the administrator connection (ADMIN_DATABASE_URL).', 503); };
  const manages = async (c, schema) => c.get('user').role === 'admin' || (await buildsIn(adminPool, { prefix, role: c.get('user').pgRole, schemas: [schema] })).includes(schema);
  // A template's values as this person may use them: fields they can see and fill in, that still exist.
  const usable = (t, values) => Object.fromEntries(Object.entries(values || {}).filter(([n]) => { const col = t.columns.find(x => x.name === n); return col && carries(t, col); }));
  const cleanName = v => { const n = String(v || '').trim().replace(/\s+/g, ' ').slice(0, 60); if (!n) throw new UserError('Give the template a name.'); return n; };

  app.get('/api/templates/:schema/:table', async c => {
    const { t } = await tableOf(c);
    if (!adminPool) return c.json([]);
    const mine = c.get('user').email, boss = await manages(c, t.schema);
    const rows = (await adminPool.query('SELECT id, name, "values", created_by FROM tabella.record_templates WHERE schema_name = $1 AND table_name = $2 ORDER BY lower(name)', [t.schema, t.name])).rows;
    return c.json(rows.map(r => { const v = usable(t, r.values); return { id: Number(r.id), name: r.name, fields: Object.keys(v).map(n => t.columns.find(x => x.name === n).label), canChange: boss || r.created_by === mine }; }));
  });
  // Save a record's values as a template: { name, record }.
  app.post('/api/templates/:schema/:table', async c => {
    need();
    const { cat, t } = await tableOf(c);
    if (t.readOnlyReason || !t.can_insert) throw new UserError('Templates are for tables you can add records to.', 403);
    const b = await c.req.json().catch(() => ({})), name = cleanName(b.name);
    const row = await getRow(c.get('db'), cat, t, String(b.record ?? '')); // as the person: they can only template what they can read
    if (!row) throw new UserError('This record no longer exists, or you can’t see it.', 404);
    const values = Object.fromEntries(t.columns.filter(col => carries(t, col) && !empty(row[col.name])).map(col => [col.name, plainValue(row[col.name])]));
    if (!Object.keys(values).length) throw new UserError('This record has nothing filled in that a template could carry.');
    const r = await adminPool.query(`INSERT INTO tabella.record_templates (schema_name, table_name, name, "values", created_by) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (schema_name, table_name, name) DO NOTHING RETURNING id`, [t.schema, t.name, name, JSON.stringify(values), c.get('user').email]);
    if (!r.rowCount) throw new UserError(`There is already a template called “${name}” for ${t.label}. Choose another name, or delete that one first.`, 409);
    return c.json({ id: Number(r.rows[0].id), name, fields: Object.keys(values).length }, 201);
  });
  const own = async c => {
    need();
    const r = (await adminPool.query('SELECT * FROM tabella.record_templates WHERE id = $1', [Number(c.req.param('id')) || 0])).rows[0];
    const cat = await catalog(c), t = r && cat.tables[`${r.schema_name}.${r.table_name}`];
    if (!t) throw new UserError('No such template.', 404);
    if (r.created_by !== c.get('user').email && !(await manages(c, t.schema))) throw new UserError('Only whoever made a template, a builder of this workspace or an administrator can change it.', 403);
    return { r, t };
  };
  app.put('/api/templates/:id', async c => {
    const { r, t } = await own(c), name = cleanName((await c.req.json().catch(() => ({}))).name);
    try { await adminPool.query('UPDATE tabella.record_templates SET name = $2 WHERE id = $1', [r.id, name]); } catch (e) { if (e.code === '23505') throw new UserError(`There is already a template called “${name}” for ${t.label}.`, 409); throw e; }
    return c.json({ id: Number(r.id), name });
  });
  app.delete('/api/templates/:id', async c => { const { r } = await own(c); await adminPool.query('DELETE FROM tabella.record_templates WHERE id = $1', [r.id]); return c.json({ deleted: true }); });

  // The starting values of a new record made from a template, for the new-record form.
  return {
    async valuesFor(c, t, templateId) {
      if (!adminPool || !templateId) return {};
      const r = (await adminPool.query('SELECT "values" FROM tabella.record_templates WHERE id = $1 AND schema_name = $2 AND table_name = $3', [Number(templateId) || 0, t.schema, t.name])).rows[0];
      return r ? usable(t, r.values) : {};
    },
  };
}
