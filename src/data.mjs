// SPDX-License-Identifier: AGPL-3.0-or-later
// Row reads and writes for any discovered table. Identifiers come only from the catalog and are quoted;
// values are always parameters, cast by PostgreSQL to the column's own type so nothing is coerced in JavaScript.
import { q, qt } from './catalog.mjs';
import { compileFormula } from './build.mjs';

// Rows come in pages; the grid asks for the next page until it has them all, so a table has no size limit here.
export const PAGE_MAX = 5000;
const SEARCHABLE = new Set(['created_by', 'modified_by', 'person', 'people', 'text', 'long_text', 'single_select', 'multiple_select', 'number', 'date', 'email', 'url', 'currency', 'formula']);
const SORTABLE = new Set(['votes', 'created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber', 'text', 'long_text', 'single_select', 'number', 'date', 'timestamp', 'boolean', 'fk', 'email', 'url', 'person', 'currency', 'formula']);

export class UserError extends Error { constructor(message, status = 422, extra = {}) { super(message); this.status = status; Object.assign(this, extra); } }

// Lookup, rollup and count fields: computed from a link field's junction table, never stored. The same expression
// feeds the grid and the companion SQL view (<table>__lookups) so plain SQL sees them too.
const lit = s => `'${String(s).replace(/'/g, "''")}'`; // catalog names only
const votesOf = (t, c, alias) => `FROM tabella.votes v WHERE v.schema_name = ${lit(t.schema)} AND v.table_name = ${lit(t.name)} AND v.column_name = ${lit(c.name)} AND v.row_id = ${alias}.${q(t.idColumn)}::text`;
export function calcExpr(cat, t, c, alias = 'r') {
  if (c.kind === 'votes') return t.idColumn ? `(SELECT count(*) ${votesOf(t, c, alias)})` : '0';
  const link = t.columns.find(x => x.name === c.calc?.link && x.kind === 'link')?.link;
  if (!link) return 'NULL';
  const j = cat.tables[link.junction], target = cat.tables[link.target];
  const from = `FROM ${qt(j)} j JOIN ${qt(target)} x ON x.${q(target.idColumn)} = j.${q(link.otherColumn)} WHERE j.${q(link.selfColumn)} = ${alias}.${q(t.idColumn)}`;
  if (c.kind === 'count') return `(SELECT count(*) ${from})`;
  const f = target.columns.find(x => x.name === c.calc.field);
  if (!f || f.kind === 'link') return 'NULL';
  const order = link.position ? `j.${q(link.position)}, ` : '';
  if (c.kind === 'lookup') return `(SELECT array_agg(x.${q(f.name)}::text ORDER BY ${order}x.${q(target.idColumn)}) ${from} AND x.${q(f.name)} IS NOT NULL)`;
  const fn = { sum: 'sum', avg: 'avg', min: 'min', max: 'max' }[c.calc.fn];
  if (fn) return `(SELECT ${fn}(x.${q(f.name)}) ${from})`;
  if (c.calc.fn === 'count_filled') return `(SELECT count(x.${q(f.name)}) ${from})`;
  return `(SELECT string_agg(x.${q(f.name)}::text, ', ' ORDER BY ${order}x.${q(target.idColumn)}) ${from})`;
}

// A formula that uses lookups, rollups, counts or another formula: its text is compiled against the row each time
// it is read. If a field it used has gone, it shows nothing rather than failing the whole table.
export function liveFormulaExpr(cat, t, c, alias = 'r') {
  try { return `(${compileFormula(c.formula || '', t, { alias, calc: col => calcExpr(cat, t, col, alias) }).expr})`; } catch { return 'NULL'; }
}
// How a field is written in WHERE and ORDER BY: its column, or its expression when it is worked out on the fly.
const colRef = (cat, t, c) => c.kind === 'votes' ? calcExpr(cat, t, c) : c.live ? liveFormulaExpr(cat, t, c) : `r.${q(c.name)}`;

