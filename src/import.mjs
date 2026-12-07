// SPDX-License-Identifier: AGPL-3.0-or-later
// CSV import: parse (csv-parse), suggest a field type per column from every value, then create an ordinary table
// in a workspace and load the rows in one transaction (source 'import' in history). A value that doesn't fit the
// chosen type stops the import with its row number, and the half-made table is removed, so nothing partial is left.
import { parse } from 'csv-parse/sync';
import { createTable, addField, renameLabel, deleteTable, FIELD_TYPES } from './build.mjs';
import { q, qt } from './catalog.mjs';
import { param, UserError, pgMessage } from './data.mjs';

export const MAX_ROWS = 100000;
const BOOL = /^(true|false|yes|no|y|n)$/i;
const NUM = /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
const CUR = /^-?\$\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const US = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_RE = /^https?:\/\/\S+\.\S+$/i;

export function parseCsv(text) {
  const records = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: false });
  if (records.length < 1) throw Object.assign(new Error('That file is empty.'), { status: 422 });
  const [header, ...rows] = records;
  if (rows.length > MAX_ROWS) throw Object.assign(new Error(`That file has ${rows.length.toLocaleString()} rows; the limit is ${MAX_ROWS.toLocaleString()}.`), { status: 413 });
  const width = Math.max(header.length, ...rows.slice(0, 1000).map(r => r.length));
  const headers = Array.from({ length: width }, (_, i) => String(header[i] ?? '').trim() || `Column ${i + 1}`);
  return { headers, rows: rows.map(r => Array.from({ length: width }, (_, i) => r[i] ?? '')) };
}

export function suggestType(values) {
  const v = values.map(x => String(x).trim()).filter(x => x !== '');
  if (!v.length) return 'text';
  if (v.every(x => BOOL.test(x))) return 'checkbox';
  if (v.every(x => NUM.test(x))) return 'number';
  if (v.every(x => CUR.test(x))) return 'currency';
  if (v.every(x => ISO.test(x) || US.test(x))) return 'date';
  if (v.every(x => EMAIL.test(x))) return 'email';
  if (v.every(x => URL_RE.test(x))) return 'url';
  if (v.some(x => x.length > 200 || /\n/.test(x))) return 'long_text';
  const distinct = new Set(v);
  if (v.length >= 4 && distinct.size <= Math.min(25, Math.ceil(v.length / 2)) && [...distinct].every(x => x.length <= 40)) return 'single_select';
  return 'text';
}

// One CSV cell to a value PostgreSQL accepts for the chosen type, or an error naming what was wrong.
function convert(type, raw) {
  const s = String(raw ?? '').trim();
  if (s === '') return null;
  switch (type) {
    case 'number': if (!NUM.test(s)) throw new Error(`“${s}” isn’t a number`); return s.replace(/,/g, '');
    case 'currency': { const t = s.replace(/[$\s]/g, ''); if (!NUM.test(t)) throw new Error(`“${s}” isn’t an amount`); return t.replace(/,/g, ''); }
    case 'checkbox': if (!BOOL.test(s) && !/^[01]$/.test(s)) throw new Error(`“${s}” isn’t yes/no`); return /^(true|yes|y|1)$/i.test(s);
    case 'date': {
      if (ISO.test(s)) return s;
      const m = s.match(US); if (!m) throw new Error(`“${s}” isn’t a date`);
      const y = m[3].length === 2 ? (Number(m[3]) > 50 ? '19' : '20') + m[3] : m[3];
      return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    }
    case 'email': if (!EMAIL.test(s)) throw new Error(`“${s}” isn’t an email address`); return s;
    case 'url': if (!URL_RE.test(s)) throw new Error(`“${s}” isn’t a web address`); return s;
    case 'multiple_select': return s.split(/\s*[,;]\s*/).filter(Boolean);
    default: return String(raw);
  }
}
const SQL = { number: 'numeric', currency: 'numeric(14,2)', checkbox: 'boolean', date: 'date', multiple_select: 'text[]' };
const IMPORTABLE = ['text', 'long_text', 'number', 'currency', 'checkbox', 'date', 'email', 'url', 'single_select', 'multiple_select'];
export const importTypes = () => IMPORTABLE.map(type => ({ type, label: FIELD_TYPES[type].label }));

