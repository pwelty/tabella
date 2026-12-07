// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct importers: read a base from Baserow, Airtable or NocoDB over its API and rebuild it as a Tabella workspace of
// ordinary PostgreSQL tables: fields with their types and select options, links as junction tables, attachments
// downloaded into local storage. Readers get a token for one run; saved connections keep it encrypted (src/connections.mjs).
//
// Each adapter returns a neutral description:
//   { name, tables: [{ key, name, primary, fields: [{ key, name, type, options?, linkTo?, inverse? }], rows: [{ key, values: { fieldKey: value } }] }] }
// with values already in Tabella shapes: text, number strings, booleans, YYYY-MM-DD, arrays of labels,
// link arrays of row keys, and attachment arrays of { url, name, mime, size }.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createWorkspace, createTable, addField, renameLabel, deleteWorkspace } from './build.mjs';
import { q } from './catalog.mjs';
import { safeFetch } from './outbound.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, headers, { tries = 4 } = {}) {
  for (let i = 1; ; i++) {
    const res = await safeFetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (res.status === 429 && i < tries) { await sleep(1000 * i); continue; }
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('The token was refused. Check it has read access to this base.'), { status: 422 });
    if (res.status === 404) throw Object.assign(new Error('Not found. Check the address and the base or database id.'), { status: 422 });
    if (!res.ok) throw Object.assign(new Error(`The source answered ${res.status}.`), { status: 502 });
    return res.json();
  }
}
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
const num = v => v == null || v === '' ? null : String(v);

// ---- Baserow --------------------------------------------------------------------------------------------
// Database token (Settings → Database tokens, read access). Endpoints: /api/database/tables/all-tables/,
// /api/database/fields/table/{id}/, /api/database/rows/table/{id}/?page=N&size=200.
export async function readBaserow({ url, token, databaseId }) {
  const base = String(url || '').replace(/\/+$/, ''), h = { Authorization: `Token ${token}` };
  const tables = (await getJson(`${base}/api/database/tables/all-tables/`, h)).filter(t => !databaseId || String(t.database_id) === String(databaseId));
  if (!tables.length) throw Object.assign(new Error('No tables found for that database.'), { status: 422 });
  const out = { name: tables[0].database_name || 'Baserow import', tables: [] };
  const map = { text: 'text', long_text: 'long_text', number: 'number', boolean: 'checkbox', date: 'date', single_select: 'single_select', multiple_select: 'multiple_select', email: 'email', url: 'url', link_row: 'link', file: 'attachment', phone_number: 'text', rating: 'number', autonumber: 'number', count: 'number' };
  for (const t of tables) {
    const fields = await getJson(`${base}/api/database/fields/table/${t.id}/`, h);
    const tf = { key: String(t.id), name: t.name, primary: null, fields: [], rows: [] };
    for (const f of fields) {
      const type = map[f.type] || (f.type === 'created_on' || f.type === 'last_modified' ? 'date' : 'text'); // formulas, lookups etc. come over as their current text
      if (f.primary) tf.primary = String(f.id);
      tf.fields.push({ key: String(f.id), name: f.name, type, options: (f.select_options || []).map(o => ({ value: o.value, color: o.color })), linkTo: f.link_row_table_id ? String(f.link_row_table_id) : undefined, inverse: f.link_row_related_field_id ? String(f.link_row_related_field_id) : undefined, source: f.type });
    }
    for (let page = 1; ; page++) {
      const r = await getJson(`${base}/api/database/rows/table/${t.id}/?page=${page}&size=200`, h);
      for (const row of r.results) {
        const values = {};
        for (const f of tf.fields) {
          const v = row[`field_${f.key}`];
          values[f.key] = f.type === 'link' ? (v || []).map(x => String(x.id))
            : f.type === 'attachment' ? (v || []).map(x => ({ url: x.url, name: x.visible_name || x.name, mime: x.mime_type, size: x.size }))
            : f.type === 'single_select' ? v?.value ?? null
            : f.type === 'multiple_select' ? (v || []).map(x => x.value)
            : f.type === 'number' ? num(v) : f.type === 'checkbox' ? !!v : f.type === 'date' ? day(v)
            : v == null ? null : typeof v === 'object' ? (Array.isArray(v) ? v.map(x => x?.value ?? x).join(', ') : v.value ?? JSON.stringify(v)) : String(v);
        }
        tf.rows.push({ key: String(row.id), values });
      }
      if (!r.next) break;
    }
    out.tables.push(tf);
  }
  return out;
}