function selectList(cat, t) {
  const parts = [];
  for (const c of t.columns) {
    if (c.kind === 'button') continue; // nothing to read
    if (c.live) { parts.push(`${liveFormulaExpr(cat, t, c)} AS ${q(c.name)}`); continue; }
    if (c.kind === 'votes' && t.idColumn) { // the number, whether this person voted, and who did
      parts.push(`${calcExpr(cat, t, c)}::int AS ${q(c.name)}`, `EXISTS (SELECT 1 ${votesOf(t, c, 'r')} AND v.role = current_user) AS ${q('voted:' + c.name)}`,
        `(SELECT coalesce(array_agg(v.voter_name ORDER BY v.created_at), '{}') ${votesOf(t, c, 'r')}) AS ${q('voters:' + c.name)}`);
      continue;
    }
    if (['lookup', 'rollup', 'count', 'votes'].includes(c.kind)) { parts.push(`${calcExpr(cat, t, c)} AS ${q(c.name)}`); continue; }
    if (c.kind === 'link') {
      const l = c.link, j = cat.tables[l.junction], target = cat.tables[l.target];
      const order = l.position ? `j.${q(l.position)}, ` : '';
      parts.push(`(SELECT coalesce(json_agg(json_build_object('id', x.${q(target.idColumn)}, 'label', x.${q(target.displayColumn)}) ORDER BY ${order}x.${q(target.idColumn)}), '[]'::json)
        FROM ${qt(j)} j JOIN ${qt(target)} x ON x.${q(target.idColumn)} = j.${q(l.otherColumn)} WHERE j.${q(l.selfColumn)} = r.${q(t.idColumn)}) AS ${q(c.name)}`);
    } else {
      parts.push(`r.${q(c.name)}`);
      if (c.kind === 'fk') {
        const target = cat.tables[c.ref];
        const refCol = t.fks.find(f => f.column === c.name).refColumn;
        parts.push(`(SELECT x.${q(target.displayColumn)}::text FROM ${qt(target)} x WHERE x.${q(refCol)} = r.${q(c.name)}) AS ${q('label:' + c.name)}`);
      }
    }
  }
  return parts.join(', ');
}

