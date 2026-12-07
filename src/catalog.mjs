// SPDX-License-Identifier: AGPL-3.0-or-later
// Schema discovery: reads PostgreSQL's catalog as the app role and maps what it finds to honest grid controls.
// A workspace is a schema. A table is anything the role can SELECT. Privileges come from PostgreSQL itself
// (has_table_privilege / has_column_privilege), so a read-only grant shows up as a read-only grid.
// Presentation metadata (labels, order, widths, option colours) is read from the optional `tabella` schema.

const HIDDEN_SCHEMAS = ['pg_catalog', 'information_schema', 'tabella', 'pg_toast'];

// How each PostgreSQL type is shown and edited. Anything not listed is browsable but read-only (COMPAT-01).
function kindOf(typname, isArray) {
  if (isArray) return ['text', 'varchar'].includes(typname) ? 'multiple_select' : 'unsupported';
  if (['text', 'varchar', 'bpchar', 'citext'].includes(typname)) return 'text';
  if (['int2', 'int4', 'int8', 'numeric', 'float4', 'float8'].includes(typname)) return 'number';
  if (typname === 'bool') return 'boolean';
  if (typname === 'date') return 'date';
  if (['timestamp', 'timestamptz'].includes(typname)) return 'timestamp';
  if (['json', 'jsonb'].includes(typname)) return 'json';
  if (typname === 'uuid') return 'text';
  return 'unsupported';
}
// What the browser may know about a button: never its webhook address or secret (kept here to avoid an import cycle).
const publicButton = b => ({ text: b?.text || 'Button', action: b?.action, style: b?.style || 'plain', confirm: b?.confirm || null, who: b?.who || 'everyone' });
const CALC = new Set(['lookup', 'rollup', 'count']);
const SYSTEM = new Set(['created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber']);
const EDITABLE = new Set(['text', 'long_text', 'single_select', 'multiple_select', 'number', 'boolean', 'date', 'timestamp', 'email', 'url', 'person', 'people', 'currency']);