export async function runImport(adminPool, { schema, label, columns, parsed, actor }) {
  const cols = columns.filter(c => c.include !== false);
  if (!cols.length) throw Object.assign(new Error('Choose at least one column to import.'), { status: 422 });
  for (const c of cols) if (!IMPORTABLE.includes(c.type)) throw Object.assign(new Error(`Unknown field type for “${c.label}”.`), { status: 422 });
  // Check every value before creating anything.
  for (const c of cols) parsed.rows.forEach((r, i) => { try { convert(c.type, r[c.index]); } catch (e) { throw Object.assign(new Error(`Row ${i + 2}, “${c.label}”: ${e.message}. Choose another type for that column, or fix the file.`), { status: 422 }); } });

  const made = await createTable(adminPool, { schema, label });
  const t = { schema, name: made.table, label, relkind: 'r', made: true, idColumn: 'id', displayColumn: 'name', columns: [{ name: 'id', label: 'ID', kind: 'number' }, { name: 'name', label: 'Name', kind: 'text' }] };
  try {
    // The first text column becomes the table's primary field (Name); the rest become new fields.
    const primary = cols.find(c => ['text', 'long_text', 'email', 'url', 'single_select'].includes(c.type));
    const target = new Map();
    if (primary) { await renameLabel(adminPool, { schema, table: t.name, column: 'name', label: primary.label }); target.set(primary, 'name'); t.columns[1].label = primary.label; }
    for (const c of cols.filter(c => c !== primary)) {
      const options = ['single_select', 'multiple_select'].includes(c.type) ? [...new Set(parsed.rows.flatMap(r => { const v = convert(c.type, r[c.index]); return v == null ? [] : Array.isArray(v) ? v : [v]; }))].slice(0, 100) : [];
      const { column } = await addField(adminPool, { t, label: c.label, type: c.type, options });
      t.columns.push({ name: column, label: c.label, kind: c.type });
      target.set(c, column);
    }
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', 'import', true)", [actor || 'import']);
      const order = [...target.entries()];
      for (let start = 0; start < parsed.rows.length; start += 500) {
        const batch = parsed.rows.slice(start, start + 500), params = [];
        const tuples = batch.map(r => `(${order.map(([c]) => { params.push(convert(c.type, r[c.index])); return `$${params.length}::${SQL[c.type] || 'text'}`; }).join(', ')})`);
        await client.query(`INSERT INTO ${q(schema)}.${q(t.name)} (${order.map(([, col]) => q(col)).join(', ')}) VALUES ${tuples.join(', ')}`, params);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
    return { key: `${schema}.${t.name}`, rows: parsed.rows.length, fields: cols.length };
  } catch (e) {
    await deleteTable(adminPool, { t: { ...t, key: `${schema}.${t.name}` }, cat: { tables: {} } }).catch(() => {});
    throw e;
  }
}

// ---- into a table that already exists: each CSV column goes to the field it was matched with ----
// Runs on the person's own connection (their transaction and role), so PostgreSQL applies their rights and the
// table's rules; one bad value stops everything, named by its row. With `match`, a row whose match field equals an
// existing record's (ignoring case and outer spaces) updates that record; the others are added.
const KIND_TYPE = { number: 'number', currency: 'currency', boolean: 'checkbox', date: 'date', email: 'email', url: 'url', multiple_select: 'multiple_select', people: 'multiple_select' };
export async function importInto(db, cat, t, { parsed, map, match }) {
  const fail = (m, status = 422) => new UserError(m, status);
  if (t.readOnlyReason || !t.can_insert) throw fail(t.readOnlyReason || 'Your database role cannot add records to this table.', 403);
  const cols = (Array.isArray(map) ? map : []).filter(m => m && m.field && Number.isInteger(m.index) && m.index >= 0 && m.index < parsed.headers.length)
    .map(m => ({ index: m.index, c: t.columns.find(x => x.name === m.field) }));
  if (!cols.length) throw fail('Match at least one column of the file to a field.');
  if (cols.some(x => !x.c || (!x.c.editable && x.c.kind !== 'fk'))) throw fail('One of the chosen fields can’t be filled in (it is kept by PostgreSQL, computed, or not yours to change).');
  if (new Set(cols.map(x => x.c.name)).size !== cols.length) throw fail('Two columns of the file are matched to the same field.');
  const key = match ? cols.find(x => x.c.name === match) : null;
  if (match && !key) throw fail('The field to match records on must be one of the matched columns.');
  // Every value is checked before anything is written.
  const rows = parsed.rows.map((r, i) => cols.map(({ index, c }) => {
    try { return param(c, convert(KIND_TYPE[c.kind] || 'text', r[index])); }
    catch (e) { throw fail(`Row ${i + 2}, “${c.label}”: ${String(e.message).replace(new RegExp('^' + c.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':? ?'), '')}. Nothing was imported.`); }
  }));
  const names = cols.map(x => q(x.c.name)), cast = cols.map(x => x.c.sqlType);
  let existing = new Map();
  if (key) {
    const norm = v => String(v ?? '').trim().toLowerCase(), at = cols.indexOf(key), seen = new Set();
    for (const [i, r] of rows.entries()) { const k = norm(r[at]); if (!k) throw fail(`Row ${i + 2} has no ${key.c.label}, which records are matched on. Nothing was imported.`); if (seen.has(k)) throw fail(`“${r[at]}” appears more than once in the file’s ${key.c.label}. Nothing was imported.`); seen.add(k); }
    for (const e of (await db.query(`SELECT ${q(t.idColumn)}::text AS id, lower(btrim(${q(key.c.name)}::text)) AS k FROM ${qt(t)} WHERE ${q(key.c.name)} IS NOT NULL`)).rows) {
      if (existing.has(e.k) && seen.has(e.k)) throw fail(`More than one record already has ${key.c.label} “${e.k}”, so the file’s row can’t be matched to one. Nothing was imported.`, 409);
      existing.set(e.k, e.id);
    }
    existing = new Map([...existing].filter(([k]) => seen.has(k)));
    rows.forEach(r => { r.match = existing.get(norm(r[at])); });
  }
  const fresh = rows.filter(r => !r.match), old = rows.filter(r => r.match);
  try {
    for (let start = 0; start < fresh.length; start += 500) {
      const params = [], tuples = fresh.slice(start, start + 500).map(r => `(${r.map((v, i) => { params.push(v); return `$${params.length}::${cast[i]}`; }).join(', ')})`);
      await db.query(`INSERT INTO ${qt(t)} (${names.join(', ')}) VALUES ${tuples.join(', ')}`, params);
    }
    const sets = cols.map((x, i) => ({ x, i })).filter(({ x }) => x !== key);
    if (old.length && sets.length) {
      if (!t.can_update) throw fail('Your database role cannot change records in this table.', 403);
      const idType = t.columns.find(c => c.name === t.idColumn).sqlType;
      for (const r of old) await db.query(`UPDATE ${qt(t)} SET ${sets.map(({ x, i }, n) => `${q(x.c.name)} = $${n + 1}::${cast[i]}`).join(', ')} WHERE ${q(t.idColumn)} = $${sets.length + 1}::${idType}`, [...sets.map(({ i }) => r[i]), r.match]);
    }
  } catch (e) { if (e instanceof UserError) throw e; const m = pgMessage(e); if (m) throw fail(m.replace(/ ?Nothing was saved\.$/, '') + ' Nothing was imported.', e.code === '42501' ? 403 : 422); throw e; }
  return { key: t.key, rows: rows.length, created: fresh.length, updated: old.length };
}