// Filters: [{column, op, value}] combined with AND or OR. Every value is a parameter cast to the column's type;
// a filter whose value is empty is ignored (as in Baserow), and an unknown column or operator is refused.
export const FILTER_OPS = {
  text: ['contains', 'not_contains', 'is', 'is_not', 'empty', 'not_empty', 'duplicate'],
  long_text: ['contains', 'not_contains', 'empty', 'not_empty'],
  single_select: ['is', 'is_not', 'empty', 'not_empty'],
  multiple_select: ['has', 'has_not', 'empty', 'not_empty'],
  people: ['has', 'has_not', 'empty', 'not_empty'],
  number: ['is', 'is_not', 'gt', 'lt', 'empty', 'not_empty', 'duplicate'],
  votes: ['is', 'is_not', 'gt', 'lt'],
  date: ['is', 'gt', 'lt', 'empty', 'not_empty', 'duplicate'],
  timestamp: ['gt', 'lt', 'empty', 'not_empty'],
  boolean: ['is'],
  fk: ['contains', 'not_contains', 'empty', 'not_empty'],
  link: ['contains', 'not_contains', 'empty', 'not_empty'],
  file: ['empty', 'not_empty'],
  email: ['contains', 'not_contains', 'is', 'is_not', 'empty', 'not_empty', 'duplicate'],
  url: ['contains', 'not_contains', 'is', 'is_not', 'empty', 'not_empty', 'duplicate'],
  person: ['is', 'is_not', 'empty', 'not_empty'],
  currency: ['is', 'is_not', 'gt', 'lt', 'empty', 'not_empty', 'duplicate'],
  formula: ['contains', 'not_contains', 'empty', 'not_empty'],
  created_by: ['contains', 'not_contains'], modified_by: ['contains', 'not_contains'],
  created_time: ['empty', 'not_empty'], modified_time: ['empty', 'not_empty'],
};
const NO_VALUE = new Set(['empty', 'not_empty', 'duplicate']);
const like = v => '%' + String(v).slice(0, 200).replace(/[\\%_]/g, m => '\\' + m) + '%';
function filterSql(cat, t, f, values) {
  const c = t.columns.find(x => x.name === f?.column);
  if (!c || !(FILTER_OPS[c.kind] || []).includes(f.op)) throw new UserError(`Cannot filter ${c?.label || f?.column} that way.`, 400);
  if (!NO_VALUE.has(f.op) && (f.value === '' || f.value === null || f.value === undefined)) return null;
  const col = colRef(cat, t, c);
  const p = v => { values.push(v); return `$${values.length}`; };
  // "Has duplicates": the same value (ignoring case and outer spaces) in another record of the table, as this person sees it.
  if (f.op === 'duplicate') {
    const norm = x => `lower(btrim(${x}::text))`, inner = c.live ? liveFormulaExpr(cat, t, c, 'd') : `d.${q(c.name)}`;
    return `(${col} IS NOT NULL AND ${norm(col)} <> '' AND ${norm(col)} IN (SELECT ${norm(inner)} FROM ${qt(t)} d WHERE ${inner} IS NOT NULL GROUP BY 1 HAVING count(*) > 1))`;
  }
  if (c.kind === 'link' || c.kind === 'fk') {
    let exists;
    if (c.kind === 'link') {
      const l = c.link, j = cat.tables[l.junction], target = cat.tables[l.target];
      exists = cond => `EXISTS (SELECT 1 FROM ${qt(j)} j JOIN ${qt(target)} x ON x.${q(target.idColumn)} = j.${q(l.otherColumn)} WHERE j.${q(l.selfColumn)} = r.${q(t.idColumn)}${cond ? ' AND ' + cond : ''})`;
    } else {
      const target = cat.tables[c.ref], refCol = t.fks.find(k => k.column === c.name).refColumn;
      exists = cond => `EXISTS (SELECT 1 FROM ${qt(target)} x WHERE x.${q(refCol)} = ${col}${cond ? ' AND ' + cond : ''})`;
    }
    const label = `x.${q(cat.tables[c.ref].displayColumn)}::text ILIKE `;
    if (f.op === 'empty') return `NOT ${exists('')}`;
    if (f.op === 'not_empty') return exists('');
    const cond = exists(label + p(like(f.value)));
    return f.op === 'contains' ? cond : `NOT ${cond}`;
  }
  if (c.kind === 'file') return f.op === 'empty' ? `(${col} IS NULL OR jsonb_array_length(${col}::jsonb) = 0)` : `jsonb_array_length(${col}::jsonb) > 0`;
  if (c.kind === 'multiple_select' || c.kind === 'people') {
    if (f.op === 'empty') return `coalesce(cardinality(${col}), 0) = 0`;
    if (f.op === 'not_empty') return `cardinality(${col}) > 0`;
    const has = `${p(c.kind === 'people' ? String(f.value).trim().toLowerCase() : String(f.value))} = ANY(coalesce(${col}, '{}'))`;
    return f.op === 'has' ? has : `NOT (${has})`;
  }
  const isText = ['text', 'long_text', 'single_select', 'email', 'url', 'person'].includes(c.kind);
  switch (f.op) {
    case 'empty': return isText ? `(${col} IS NULL OR ${col} = '')` : `${col} IS NULL`;
    case 'not_empty': return isText ? `(${col} IS NOT NULL AND ${col} <> '')` : `${col} IS NOT NULL`;
    case 'contains': return `${col}::text ILIKE ${p(like(f.value))}`;
    case 'not_contains': return `coalesce(${col}::text, '') NOT ILIKE ${p(like(f.value))}`;
  }
  const v = c.kind === 'boolean' ? (f.value === true || f.value === 'true') : param(c.kind === 'votes' ? { ...c, kind: 'number' } : c, f.value);
  const op = { is: '=', is_not: 'IS DISTINCT FROM', gt: '>', lt: '<' }[f.op];
  return `${col} ${op} ${p(v)}::${c.kind === 'votes' ? 'numeric' : c.sqlType}`;
}