// ---- Airtable -------------------------------------------------------------------------------------------
// Personal access token with data.records:read and schema.bases:read on the base. Endpoints:
// /v0/meta/bases/{baseId}/tables and /v0/{baseId}/{tableId}?returnFieldsByFieldId=true&pageSize=100&offset=…
export async function readAirtable({ token, baseId, apiBase = 'https://api.airtable.com' }) {
  const h = { Authorization: `Bearer ${token}` };
  const meta = await getJson(`${apiBase}/v0/meta/bases/${encodeURIComponent(baseId)}/tables`, h);
  const map = { singleLineText: 'text', multilineText: 'long_text', richText: 'long_text', email: 'email', url: 'url', phoneNumber: 'text', number: 'number', percent: 'number', rating: 'number', duration: 'number', autoNumber: 'number', count: 'number', currency: 'currency', checkbox: 'checkbox', date: 'date', dateTime: 'date', createdTime: 'date', lastModifiedTime: 'date', singleSelect: 'single_select', multipleSelects: 'multiple_select', multipleRecordLinks: 'link', multipleAttachments: 'attachment' };
  const out = { name: 'Airtable import', tables: [] };
  for (const t of meta.tables) {
    const tf = { key: t.id, name: t.name, primary: t.primaryFieldId, fields: [], rows: [] };
    for (const f of t.fields) tf.fields.push({ key: f.id, name: f.name, type: map[f.type] || 'text', options: (f.options?.choices || []).map(c => ({ value: c.name, color: (c.color || '').replace(/Light\d|Dark\d|Bright/i, m => '') })), linkTo: f.options?.linkedTableId, inverse: f.options?.inverseLinkFieldId, source: f.type });
    let offset;
    do {
      const r = await getJson(`${apiBase}/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(t.id)}?returnFieldsByFieldId=true&pageSize=100${offset ? `&offset=${encodeURIComponent(offset)}` : ''}`, h);
      for (const rec of r.records) {
        const values = {};
        for (const f of tf.fields) {
          const v = rec.fields[f.key];
          values[f.key] = f.type === 'link' ? (v || []).map(String)
            : f.type === 'attachment' ? (v || []).map(x => ({ url: x.url, name: x.filename, mime: x.type, size: x.size }))
            : f.type === 'multiple_select' ? (v || [])
            : ['number', 'currency'].includes(f.type) ? num(v) : f.type === 'checkbox' ? !!v : f.type === 'date' ? day(v)
            : v == null ? null : Array.isArray(v) ? v.map(x => x?.name ?? x).join(', ') : typeof v === 'object' ? (v.name ?? JSON.stringify(v)) : String(v);
        }
        tf.rows.push({ key: rec.id, values });
      }
      offset = r.offset;
      if (offset) await sleep(220); // Airtable allows 5 requests a second per base
    } while (offset);
    out.tables.push(tf);
  }
  return out;
}