export function humanize(name) {
  const s = name.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// A query that may fail without spoiling the caller's transaction (requests run inside one): wrapped in a savepoint.
async function maybe(db, sql, params) {
  const inTx = typeof db.release === 'function';
  if (inTx) await db.query('SAVEPOINT tabella_maybe');
  try { const r = await db.query(sql, params); if (inTx) await db.query('RELEASE SAVEPOINT tabella_maybe'); return r; }
  catch (e) { if (inTx) await db.query('ROLLBACK TO SAVEPOINT tabella_maybe'); throw e; }
}

export async function discover(db, { schemas } = {}) {
  const tables = (await db.query(`
    SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS relkind,
      coalesce(obj_description(c.oid, 'pg_class'), '') LIKE 'Made in Tabella%' AS made,
      has_any_column_privilege(c.oid,'INSERT') AS can_insert, has_any_column_privilege(c.oid,'UPDATE') AS can_update,
      has_table_privilege(c.oid,'DELETE') AS can_delete
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m') AND has_any_column_privilege(c.oid,'SELECT') -- column grants count (fields hidden from a group)
      AND n.nspname <> ALL($1) AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'tabella%' -- Tabella's own schemas (metadata, accounts, job queue)
      AND ($2::text[] IS NULL OR n.nspname = ANY($2))
      -- A table's companion view of lookups (<table>__lookups) is for plain SQL only, never a table in the app.
      AND NOT (c.relkind = 'v' AND c.relname LIKE '%\\_\\_lookups' AND coalesce(obj_description(c.oid, 'pg_class'), '') LIKE 'Made in Tabella%')
    ORDER BY n.nspname, c.relname`, [HIDDEN_SCHEMAS, schemas?.length ? schemas : null])).rows;
  // Workspaces made in Tabella are listed even before they have tables, if the person may use the schema.
  let wsMeta = [];
  try {
    wsMeta = (await maybe(db, `SELECT schema_name, label, position, made, has_schema_privilege(schema_name, 'USAGE') AS usable,
        has_schema_privilege(schema_name, 'CREATE') AS can_create FROM tabella.workspace_meta WHERE to_regnamespace(schema_name) IS NOT NULL`)).rows;
  } catch (e) { if (!['42P01', '3F000', '42501'].includes(e.code)) throw e; }
  if (!tables.length && !wsMeta.some(w => w.usable)) return { workspaces: [], tables: {} };
  const oids = tables.map(t => t.oid);
  const columns = (await db.query(`
    SELECT a.attrelid::int AS oid, a.attnum AS num, a.attname AS name, a.attnotnull AS not_null,
      format_type(a.atttypid,a.atttypmod) AS sql_type, t.typname, t.typcategory='A' AS is_array, et.typname AS elem,
      a.atthasdef AS has_default, a.attgenerated<>'' AS generated, a.attidentity<>'' AS identity,
      has_column_privilege(a.attrelid,a.attnum,'UPDATE') AS can_update, has_column_privilege(a.attrelid,a.attnum,'INSERT') AS can_insert
    FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid LEFT JOIN pg_type et ON et.oid=t.typelem AND t.typcategory='A'
    WHERE a.attrelid=ANY($1) AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege(a.attrelid,a.attnum,'SELECT')
    ORDER BY a.attrelid, a.attnum`, [oids])).rows;
  const constraints = (await db.query(`
    SELECT conrelid::int AS oid, contype, conkey, confrelid::int AS ref_oid, confkey
    FROM pg_constraint WHERE conrelid=ANY($1) AND contype IN ('p','u','f')`, [oids])).rows;
  let tableMeta = [], columnMeta = [];
  try {
    tableMeta = (await maybe(db, 'SELECT * FROM tabella.table_meta')).rows;
    columnMeta = (await maybe(db, 'SELECT * FROM tabella.column_meta')).rows;
  } catch (e) {
    if (!['42P01', '3F000', '42501'].includes(e.code)) throw e; // no metadata schema yet: fall back to catalog names
  }

  const byOid = new Map();
  for (const t of tables) {
    const tm = tableMeta.find(m => m.schema_name === t.schema && m.table_name === t.name) || {};
    byOid.set(t.oid, { ...t, key: `${t.schema}.${t.name}`, label: tm.label || humanize(t.name), position: tm.position ?? 9999,
      hiddenTable: tm.hidden || false, sortColumn: tm.sort_column, primaryColumn: tm.primary_column, syncedFrom: tm.synced_from || null, keyColumn: tm.key_column || null, columns: [], fks: [], links: [], pk: null });
  }
  for (const c of columns) {
    const t = byOid.get(c.oid);
    const cm = columnMeta.find(m => m.schema_name === t.schema && m.table_name === t.name && m.column_name === c.name) || {};
    const kind = kindOf(c.is_array ? c.elem : c.typname, c.is_array);
    t.columns.push({ num: c.num, name: c.name, sqlType: c.sql_type, kind, notNull: c.not_null, hasDefault: c.has_default,
      generated: c.generated, identity: c.identity, canUpdate: c.can_update, canInsert: c.can_insert,
      label: cm.label || humanize(c.name), metaKind: cm.kind, position: cm.position ?? 1000 + c.num, width: cm.width,
      hidden: cm.hidden || false, options: cm.options || [], description: cm.description || undefined, ai: cm.config?.ai?.prompt ? { prompt: cm.config.ai.prompt } : undefined });
  }
  const colByNum = (t, n) => t.columns.find(c => c.num === n);
  for (const k of constraints) {
    const t = byOid.get(k.oid);
    if (k.contype === 'p') t.pk = k.conkey.map(n => colByNum(t, n)?.name);
    if (k.contype === 'f' && byOid.has(k.ref_oid) && k.conkey.length === 1) {
      const ref = byOid.get(k.ref_oid);
      t.fks.push({ column: colByNum(t, k.conkey[0])?.name, ref: ref.key, refColumn: colByNum(ref, k.confkey[0])?.name });
    }
  }
  for (const t of byOid.values()) {
    // Only single-column primary keys get stable row identity in this increment; others browse read-only.
    // A synced table (a view made by src/build.mjs syncTable) carries its source's key, so its records can be opened.
    const synced = t.relkind === 'v' && t.syncedFrom && t.keyColumn && t.columns.some(c => c.name === t.keyColumn);
    if (!synced) t.syncedFrom = null;
    t.idColumn = t.pk?.length === 1 ? t.pk[0] : synced ? t.keyColumn : null;
    const from = synced ? [...byOid.values()].find(s => s.key === t.syncedFrom) : null;
    t.readOnlyReason = synced ? `A live copy of ${from ? from.label : 'a table in another workspace'}. Change the records there.`
      : t.relkind !== 'r' && t.relkind !== 'p' ? 'Views are read-only here.'
      : !t.idColumn ? 'No single-column primary key, so rows cannot be identified safely for editing.'
      : !(t.can_update || t.can_insert || t.can_delete) ? 'Your database role has read-only access to this table.' : null;
  }
  // Junction tables: the primary key is exactly two single-column FKs. They become link fields on both ends.
  for (const t of byOid.values()) {
    if (t.pk?.length !== 2 || t.fks.length < 2) continue;
    const pair = t.pk.map(col => t.fks.find(f => f.column === col));
    if (pair.some(f => !f)) continue;
    t.isJunction = true;
    pair.forEach((self, i) => {
      const other = pair[1 - i];
      const owner = [...byOid.values()].find(x => x.key === self.ref);
      const target = [...byOid.values()].find(x => x.key === other.ref);
      // Optional ordering column, e.g. painting_position for painting_id.
      const posName = self.column.replace(/_id$/, '') + '_position';
      const position = t.columns.find(c => c.name === posName) ? posName : null;
      const link = { name: 'link:' + t.name + ':' + self.column, junction: t.key, selfColumn: self.column, otherColumn: other.column,
        target: target.key, position, canEdit: t.can_insert && t.can_delete };
      owner.links.push(link);
      const cm = columnMeta.find(m => m.schema_name === owner.schema && m.table_name === owner.name && m.column_name === link.name) || {};
      owner.columns.push({ num: 10000 + owner.links.length, name: link.name, kind: 'link', link, ref: target.key, label: cm.label || target.label,
        position: cm.position ?? 5000 + owner.links.length, width: cm.width, hidden: cm.hidden || false, options: [], sqlType: 'link' });
    });
  }
  // Lookup, rollup and count fields live only in metadata (column_name 'calc:<n>'); data.mjs computes them.
  for (const t of byOid.values()) {
    columnMeta.filter(m => m.schema_name === t.schema && m.table_name === t.name && CALC.has(m.kind) && m.column_name.startsWith('calc:')).forEach((m, i) =>
      t.columns.push({ num: 20000 + i, name: m.column_name, kind: m.kind, calc: m.config || {}, label: m.label || m.column_name, position: m.position ?? 6000 + i, width: m.width, hidden: m.hidden || false, options: [], sqlType: 'calc', description: m.description || undefined }));
  }
  // Formulas that use those fields (or other formulas) can't be stored columns: they live in metadata too.
  for (const t of byOid.values()) {
    columnMeta.filter(m => m.schema_name === t.schema && m.table_name === t.name && m.kind === 'formula' && m.column_name.startsWith('calc:')).forEach((m, i) =>
      t.columns.push({ num: 30000 + i, name: m.column_name, kind: 'formula', live: true, formula: m.formula, label: m.label || m.column_name, position: m.position ?? 7000 + i, width: m.width, hidden: m.hidden || false, options: [], sqlType: 'calc' }));
  }
  // Buttons hold no data either: a label and what pressing does (src/buttons.mjs).
  for (const t of byOid.values()) {
    columnMeta.filter(m => m.schema_name === t.schema && m.table_name === t.name && m.kind === 'button' && m.column_name.startsWith('calc:')).forEach((m, i) =>
      t.columns.push({ num: 40000 + i, name: m.column_name, kind: 'button', button: m.config || {}, label: m.label || m.column_name, position: m.position ?? 8000 + i, width: m.width, hidden: m.hidden || false, options: [], sqlType: 'calc' }));
  }
  // Votes: each vote is a row of tabella.votes (src/votes.mjs); the field shows how many.
  for (const t of byOid.values()) {
    columnMeta.filter(m => m.schema_name === t.schema && m.table_name === t.name && m.kind === 'votes' && m.column_name.startsWith('calc:')).forEach((m, i) =>
      t.columns.push({ num: 50000 + i, name: m.column_name, kind: 'votes', label: m.label || m.column_name, position: m.position ?? 9000 + i, width: m.width, hidden: m.hidden || false, options: [], sqlType: 'bigint', description: m.description || undefined }));
  }
  for (const t of byOid.values()) {
    const fkCols = new Set(t.fks.map(f => f.column));
    for (const c of t.columns) {
      // Metadata can refine a type's meaning (text shown as a single select) but never contradict storage.
      if (['single_select', 'long_text', 'email', 'url', 'person'].includes(c.metaKind) && c.kind === 'text') c.kind = c.metaKind;
      if (c.metaKind === 'currency' && c.kind === 'number') c.kind = 'currency';
      if (c.metaKind === 'people' && c.kind === 'multiple_select') c.kind = 'people'; // a text[] of email addresses
      if (c.generated) { c.formula = columnMeta.find(m => m.schema_name === t.schema && m.table_name === t.name && m.column_name === c.name)?.formula; c.kind = 'formula'; }
      if (c.metaKind === 'file' && c.kind === 'json') c.kind = 'file';
      if (fkCols.has(c.name)) { c.kind = 'fk'; c.ref = t.fks.find(f => f.column === c.name).ref; }
      if (c.metaKind === 'hidden') c.hidden = true;
      if (SYSTEM.has(c.metaKind)) c.kind = c.metaKind; // kept by PostgreSQL (defaults, identity sequence, trigger)
      if (c.kind === 'link' || CALC.has(c.kind) || SYSTEM.has(c.kind) || c.live || c.kind === 'button' || c.kind === 'votes') { c.editable = false; continue; }
      c.editable = !t.readOnlyReason && c.canUpdate && !c.generated && c.name !== t.idColumn && (EDITABLE.has(c.kind) || c.kind === 'fk');
    }
    t.columns.sort((a, b) => a.position - b.position || a.num - b.num);
    const firstText = t.columns.find(c => ['text', 'long_text', 'single_select'].includes(c.kind) && !c.hidden);
    t.displayColumn = t.primaryColumn && t.columns.some(c => c.name === t.primaryColumn) ? t.primaryColumn : firstText?.name || t.idColumn || t.columns[0]?.name;
    t.sortColumn = t.sortColumn && t.columns.some(c => c.name === t.sortColumn) ? t.sortColumn : t.idColumn;
  }
  // Files: JSON columns whose values look like attachment lists ([{name,url,...}]) unless metadata says otherwise.
  for (const t of byOid.values()) {
    for (const c of t.columns.filter(c => c.kind === 'json' && !c.metaKind)) {
      const sample = await maybe(db, `SELECT ${q(c.name)} v FROM ${qt(t)} WHERE jsonb_typeof(${q(c.name)}::jsonb)='array' AND jsonb_array_length(${q(c.name)}::jsonb)>0 LIMIT 1`).catch(() => ({ rows: [] }));
      const v = sample.rows[0]?.v?.[0];
      if (v && typeof v === 'object' && typeof v.name === 'string' && (v.url || v.mime_type)) c.kind = 'file';
    }
  }
  const all = [...byOid.values()];
  const names = [...new Set([...all.map(t => t.schema), ...wsMeta.filter(w => w.usable && (!schemas?.length || schemas.includes(w.schema_name))).map(w => w.schema_name)])];
  const workspaces = names.map(schema => {
    const meta = wsMeta.find(w => w.schema_name === schema);
    return { name: schema, label: meta?.label || humanize(schema), position: meta?.position ?? 9999, made: !!meta?.made, listed: !!meta,
      tables: all.filter(t => t.schema === schema && !t.isJunction && !t.hiddenTable).sort((a, b) => a.position - b.position || a.label.localeCompare(b.label)).map(t => t.key) };
  }).filter(ws => ws.tables.length || ws.listed)
    .sort((a, b) => (a.name === 'public') - (b.name === 'public') || a.position - b.position || a.label.localeCompare(b.label));
  return { workspaces, tables: Object.fromEntries(all.map(t => [t.key, t])) };
}

export const q = name => '"' + String(name).replace(/"/g, '""') + '"';
export const qt = t => q(t.schema) + '.' + q(t.name);

// What the browser needs: no OIDs, no privileges beyond what the UI must reflect.
export function publicTable(t) {
  return {
    key: t.key, schema: t.schema, name: t.name, label: t.label, idColumn: t.idColumn, displayColumn: t.displayColumn,
    readOnlyReason: t.readOnlyReason, canInsert: !t.readOnlyReason && t.can_insert, canDelete: !t.readOnlyReason && t.can_delete, canOrder: !t.readOnlyReason && !!t.can_update && !!t.idColumn, made: t.made, isTable: t.relkind === 'r' || t.relkind === 'p', syncedFrom: t.syncedFrom || undefined,
    columns: t.columns.map(c => ({ name: c.name, label: c.label, kind: c.kind, sqlType: c.sqlType, notNull: c.notNull, editable: c.editable,
      hidden: c.hidden, width: c.width, options: c.options, ref: c.ref, formula: c.formula, live: c.live, calc: c.calc, description: c.description, ai: c.ai, button: c.kind === 'button' ? publicButton(c.button) : undefined, linkEditable: c.kind === 'link' ? !t.readOnlyReason && c.link.canEdit : undefined })),
  };
}