// The WHERE for a search and a list of filters (shared by the records themselves and their summaries).
function whereOf(cat, t, { search = '', filters = [], match = 'and' } = {}) {
  const values = [];
  const where = [];
  if (search) {
    values.push(like(search));
    const cols = t.columns.filter(c => SEARCHABLE.has(c.kind) && !c.hidden);
    if (cols.length) where.push('(' + cols.map(c => c.kind === 'multiple_select' || c.kind === 'people' ? `array_to_string(r.${q(c.name)}, ' ') ILIKE $1` : `${colRef(cat, t, c)}::text ILIKE $1`).join(' OR ') + ')');
  }
  // A filter is a condition, or a group of conditions with its own and/or (one level: "A and (B or C)").
  let budget = 30;
  const one = f => (budget-- > 0 ? filterSql(cat, t, f, values) : null);
  const conds = (Array.isArray(filters) ? filters : []).map(f => {
    if (!Array.isArray(f?.filters)) return one(f);
    const inner = f.filters.map(g => { if (Array.isArray(g?.filters)) throw new UserError('Filter groups can’t hold other groups.', 400); return one(g); }).filter(Boolean);
    return inner.length ? '(' + inner.join(f.match === 'or' ? ' OR ' : ' AND ') + ')' : null;
  }).filter(Boolean);
  if (conds.length) where.push('(' + conds.join(match === 'or' ? ' OR ' : ' AND ') + ')');
  return { where, values };
}
export async function listRows(db, cat, t, { search = '', sort = [], filters = [], match = 'and', offset = 0, limit = 2000 } = {}) {
  const { where, values } = whereOf(cat, t, { search, filters, match });
  const sorts = (Array.isArray(sort) ? sort : []).filter(s => t.columns.find(c => c.name === s?.column && SORTABLE.has(c.kind))).slice(0, 5);
  const parts = sorts.map(s => `${colRef(cat, t, t.columns.find(c => c.name === s.column))} ${s.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`);
  // With no sort chosen, the order people dragged the records into (src/votes.mjs), if they ever did.
  if (!sorts.length && t.idColumn && (await db.query('SELECT 1 FROM tabella.row_order WHERE schema_name = $1 AND table_name = $2 LIMIT 1', [t.schema, t.name])).rowCount)
    parts.push(`(SELECT o.position FROM tabella.row_order o WHERE o.schema_name = ${lit(t.schema)} AND o.table_name = ${lit(t.name)} AND o.row_id = r.${q(t.idColumn)}::text) ASC NULLS LAST`);
  if (!sorts.length && t.sortColumn) parts.push(`r.${q(t.sortColumn)} ASC NULLS LAST`);
  if (t.idColumn && !sorts.some(s => s.column === t.idColumn)) parts.push(`r.${q(t.idColumn)}`);
  const order = parts.length ? ' ORDER BY ' + parts.join(', ') : '';
  const size = Math.min(Math.max(1, Math.trunc(Number(limit)) || 2000), PAGE_MAX), from = Math.max(0, Math.trunc(Number(offset)) || 0);
  const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const sql = `SELECT ${selectList(cat, t)} FROM ${qt(t)} r${whereSql}${order} LIMIT ${size + 1} OFFSET ${from}`;
  const rows = (await db.query(sql, values)).rows;
  // Counts only on the first page: the whole table, and how many match the search and filters.
  let total, matching;
  if (from === 0) {
    total = (await db.query(`SELECT count(*)::int AS n FROM ${qt(t)}`)).rows[0].n;
    matching = whereSql ? (await db.query(`SELECT count(*)::int AS n FROM ${qt(t)} r${whereSql}`, values)).rows[0].n : total;
  }
  return { rows: rows.slice(0, size), next: rows.length > size ? from + size : null, total, matching };
}

export async function getRow(db, cat, t, id) {
  if (!t.idColumn) throw new UserError('This table has no single-column primary key.', 400);
  const idCol = t.columns.find(c => c.name === t.idColumn);
  return (await db.query(`SELECT ${selectList(cat, t)} FROM ${qt(t)} r WHERE r.${q(t.idColumn)} = $1::${idCol.sqlType}`, [String(id)])).rows[0] || null;
}