// ---- NocoDB ---------------------------------------------------------------------------------------------
// API token (xc-token). Endpoints: /api/v2/meta/bases/{baseId}/tables, /api/v2/meta/tables/{tableId},
// /api/v2/tables/{tableId}/records?limit=100&offset=…  Links are read with /api/v2/tables/{t}/links/{field}/records/{row}.
// Where a NocoDB attachment can be fetched. A local file is served only at its signed, short-lived address
// (signedPath); its plain path answers 404 even with the token. Files kept elsewhere (S3) come with whole addresses.
function nocoFile(base, x) {
  const whole = x.signedUrl || x.url;
  if (whole && /^https?:\/\//i.test(whole)) return whole;
  const rel = x.signedPath || x.path;
  return rel ? `${base}/${String(rel).replace(/^\/+/, '')}` : null;
}
export async function readNocodb({ url, token, baseId }) {
  const base = String(url || '').replace(/\/+$/, ''), h = { 'xc-token': token };
  let list;
  try { list = (await getJson(`${base}/api/v2/meta/bases/${encodeURIComponent(baseId)}/tables`, h)).list || []; }
  catch (e) {
    if (!/^Not found/.test(e.message)) throw e;
    // The usual cause is a workspace id (w…) or table id in place of the base id (p…): say which bases this token can see.
    const bases = await getJson(`${base}/api/v2/meta/bases`, h).then(r => r.list || [], () => []);
    throw Object.assign(new Error(bases.length
      ? `There is no base with the id “${baseId}” at that address. This token can see: ${bases.slice(0, 8).map(b => `${b.title} (${b.id})`).join(', ')}. Put one of those ids in “Base id”.`
      : `There is no base with the id “${baseId}” at that address. The base id starts with “p” and comes after the workspace id in the base’s address.`), { status: 422 });
  }
  const map = { SingleLineText: 'text', LongText: 'long_text', Email: 'email', URL: 'url', PhoneNumber: 'text', Number: 'number', Decimal: 'number', Percent: 'number', Rating: 'number', AutoNumber: 'number', Currency: 'currency', Checkbox: 'checkbox', Date: 'date', DateTime: 'date', SingleSelect: 'single_select', MultiSelect: 'multiple_select', Links: 'link', LinkToAnotherRecord: 'link', Attachment: 'attachment' };
  // The base's own name, for the workspace it becomes.
  const title = await getJson(`${base}/api/v2/meta/bases/${encodeURIComponent(baseId)}`, h).then(b => String(b.title || '').trim(), () => '');
  const out = { name: title || 'NocoDB import', tables: [] };
  for (const t of list) {
    const metaT = await getJson(`${base}/api/v2/meta/tables/${t.id}`, h);
    const cols = (metaT.columns || []).filter(c => !c.system && !['ID', 'CreatedTime', 'LastModifiedTime', 'Order'].includes(c.uidt) && !c.pk);
    const tf = { key: t.id, name: t.title, primary: (cols.find(c => c.pv) || cols[0])?.id, fields: [], rows: [] };
    for (const c of cols) tf.fields.push({ key: c.id, name: c.title, type: map[c.uidt] || 'text', options: (c.colOptions?.options || []).map(o => ({ value: o.title, color: '' })), linkTo: c.colOptions?.fk_related_model_id, inverse: undefined, source: c.uidt,
      // The two ends of one link share its link table (many to many) or its pair of key columns (one to many).
      pair: map[c.uidt] === 'link' ? (c.colOptions?.fk_mm_model_id || [c.colOptions?.fk_child_column_id, c.colOptions?.fk_parent_column_id].filter(Boolean).sort().join('+') || null) : undefined });
    for (let offset = 0; ; offset += 100) {
      const r = await getJson(`${base}/api/v2/tables/${t.id}/records?limit=100&offset=${offset}`, h);
      for (const rec of r.list || []) {
        const values = {};
        for (const f of tf.fields) {
          const c = cols.find(x => x.id === f.key), v = rec[c.title];
          values[f.key] = f.type === 'link' ? [] // filled below
            : f.type === 'attachment' ? (Array.isArray(v) ? v : []).map(x => ({ url: nocoFile(base, x), name: x.title, mime: x.mimetype, size: x.size }))
            : f.type === 'multiple_select' ? (typeof v === 'string' ? v.split(',').filter(Boolean) : v || [])
            : ['number', 'currency'].includes(f.type) ? num(v) : f.type === 'checkbox' ? !!v : f.type === 'date' ? day(v) : v == null ? null : String(v);
        }
        tf.rows.push({ key: String(rec.Id ?? rec.id), values });
        for (const f of tf.fields.filter(f => f.type === 'link')) {
          const links = await getJson(`${base}/api/v2/tables/${t.id}/links/${f.key}/records/${rec.Id ?? rec.id}?limit=1000`, h).catch(() => ({ list: [] }));
          // A link that holds one record ("belongs to") answers with that record itself, not a list.
          const got = Array.isArray(links?.list) ? links.list : links && (links.Id ?? links.id) != null ? [links] : [];
          values[f.key] = got.map(x => String(x.Id ?? x.id));
        }
      }
      if (r.pageInfo?.isLastPage !== false || !(r.list || []).length) break;
    }
    out.tables.push(tf);
  }
  // A link and its other end, in the table it points to, are one link: say so, so they become one link table.
  const ends = out.tables.flatMap(t => t.fields.filter(f => f.type === 'link' && f.pair).map(f => ({ t, f })));
  for (const a of ends) { const b = ends.find(x => x !== a && x.f.pair === a.f.pair && x.t.key === a.f.linkTo && x.f.linkTo === a.t.key); if (b) a.f.inverse = b.f.key; }
  return out;
}

// ---- what a token can see --------------------------------------------------------------------------------
// Every base (Airtable, NocoDB) or database (Baserow) the token can read, with its tables' names, without reading
// any records. A token decides this, not Tabella: Airtable tokens list the bases they were given; a NocoDB token sees
// the bases of the person who made it; a Baserow database token sees the databases of one workspace.
export async function listBases({ kind, url, token, apiBase = 'https://api.airtable.com' }) {
  const base = String(url || '').replace(/\/+$/, '');
  if (kind === 'baserow') {
    const tables = await getJson(`${base}/api/database/tables/all-tables/`, { Authorization: `Token ${token}` });
    const by = new Map();
    for (const t of tables) { const k = String(t.database_id); if (!by.has(k)) by.set(k, { id: k, name: t.database_name || `Database ${k}`, tables: [] }); by.get(k).tables.push(t.name); }
    return [...by.values()];
  }
  if (kind === 'airtable') {
    const h = { Authorization: `Bearer ${token}` }, out = [];
    let offset;
    do { const r = await getJson(`${apiBase}/v0/meta/bases${offset ? `?offset=${encodeURIComponent(offset)}` : ''}`, h); out.push(...(r.bases || []).map(b => ({ id: b.id, name: b.name, tables: null }))); offset = r.offset; } while (offset);
    for (const b of out.slice(0, 40)) b.tables = await getJson(`${apiBase}/v0/meta/bases/${b.id}/tables`, h).then(r => (r.tables || []).map(t => t.name), () => null);
    return out;
  }
  const h = { 'xc-token': token }, out = [];
  for (let page = 1; page < 20; page++) {
    const r = await getJson(`${base}/api/v2/meta/bases?page=${page}&limit=100`, h);
    out.push(...(r.list || []).map(b => ({ id: b.id, name: b.title, tables: null })));
    if (r.pageInfo?.isLastPage !== false || !(r.list || []).length) break;
  }
  const seen = new Set(), unique = out.filter(b => !seen.has(b.id) && seen.add(b.id));
  for (const b of unique.slice(0, 40)) b.tables = await getJson(`${base}/api/v2/meta/bases/${b.id}/tables`, h).then(r => (r.list || []).map(t => t.title), () => null);
  return unique;
}

// ---- building it in Tabella -----------------------------------------------------------------------------
const TEXTY = ['text', 'long_text', 'email', 'url', 'single_select'];
export async function buildImport(adminPool, { source, label, prefix, creatorRole, creatorId, actor, filesDir, progress = () => {} }) {
  const ws = await createWorkspace(adminPool, { prefix, label: label || source.name, creatorRole, creatorId });
  try {
    const made = new Map(); // source table key -> { t, colOf: Map(fieldKey -> column), idOf: Map(rowKey -> new id) }
    for (const st of source.tables) {
      progress(`Creating ${st.name}`);
      const { table } = await createTable(adminPool, { schema: ws.schema, label: st.name });
      const t = { schema: ws.schema, name: table, label: st.name, relkind: 'r', made: true, idColumn: 'id', displayColumn: 'name', columns: [{ name: 'id', label: 'ID', kind: 'number' }, { name: 'name', label: 'Name', kind: 'text' }] };
      const colOf = new Map();
      const primary = st.fields.find(f => f.key === st.primary && TEXTY.includes(f.type)) || st.fields.find(f => TEXTY.includes(f.type));
      if (primary) { await renameLabel(adminPool, { schema: ws.schema, table, column: 'name', label: primary.name }); colOf.set(primary.key, 'name'); t.columns[1].label = primary.name; }
      for (const f of st.fields.filter(f => f !== primary && f.type !== 'link')) {
        const options = f.type === 'single_select' || f.type === 'multiple_select'
          ? (f.options?.length ? f.options.map(o => o.value) : [...new Set(st.rows.flatMap(r => [r.values[f.key]].flat().filter(Boolean)))]) : [];
        const { column } = await addField(adminPool, { t, label: f.name, type: f.type, options });
        if (f.options?.length) await adminPool.query(`UPDATE tabella.column_meta SET options = $4 WHERE schema_name=$1 AND table_name=$2 AND column_name=$3`,
          [ws.schema, table, column, JSON.stringify(f.options.map((o, i) => ({ value: o.value, color: o.color || ['light-blue', 'light-green', 'light-orange', 'light-purple', 'light-red'][i % 5] })))]);
        t.columns.push({ name: column, label: f.name, kind: f.type });
        colOf.set(f.key, column);
      }
      made.set(st.key, { st, t, colOf, idOf: new Map() });
    }
    // Rows, table by table, in one transaction each (history source "import").
    for (const m of made.values()) {
      progress(`Copying ${m.st.rows.length} records into ${m.st.name}`);
      const cols = [...m.colOf.entries()];
      const kinds = Object.fromEntries(m.st.fields.map(f => [f.key, f.type]));
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', 'import', true)", [actor]);
        for (const r of m.st.rows) {
          const params = [];
          const exprs = [];
          for (const [fk, col] of cols) {
            let v = r.values[fk];
            if (kinds[fk] === 'attachment') v = JSON.stringify(await saveFiles(adminPool, v || [], filesDir));
            params.push(v ?? null);
            exprs.push(`$${params.length}::${{ number: 'numeric', currency: 'numeric(14,2)', checkbox: 'boolean', date: 'date', multiple_select: 'text[]', attachment: 'jsonb' }[kinds[fk]] || 'text'}`);
          }
          const sql = cols.length ? `INSERT INTO ${q(ws.schema)}.${q(m.t.name)} (${cols.map(([, col]) => q(col)).join(', ')}) VALUES (${exprs.join(', ')}) RETURNING id` : `INSERT INTO ${q(ws.schema)}.${q(m.t.name)} DEFAULT VALUES RETURNING id`;
          m.idOf.set(r.key, (await c.query(sql, params)).rows[0].id);
        }
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    }
    // Links: one junction table per pair of linked fields (a link and its inverse are the same link).
    const done = new Set();
    for (const m of made.values()) for (const f of m.st.fields.filter(f => f.type === 'link')) {
      const other = made.get(f.linkTo);
      if (!other || other === m || done.has(f.key)) continue;
      done.add(f.key); if (f.inverse) done.add(f.inverse);
      progress(`Linking ${m.st.name} and ${other.st.name}`);
      const tRef = { ...m.t, key: `${ws.schema}.${m.t.name}`, idColumn: 'id', columns: [...m.t.columns, { name: 'id', sqlType: 'bigint' }].map(x => ({ ...x, sqlType: x.sqlType || 'bigint' })) };
      const oRef = { ...other.t, key: `${ws.schema}.${other.t.name}`, idColumn: 'id', columns: [{ name: 'id', sqlType: 'bigint' }] };
      const { column } = await addField(adminPool, { t: tRef, target: oRef, label: f.name, type: 'link' });
      if (f.inverse) { const inv = other.st.fields.find(x => x.key === f.inverse); if (inv) await adminPool.query(`UPDATE tabella.column_meta SET label = $4 WHERE schema_name=$1 AND table_name=$2 AND column_name LIKE $3`, [ws.schema, other.t.name, `link:${column.split(':')[1]}:%`, inv.name]); }
      const [, junction, aCol] = column.split(':');
      const bCol = (await adminPool.query(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum = 2`, [`${q(ws.schema)}.${q(junction)}`])).rows[0].attname;
      const aPos = aCol.replace(/_id$/, '_position'), bPos = bCol.replace(/_id$/, '_position');
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', 'import', true)", [actor]);
        const posB = new Map();
        for (const r of m.st.rows) {
          const a = m.idOf.get(r.key);
          let i = 0;
          for (const k of new Set(r.values[f.key] || [])) {
            const b = other.idOf.get(k); if (a == null || b == null) continue;
            posB.set(b, (posB.get(b) || 0) + 1);
            await c.query(`INSERT INTO ${q(ws.schema)}.${q(junction)} (${q(aCol)}, ${q(bCol)}, ${q(aPos)}, ${q(bPos)}) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [a, b, ++i, posB.get(b)]);
          }
        }
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    }
    return { schema: ws.schema, tables: source.tables.length, records: source.tables.reduce((n, t) => n + t.rows.length, 0) };
  } catch (e) {
    await deleteWorkspace(adminPool, { schema: ws.schema, confirm: (await adminPool.query('SELECT label FROM tabella.workspace_meta WHERE schema_name=$1', [ws.schema])).rows[0]?.label }).catch(() => {});
    throw e;
  }
}

// Downloads attachments into FILES_DIR/original (sources' links expire, Airtable's within hours) and indexes them.
async function saveFiles(adminPool, files, filesDir) {
  const out = [];
  for (const f of files) {
    if (!f?.url) continue;
    const res = await safeFetch(f.url, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Couldn’t download the attachment “${f.name}” (${res.status}).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const safe = String(f.name || 'file').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-80) || 'file';
    const name = `${crypto.randomBytes(12).toString('hex')}_${safe}`;
    fs.mkdirSync(path.join(filesDir, 'original'), { recursive: true });
    fs.writeFileSync(path.join(filesDir, 'original', name), bytes, { mode: 0o600 });
    const mime = f.mime || res.headers.get('content-type') || 'application/octet-stream';
    await adminPool.query(`INSERT INTO tabella.files (name, mime_type, bytes, sha256, sizes, source_url) VALUES ($1, $2, $3, $4, '{original}', NULL) ON CONFLICT (name) DO NOTHING`, [name, mime, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex')]);
    out.push({ name, visible_name: f.name, mime_type: mime, size: bytes.length, is_image: /^image\//.test(mime) });
  }
  return out;
}
