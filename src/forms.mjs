// SPDX-License-Identifier: AGPL-3.0-or-later
// Public form links: anyone with the link can add a record through a form view, without an account. Off until an
// administrator allows public forms in Settings and shares a form. Each link has its own NOLOGIN role
// (<prefix>form_<hash>) that may only INSERT the form's fields into its table: no reading, no changing, nothing else.
// Submissions run as that role, so PostgreSQL decides (constraints, row rules) exactly as for a person.
import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniff, makeThumbs } from './thumbs.mjs';
import { q, qt } from './catalog.mjs';
import { param, UserError, pgMessage } from './data.mjs';
import { ensureRole, syncRowPolicies } from './access.mjs';

const id = pg.escapeIdentifier;
export const PUBLIC_KINDS = new Set(['text', 'long_text', 'number', 'currency', 'date', 'boolean', 'single_select', 'multiple_select', 'email', 'url', 'file']);
// Visitors' files: a few, not large, and a ceiling per form each hour so a public link can't fill the disk.
export const FORM_FILES = { perField: 5, each: 10 * 1024 * 1024, perSubmission: 25 * 1024 * 1024, perFormHour: 500 * 1024 * 1024 };

async function inTx(pool, fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query(`SET LOCAL lock_timeout = '5s'`); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

export async function formLink(adminPool, viewId) {
  return (await adminPool.query('SELECT token, title, fields, submissions, last_submission, created_by, created_at FROM tabella.form_links WHERE view_id = $1', [viewId])).rows[0] || null;
}

// t: the table as the sharing administrator's catalog sees it; names: the fields the form shows.
export async function shareForm(adminPool, { viewId, t, names, title, intro, prefix, authenticator, actor }) {
  if (!t.idColumn || (t.relkind !== 'r' && t.relkind !== 'p')) throw new UserError('Only tables can take public submissions.');
  const fields = names.map(n => t.columns.find(c => c.name === n)).filter(c => c && (c.editable || (c.kind === 'file' && c.canUpdate && !t.readOnlyReason)) && PUBLIC_KINDS.has(c.kind));
  if (!fields.length) throw new UserError('The form has no fields a visitor can fill in (text, numbers, dates, choices, checkboxes, email, links, attachments).');
  const missing = t.columns.filter(c => c.notNull && !c.hasDefault && !c.identity && !c.generated && c.kind !== 'link' && !fields.includes(c));
  if (missing.length) throw new UserError(`${missing.map(c => c.label).join(', ')} must be filled in for every record but ${missing.length > 1 ? 'are' : 'is'} not on the form. Show ${missing.length > 1 ? 'them' : 'it'} in the form (Fields menu) first.`);
  return inTx(adminPool, async c => {
    const old = (await c.query('SELECT token, role FROM tabella.form_links WHERE view_id = $1', [viewId])).rows[0];
    const token = old?.token || crypto.randomBytes(18).toString('base64url');
    const role = old?.role || await ensureRole(c, `${prefix}form_${crypto.createHash('sha256').update(token).digest('hex').slice(0, 12)}`);
    await c.query(`COMMENT ON ROLE ${id(role)} IS ${pg.escapeLiteral('Public form: ' + title.slice(0, 60))}`);
    await c.query(`REVOKE ALL ON ${qt(t)} FROM ${id(role)}`);
    await c.query(`GRANT USAGE ON SCHEMA ${q(t.schema)} TO ${id(role)}`);
    await c.query(`GRANT INSERT (${fields.map(f => q(f.name)).join(', ')}) ON ${qt(t)} TO ${id(role)}`);
    for (const s of (await c.query(`SELECT s.oid::regclass::text AS seq FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S' WHERE d.refobjid = $1::regclass AND d.deptype IN ('a','i')`, [qt(t)])).rows)
      await c.query(`GRANT USAGE ON SEQUENCE ${s.seq} TO ${id(role)}`);
    await c.query(`GRANT ${id(role)} TO ${id(authenticator)} WITH INHERIT FALSE, SET TRUE`);
    const snapshot = fields.map(f => ({ name: f.name, label: f.label, kind: f.kind, sqlType: f.sqlType, notNull: f.notNull, options: (f.options || []).map(o => ({ value: o.value })) }));
    await c.query(`INSERT INTO tabella.form_links (token, view_id, role, schema_name, table_name, title, intro, fields, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (view_id) DO UPDATE SET title = $6, intro = $7, fields = $8`, [token, viewId, role, t.schema, t.name, title, intro || null, JSON.stringify(snapshot), actor]);
    await syncRowPolicies(c, { schema: t.schema, table: t.name });
    return { token, fields: snapshot };
  });
}

export async function unshareForm(adminPool, { viewId }) {
  return inTx(adminPool, async c => {
    const link = (await c.query('SELECT role, schema_name, table_name FROM tabella.form_links WHERE view_id = $1', [viewId])).rows[0];
    if (!link) return false;
    await c.query('DELETE FROM tabella.form_links WHERE view_id = $1', [viewId]);
    // The role holds only this form's grants, so they go with it.
    await c.query(`DROP OWNED BY ${id(link.role)}`);
    await c.query(`DROP ROLE ${id(link.role)}`);
    if ((await c.query('SELECT to_regclass($1) AS r', [`${id(link.schema_name)}.${id(link.table_name)}`])).rows[0].r) await syncRowPolicies(c, { schema: link.schema_name, table: link.table_name });
    return true;
  });
}

// Visitors are anonymous, so a short memory of addresses keeps one machine from flooding a table.
const recent = new Map();
// ...and a ceiling per form (300 an hour) keeps many machines together from doing the same.
const perForm = new Map();
function throttle(ip, token) {
  const now = Date.now(), list = (recent.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  if (list.length >= 20) throw new UserError('Too many submissions from here. Try again in a few minutes.', 429);
  const hour = (perForm.get(token) || []).filter(t => now - t < 60 * 60 * 1000);
  if (hour.length >= 300) throw new UserError('This form is very busy right now. Try again in a little while.', 429);
  hour.push(now); perForm.set(token, hour);
  list.push(now); recent.set(ip, list);
  if (recent.size > 5000) for (const [k, v] of recent) if (!v.some(t => now - t < 10 * 60 * 1000)) recent.delete(k);
}

const formBytes = new Map();
// Keeps a visitor's files: bytes in FILES_DIR/original (with small copies of pictures), a row each in tabella.files.
// Returns what goes in the record's attachment field and a way to take it all back if the record isn't saved.
async function keepFiles(adminPool, filesDir, link, f, files) {
  const now = Date.now(), hour = (formBytes.get(link.token) || []).filter(x => now - x.at < 60 * 60 * 1000);
  const kept = [];
  const undo = async () => { for (const k of kept) { for (const s of ['original', 'small', 'card_cover']) fs.rmSync(path.join(filesDir, s, k.name), { force: true }); await adminPool.query('DELETE FROM tabella.files WHERE name = $1', [k.name]).catch(() => {}); } };
  try {
    for (const file of files) {
      const bytes = Buffer.from(await file.arrayBuffer());
      if (hour.reduce((n, x) => n + x.bytes, 0) + bytes.length > FORM_FILES.perFormHour) throw new UserError('This form has taken a lot of files in the last hour. Try again in a little while.', 429);
      hour.push({ at: now, bytes: bytes.length }); formBytes.set(link.token, hour);
      const safe = (file.name || 'file').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-80) || 'file';
      const name = `${crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x')}_${safe}`;
      fs.mkdirSync(path.join(filesDir, 'original'), { recursive: true });
      fs.writeFileSync(path.join(filesDir, 'original', name), bytes, { mode: 0o600 });
      const type = sniff(bytes) || (/^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream');
      kept.push({ name, visible_name: String(file.name || safe).slice(0, 200), mime_type: type, size: bytes.length, is_image: /^image\//.test(type) });
      const sizes = ['original', ...await makeThumbs(filesDir, name, bytes)];
      await adminPool.query(`INSERT INTO tabella.files (name, mime_type, bytes, sha256, sizes) VALUES ($1, $2, $3, $4, $5)`, [name, type, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), sizes]);
    }
  } catch (e) { await undo(); throw e; }
  return { kept, undo };
}

export async function publicForm(adminPool, token) {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token || '')) return null;
  return (await adminPool.query('SELECT * FROM tabella.form_links WHERE token = $1', [token])).rows[0] || null;
}

// body: the posted form fields (strings, arrays for multiple choice). Throws UserError with a message for the visitor.
export async function submitForm(db, adminPool, link, body, ip, filesDir) {
  if (body.website) return; // a field people can't see: only robots fill it in
  throttle(ip, link.token);
  const names = [], params = [], exprs = [], uploads = [];
  let total = 0;
  for (const f of link.fields.filter(f => f.kind === 'file')) { // checked before anything is kept
    const files = [].concat(body[f.name] ?? []).filter(x => x && typeof x === 'object' && 'arrayBuffer' in x && x.size > 0);
    if (!files.length) { if (f.notNull) throw new UserError(`${f.label} is required.`); continue; }
    if (files.length > FORM_FILES.perField) throw new UserError(`${f.label}: ${FORM_FILES.perField} files at most.`);
    for (const x of files) { if (x.size > FORM_FILES.each) throw new UserError(`${f.label}: “${String(x.name).slice(0, 60)}” is larger than 10 MB.`, 413); total += x.size; }
    uploads.push({ f, files });
  }
  if (total > FORM_FILES.perSubmission) throw new UserError('Those files are more than 25 MB together.', 413);
  for (const f of link.fields.filter(f => f.kind !== 'file')) {
    let v = body[f.name];
    if (f.kind === 'boolean') v = v === 'on' || v === 'true' || v === true;
    else if (f.kind === 'multiple_select') v = [].concat(v ?? []).map(String).filter(x => f.options.some(o => o.value === x));
    else if (v !== undefined) v = String(v).trim();
    if (f.kind === 'single_select' && v && !f.options.some(o => o.value === v)) throw new UserError(`${f.label}: choose one of the options.`);
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length) || (f.kind === 'boolean' && !v)) { if (f.notNull) throw new UserError(`${f.label} is required.`); continue; }
    params.push(param(f, v)); names.push(q(f.name)); exprs.push(`$${params.length}::${f.sqlType}`);
  }
  if (!names.length && !uploads.length) throw new UserError('Fill in at least one field.');
  const undo = [];
  const c = await db.connect();
  try {
    for (const { f, files } of uploads) {
      const k = await keepFiles(adminPool, filesDir, link, f, files); undo.push(k.undo);
      params.push(JSON.stringify(k.kept)); names.push(q(f.name)); exprs.push(`$${params.length}::jsonb`);
    }
    await c.query('BEGIN');
    await c.query("SELECT set_config('role', $1, true), set_config('tabella.actor', $2, true), set_config('tabella.source', 'form', true)", [link.role, 'Public form: ' + link.title]);
    // No RETURNING: the form's role cannot read the table, not even the row it just added.
    await c.query(`INSERT INTO ${id(link.schema_name)}.${id(link.table_name)} (${names.join(', ')}) VALUES (${exprs.join(', ')})`, params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    for (const u of undo) await u().catch(() => {}); // the record wasn't saved, so its files go too
    if (e instanceof UserError) throw e;
    if (e.code === '42501') throw new UserError('This form can no longer take submissions. Tell whoever sent you the link.', 410);
    const m = pgMessage(e); if (m) throw new UserError(m.replace(/ Nothing was saved\.$/, ''), 422);
    throw e;
  } finally { c.release(); }
  await adminPool.query('UPDATE tabella.form_links SET submissions = submissions + 1, last_submission = now() WHERE token = $1', [link.token]);
}