// Turns a browser value into a parameter for `$n::<column type>`; refuses anything that would need a guess.
export function param(c, v) {
  if (v === null || v === undefined || (v === '' && !['text', 'long_text', 'single_select', 'email', 'url'].includes(c.kind))) {
    if (c.notNull) throw new UserError(`${c.label} is required.`);
    return null;
  }
  switch (c.kind) {
    case 'text': case 'long_text': case 'single_select':
      if (typeof v !== 'string') throw new UserError(`${c.label}: text expected.`);
      if (v.length > 100000) throw new UserError(`${c.label} is too long.`);
      return v;
    case 'email':
      if (typeof v !== 'string') throw new UserError(`${c.label}: text expected.`);
      if (v !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) throw new UserError(`${c.label}: enter an email address like name@example.com.`);
      return v.trim();
    case 'person': // stored as the person's email address, like "created by"
      if (typeof v !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) throw new UserError(`${c.label}: choose a person (their email address).`);
      return v.trim().toLowerCase();
    case 'url':
      if (typeof v !== 'string') throw new UserError(`${c.label}: text expected.`);
      if (v !== '' && !/^https?:\/\/[^\s]+\.[^\s]+/i.test(v.trim())) throw new UserError(`${c.label}: enter a web address starting with http:// or https://.`);
      return v.trim();
    case 'currency':
    case 'number': {
      const s = String(v).trim();
      if (!/^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) throw new UserError(`${c.label}: enter a number.`);
      return s;
    }
    case 'fk': if (!/^-?\d+$/.test(String(v))) throw new UserError(`${c.label}: choose a linked record.`); return String(v);
    case 'boolean': if (typeof v !== 'boolean') throw new UserError(`${c.label}: true or false expected.`); return v;
    case 'date': if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new UserError(`${c.label}: use a date like 2026-11-20.`); return String(v);
    case 'timestamp': if (typeof v !== 'string' || Number.isNaN(Date.parse(v.replace(' ', 'T')))) throw new UserError(`${c.label}: enter a date and time.`); return v;
    case 'people': { // email addresses, like a person field, without repeats
      if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.trim()))) throw new UserError(`${c.label}: choose people (their email addresses).`);
      if (v.length > 50) throw new UserError(`${c.label}: 50 people at most.`);
      return [...new Set(v.map(x => x.trim().toLowerCase()))];
    }
    case 'multiple_select':
      if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new UserError(`${c.label}: a list of labels expected.`);
      return v;
    default: throw new UserError(`${c.label} cannot be edited here.`);
  }
}

// Optimistic concurrency without a version column: the update only applies if each changed column still holds
// the value the editor saw. That also catches changes made by direct SQL or another app, not just Tabella.
export async function updateRow(db, cat, t, id, changes, expected = {}) {
  if (t.readOnlyReason) throw new UserError(t.readOnlyReason, 403);
  const names = Object.keys(changes || {});
  if (!names.length) throw new UserError('Nothing to save.');
  const values = [], sets = [], checks = [];
  for (const name of names) {
    const c = t.columns.find(x => x.name === name);
    if (!c || !c.editable) throw new UserError(`${c?.label || name} cannot be edited here. Nothing was saved.`);
    values.push(param(c, changes[name]));
    sets.push(`${q(c.name)} = $${values.length}::${c.sqlType}`);
    if (Object.hasOwn(expected, name)) {
      const ev = expected[name];
      values.push(ev === null || ev === undefined ? null : c.kind === 'boolean' ? ev : Array.isArray(ev) ? ev : String(ev));
      checks.push(`${q(c.name)} IS NOT DISTINCT FROM $${values.length}::${c.sqlType}`);
    }
  }
  const idCol = t.columns.find(c => c.name === t.idColumn);
  values.push(String(id));
  const sql = `UPDATE ${qt(t)} SET ${sets.join(', ')} WHERE ${q(t.idColumn)} = $${values.length}::${idCol.sqlType}${checks.map(x => ' AND ' + x).join('')} RETURNING ${q(t.idColumn)}`;
  const res = await db.query(sql, values);
  if (!res.rowCount) {
    const current = await getRow(db, cat, t, id);
    if (!current) throw new UserError('This record no longer exists. It may have been deleted elsewhere.', 404);
    throw new UserError('This record changed elsewhere since you opened it. Your edit was not saved.', 409, { current });
  }
  return getRow(db, cat, t, id);
}

export function pgMessage(e) {
  if (e instanceof UserError) return e.message;
  if (e.code === '42501') return 'Your database role is not allowed to make this change. Nothing was saved.';
  if (e.code === '25006') return 'This API key is read-only. Nothing was changed.';
  if (e.code === '23505') return 'That value must be unique and is already used. Nothing was saved.';
  if (e.code === '23503') return 'That linked record does not exist (or is still referenced). Nothing was saved.';
  if (e.code === '23502') return 'A required value is missing. Nothing was saved.';
  if (e.code === '23514') return 'PostgreSQL rejected the value (check constraint). Nothing was saved.';
  if (e.code?.startsWith('22')) return 'PostgreSQL could not store that value in this column: ' + e.message + '. Nothing was saved.';
  if (e.code === '2BP01') return 'Something else depends on this (' + (e.detail || '').split('\n')[0].replace(/^\w+ /, '').slice(0, 120) + '). Change or remove that first; nothing was changed.';
  if (e.code === '55P03' || e.code === '57014') return 'The record is busy (locked or timed out). Nothing was saved; try again.';
  return null;
}

// ---- inserts, deletes and links ----------------------------------------------------------------
// Values that PostgreSQL won't fill in itself and the user didn't give are generated the conventional way:
// an integer key with no default gets max+1, and the table's sort column (row order) gets max+1 so new rows land last.
// Tabella's own inserts into one table are serialized with a transaction-scoped advisory lock; the primary key still
// guards against any other writer.
async function tx(pool, fn) {
  // Inside a request the caller already holds a client in a transaction (as the account's role): use a savepoint.
  if (typeof pool.release === 'function') {
    await pool.query('SAVEPOINT tabella_tx');
    try { const r = await fn(pool); await pool.query('RELEASE SAVEPOINT tabella_tx'); return r; }
    catch (e) { await pool.query('ROLLBACK TO SAVEPOINT tabella_tx').catch(() => {}); throw e; }
  }
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}
const lockFor = (c, t) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [t.key]);
const NUMERIC = /^(smallint|integer|bigint|numeric|real|double precision)/;

export async function insertRow(pool, cat, t, values = {}) {
  if (t.readOnlyReason || !t.can_insert) throw new UserError(t.readOnlyReason || 'Your database role cannot add records to this table.', 403);
  return tx(pool, async c => {
    await lockFor(c, t);
    const names = [], params = [], exprs = [];
    for (const [name, v] of Object.entries(values)) {
      const col = t.columns.find(x => x.name === name);
      if (!col || col.kind === 'link' || !col.canInsert || col.generated || !col.editable) throw new UserError(`${col?.label || name} cannot be set here. Nothing was saved.`);
      if (v === undefined) continue;
      params.push(param(col, v));
      names.push(col.name); exprs.push(`$${params.length}::${col.sqlType}`);
    }
    for (const col of t.columns) {
      if (col.kind === 'link' || names.includes(col.name) || !col.notNull || col.hasDefault || col.identity || col.generated) continue;
      if ((col.name === t.idColumn || col.name === t.sortColumn) && NUMERIC.test(col.sqlType)) {
        names.push(col.name); exprs.push(`(SELECT coalesce(max(${q(col.name)}), 0) + 1 FROM ${qt(t)})`);
      } else throw new UserError(`${col.label} is required.`);
    }
    const sql = names.length ? `INSERT INTO ${qt(t)} (${names.map(q).join(', ')}) VALUES (${exprs.join(', ')}) RETURNING ${q(t.idColumn)} AS id`
      : `INSERT INTO ${qt(t)} DEFAULT VALUES RETURNING ${q(t.idColumn)} AS id`;
    const id = (await c.query(sql, params)).rows[0].id;
    return getRow(c, cat, t, id);
  });
}

// Removing a record also removes its links (junction rows), as a spreadsheet-database user expects.
// Any other table that still points at it makes PostgreSQL refuse, and nothing is removed.
export async function deleteRow(pool, cat, t, id) {
  if (t.readOnlyReason || !t.can_delete) throw new UserError(t.readOnlyReason || 'Your database role cannot delete records in this table.', 403);
  const idCol = t.columns.find(c => c.name === t.idColumn);
  return tx(pool, async c => {
    let links = 0;
    for (const l of t.links) {
      const j = cat.tables[l.junction];
      links += (await c.query(`DELETE FROM ${qt(j)} WHERE ${q(l.selfColumn)} = $1::${idCol.sqlType}`, [String(id)])).rowCount;
    }
    const res = await c.query(`DELETE FROM ${qt(t)} WHERE ${q(t.idColumn)} = $1::${idCol.sqlType}`, [String(id)]);
    if (!res.rowCount) throw new UserError('This record no longer exists. It may have been deleted elsewhere.', 404);
    return { deleted: true, linksRemoved: links };
  });
}

function linkOf(t, name) {
  const l = t.links.find(x => x.name === name);
  if (!l) throw new UserError('Unknown link field.', 404);
  if (t.readOnlyReason || !l.canEdit) throw new UserError('Your database role cannot change these links.', 403);
  return l;
}
// A new link goes at the end of both records' lists: every required numeric column named after one side
// (painting_position, painting_link_order, ...) gets that side's max+1.
export async function addLink(pool, cat, t, id, name, targetId) {
  const l = linkOf(t, name), j = cat.tables[l.junction];
  const selfType = j.columns.find(c => c.name === l.selfColumn).sqlType, otherType = j.columns.find(c => c.name === l.otherColumn).sqlType;
  return tx(pool, async c => {
    await lockFor(c, j);
    const names = [q(l.selfColumn), q(l.otherColumn)], exprs = [`$1::${selfType}`, `$2::${otherType}`];
    for (const col of j.columns) {
      if ([l.selfColumn, l.otherColumn].includes(col.name) || !col.notNull || col.hasDefault || col.identity || col.generated) continue;
      const side = [l.selfColumn, l.otherColumn].find(s => col.name.startsWith(s.replace(/_id$/, '') + '_'));
      if (!side || !NUMERIC.test(col.sqlType)) throw new UserError(`Cannot add a link: ${j.label}.${col.name} needs a value Tabella can't choose.`);
      const p = side === l.selfColumn ? '$1' : '$2', type = side === l.selfColumn ? selfType : otherType;
      names.push(q(col.name)); exprs.push(`(SELECT coalesce(max(${q(col.name)}), 0) + 1 FROM ${qt(j)} WHERE ${q(side)} = ${p}::${type})`);
    }
    try {
      await c.query(`INSERT INTO ${qt(j)} (${names.join(', ')}) VALUES (${exprs.join(', ')})`, [String(id), String(targetId)]);
    } catch (e) {
      if (e.code === '23505' && e.constraint?.endsWith('_pkey')) throw new UserError('Those records are already linked.', 409);
      throw e;
    }
    return getRow(c, cat, t, id);
  });
}
export async function removeLink(pool, cat, t, id, name, targetId) {
  const l = linkOf(t, name), j = cat.tables[l.junction];
  const selfType = j.columns.find(c => c.name === l.selfColumn).sqlType, otherType = j.columns.find(c => c.name === l.otherColumn).sqlType;
  return tx(pool, async c => {
    await c.query(`DELETE FROM ${qt(j)} WHERE ${q(l.selfColumn)} = $1::${selfType} AND ${q(l.otherColumn)} = $2::${otherType}`, [String(id), String(targetId)]);
    return getRow(c, cat, t, id);
  });
}

// Small lookup for pickers: id + display label, filtered by text, capped.
export async function pickerOptions(db, t, search = '') {
  const values = [];
  let where = '';
  if (search) { values.push('%' + String(search).slice(0, 200).replace(/[\\%_]/g, m => '\\' + m) + '%'); where = ` WHERE ${q(t.displayColumn)}::text ILIKE $1`; }
  return (await db.query(`SELECT ${q(t.idColumn)} AS id, ${q(t.displayColumn)}::text AS label FROM ${qt(t)}${where} ORDER BY ${q(t.displayColumn)} NULLS LAST, ${q(t.idColumn)} LIMIT 50`, values)).rows;
}

// Create or update by matching fields: the record whose <match> fields equal the ones given is updated; if there is
// none it is created; if several match, nothing is done (409), so a sync can't quietly pick the wrong one.
export async function upsertRow(db, cat, t, match, fields) {
  if (!Array.isArray(match) || !match.length || match.some(m => typeof m !== 'string')) throw new UserError('Give "match": a list of field names that identify the record, like ["email"].', 400);
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new UserError('Give the fields as an object of field names and values.', 400);
  for (const m of match) if (fields[m] === undefined || fields[m] === null || fields[m] === '') throw new UserError(`The match field “${m}” has no value.`, 400);
  const found = await listRows(db, cat, t, { filters: match.map(m => ({ column: m, op: 'is', value: fields[m] })), limit: 2 });
  if (found.rows.length > 1) throw new UserError(`More than one record has ${match.map(m => `${m} = ${fields[m]}`).join(' and ')}; nothing was changed.`, 409);
  if (!found.rows.length) return { action: 'created', row: await insertRow(db, cat, t, fields) };
  const row = found.rows[0], changes = Object.fromEntries(Object.entries(fields).filter(([k, v]) => !match.includes(k) && JSON.stringify(row[k] ?? null) !== JSON.stringify(v ?? null) && String(row[k] ?? '') !== String(v ?? '')));
  if (!Object.keys(changes).length) return { action: 'unchanged', row };
  return { action: 'updated', row: await updateRow(db, cat, t, row[t.idColumn], changes) };
}

// Summaries for the bar under the grid: one aggregate per chosen field, over every record that matches the search
// and filters (not just the page on screen). calcs: { field: 'sum' | 'avg' | 'min' | 'max' | 'count' | 'empty' | 'unique' | 'checked' }.
const SUM_NUMERIC = new Set(['votes', 'number', 'currency', 'count', 'autonumber', 'rollup', 'formula']);
const DATEY = new Set(['date', 'timestamp', 'created_time', 'modified_time']);
export async function summarize(db, cat, t, { search = '', filters = [], match = 'and' } = {}, calcs = {}) {
  const { where, values } = whereOf(cat, t, { search, filters, match });
  const parts = [], names = [];
  for (const [name, fn] of Object.entries(calcs || {}).slice(0, 40)) {
    const c = t.columns.find(x => x.name === name && !x.hidden);
    if (!c || ['button', 'link', 'file', 'lookup'].includes(c.kind)) continue;
    const e = ['rollup', 'count'].includes(c.kind) ? calcExpr(cat, t, c) : colRef(cat, t, c);
    const texty = ['text', 'long_text', 'single_select', 'email', 'url', 'person'].includes(c.kind), arr = ['multiple_select', 'people'].includes(c.kind);
    const filled = arr ? `coalesce(cardinality(${e}), 0) > 0` : texty ? `(${e} IS NOT NULL AND ${e} <> '')` : `${e} IS NOT NULL`;
    let sql = null;
    if (fn === 'count') sql = `(count(*) FILTER (WHERE ${filled}))::int`;
    else if (fn === 'empty') sql = `(count(*) FILTER (WHERE NOT (${filled})))::int`;
    else if (fn === 'unique') sql = `(count(DISTINCT ${arr ? `array_to_string(${e}, ',')` : e}) FILTER (WHERE ${filled}))::int`;
    else if (fn === 'checked' && c.kind === 'boolean') sql = `(count(*) FILTER (WHERE ${e} IS TRUE))::int`;
    else if (['sum', 'avg'].includes(fn) && SUM_NUMERIC.has(c.kind)) sql = `${fn}((${e})::numeric)`;
    else if (['min', 'max'].includes(fn) && SUM_NUMERIC.has(c.kind)) sql = `${fn}((${e})::numeric)`;
    else if (['min', 'max'].includes(fn) && DATEY.has(c.kind)) sql = `${fn}(${e})::text`;
    if (sql) { parts.push(`${sql} AS ${q('s' + parts.length)}`); names.push(name); }
  }
  if (!parts.length) return {};
  const row = (await db.query(`SELECT ${parts.join(', ')} FROM ${qt(t)} r${where.length ? ' WHERE ' + where.join(' AND ') : ''}`, values)).rows[0];
  return Object.fromEntries(names.map((n, i) => [n, row['s' + i] == null ? null : typeof row['s' + i] === 'bigint' ? Number(row['s' + i]) : row['s' + i]]));
}
