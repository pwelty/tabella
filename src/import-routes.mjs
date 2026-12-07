// SPDX-License-Identifier: AGPL-3.0-or-later
// Import from the web page: upload a CSV, review the suggested field types, import into a workspace as a new table.
import crypto from 'node:crypto';
import { importPage } from '../views-account.mjs';
import { parseCsv, suggestType, runImport, importTypes, importInto } from './import.mjs';
import { buildImport } from './importers.mjs';
import { makeConnections, cleanSettings, readSource, basesOf, KINDS } from './connections.mjs';
import { addDemo } from './demo.mjs';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const MAX_BYTES = 20 * 1024 * 1024;
const uploads = new Map(); // token -> { parsed, filename, at, user }; kept 30 minutes
const jobs = new Map();    // job id -> { user, state, step, result, error, at }; tokens are not kept

export function registerImportRoutes(app, ctx) {
  const builder = c => {
    if (c.get('user').role !== 'admin') throw new HttpError(403, 'Only administrators can import for now.');
    if (!ctx.adminPool) throw new HttpError(503, 'Importing needs ADMIN_DATABASE_URL on the server.');
  };
  const sweep = () => {
    for (const [k, v] of uploads) if (Date.now() - v.at > 30 * 60 * 1000) uploads.delete(k);
    for (const [k, v] of jobs) if (v.state !== "running" && Date.now() - v.at > 24 * 60 * 60 * 1000) jobs.delete(k);
  };

  const connections = ctx.adminPool && makeConnections(ctx.adminPool, ctx.secret);
  app.get('/import', async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    const cat = await ctx.catalog(c, true);
    return c.html(importPage(c.get('user'), { workspaces: cat.workspaces, selected: c.req.query('workspace') || '', types: importTypes(), connections: connections ? await connections.list() : [] }));
  });
  // Saved connections (src/connections.mjs): tokens encrypted at rest, never sent back.
  const wrap = fn => async c => { builder(c); try { return await fn(c); } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; } };
  app.get('/api/import/connections', wrap(async c => c.json(await connections.list())));
  app.post('/api/import/connections', wrap(async c => c.json(await connections.create(await c.req.json().catch(() => ({})), c.get('user').email), 201)));
  app.patch('/api/import/connections/:id', wrap(async c => c.json(await connections.update(c.req.param('id'), await c.req.json().catch(() => ({}))))));
  app.delete('/api/import/connections/:id', wrap(async c => c.json({ deleted: await connections.remove(c.req.param('id')) })));
  // What the connection's token can see: every base (or Baserow database) with its tables. Nothing is imported, and
  // no records are read. This is both the Test button and the list the Import chooser shows.
  app.post('/api/import/connections/:id/bases', wrap(async c => {
    const s = await connections.settings(c.req.param('id'));
    try {
      const bases = await basesOf(s);
      await connections.note(s.id, `Sees ${bases.length} ${s.kind === 'baserow' ? 'database' : 'base'}${bases.length === 1 ? '' : 's'}`);
      return c.json({ kind: s.kind, word: s.kind === 'baserow' ? 'database' : 'base', saved: s.kind === 'baserow' ? s.databaseId : s.baseId, bases });
    } catch (e) { await connections.note(s.id, 'Failed: ' + e.message); throw new HttpError(e.status || 422, e.status ? e.message : `${KINDS[s.kind]} couldn’t be read: ${e.message}`); }
  }));
  app.post('/api/import/csv', async c => {
    builder(c); sweep();
    const form = await c.req.parseBody();
    const file = form.file;
    if (!file || typeof file !== 'object') throw new HttpError(400, 'Choose a CSV file.');
    if (file.size > MAX_BYTES) throw new HttpError(413, 'That file is larger than 20 MB.');
    let parsed;
    try { parsed = parseCsv(Buffer.from(await file.arrayBuffer()).toString('utf8')); }
    catch (e) { throw new HttpError(e.status || 422, e.status ? e.message : `That doesn’t read as a CSV file (${e.message}).`); }
    const token = crypto.randomBytes(16).toString('hex');
    uploads.set(token, { parsed, filename: file.name, at: Date.now(), user: c.get('user').id });
    const columns = parsed.headers.map((header, index) => {
      const values = parsed.rows.map(r => r[index]);
      return { index, header, type: suggestType(values), sample: values.filter(v => String(v).trim() !== '').slice(0, 4) };
    });
    return c.json({ token, filename: file.name, rows: parsed.rows.length, columns, preview: parsed.rows.slice(0, 8) });
  });
  // Direct import from another app: runs in the background; the page polls for progress.
  app.post('/api/import/source', async c => {
    builder(c); sweep();
    const b = await c.req.json().catch(() => ({}));
    // Either a saved connection (by id) or settings and a token pasted for this one import, then forgotten.
    let s;
    if (b.connection) { try { s = await connections.settings(b.connection); } catch (e) { throw new HttpError(e.status || 422, e.message); } }
    else {
      try { s = { ...cleanSettings(b), token: String(b.token || '').trim() }; } catch (e) { throw new HttpError(e.status, e.message); }
      if (!s.token) throw new HttpError(422, 'Paste the token.');
    }
    const kind = s.kind;
    // Which bases: the ones ticked in the chooser, else the one saved on the connection (or typed for a one-off).
    const picks = (Array.isArray(b.bases) ? b.bases : []).slice(0, 25).map(x => ({ id: String(x.id ?? x), name: x.name ? String(x.name).slice(0, 80) : null })).filter(x => x.id);
    if (!picks.length) picks.push({ id: kind === 'baserow' ? s.databaseId : s.baseId, name: null });
    if (kind !== 'baserow' && !picks[0].id) throw new HttpError(422, 'Choose which base to import.');
    const id = crypto.randomBytes(8).toString('hex'), user = c.get('user');
    const job = { user: user.id, state: 'running', step: 'Reading from ' + KINDS[kind], at: Date.now() };
    jobs.set(id, job);
    (async () => {
      try {
        // One workspace per chosen base. Each is read and built in turn; one that fails doesn't undo the ones before it.
        const done = [];
        for (const [n, pick] of picks.entries()) {
          const lead = picks.length > 1 ? `${pick.name || pick.id} (${n + 1} of ${picks.length}): ` : '';
          job.step = `${lead}reading from ${KINDS[kind]}`;
          const source = await readSource(s, pick.id);
          const label = (picks.length === 1 && String(b.label || '').trim()) || pick.name || source.name;
          done.push(await buildImport(ctx.adminPool, { source, label, prefix: ctx.prefix, creatorRole: user.pgRole, creatorId: user.id, actor: user.email, filesDir: ctx.filesDir, progress: t => { job.step = lead + t; } }));
          job.result = { schema: done[0].schema, workspaces: done.length, tables: done.reduce((x, r) => x + r.tables, 0), records: done.reduce((x, r) => x + r.records, 0) };
          ctx.invalidate();
        }
        job.state = 'done';
        if (s.id) await connections.note(s.id, `Imported ${job.result.tables} tables, ${job.result.records} records`);
      } catch (e) { job.state = 'failed'; job.error = (e.status ? e.message : `Import failed: ${e.message}`) + (job.result?.workspaces ? ` ${job.result.workspaces} of ${picks.length} had already been imported and were kept.` : ''); if (s.id) await connections.note(s.id, 'Failed: ' + job.error).catch(() => {}); }
    })();
    return c.json({ job: id }, 202);
  });
  // The made-up demo workspace (src/demo.mjs), for exploring.
  app.post('/api/demo', async c => {
    builder(c);
    const user = c.get('user');
    const r = await addDemo(ctx.adminPool, { prefix: ctx.prefix, creatorRole: user.pgRole, creatorId: user.id, actor: user.email });
    ctx.invalidate();
    return c.json(r, 201);
  });
  app.get('/api/import/jobs/:id', c => {
    const j = jobs.get(c.req.param('id'));
    if (!j || j.user !== c.get('user').id) return c.json({ error: 'No such import.' }, 404);
    return c.json({ state: j.state, step: j.step, result: j.result, error: j.error });
  });
  app.post('/api/import/csv/:token', async c => {
    builder(c);
    const up = uploads.get(c.req.param('token'));
    if (!up || up.user !== c.get('user').id) throw new HttpError(410, 'That upload has expired. Choose the file again.');
    const b = await c.req.json().catch(() => ({}));
    const cat = await ctx.catalog(c, true);
    if (b.into) { // into a table that exists: as this person, in this request's transaction
      const t = cat.tables[String(b.into)];
      if (!t || t.isJunction) throw new HttpError(404, 'No such table, or your account cannot open it. Add yourself as a member of its workspace first.');
      await c.get('db').query("SELECT set_config('tabella.source', 'import', true)");
      const r = await importInto(c.get('db'), cat, t, { parsed: up.parsed, map: b.map, match: b.match || null });
      uploads.delete(c.req.param('token'));
      return c.json(r, 201);
    }
    if (!cat.workspaces.some(w => w.name === b.schema)) throw new HttpError(422, 'Choose a workspace.');
    const columns = (Array.isArray(b.columns) ? b.columns : []).filter(x => Number.isInteger(x.index) && x.index >= 0 && x.index < up.parsed.headers.length)
      .map(x => ({ index: x.index, label: String(x.label || up.parsed.headers[x.index]).trim().slice(0, 80) || up.parsed.headers[x.index], type: String(x.type), include: x.include !== false }));
    const r = await runImport(ctx.adminPool, { schema: b.schema, label: String(b.label || up.filename.replace(/\.csv$/i, '') || 'Imported').slice(0, 80), columns, parsed: up.parsed, actor: c.get('user').email });
    uploads.delete(c.req.param('token'));
    ctx.invalidate();
    return c.json(r, 201);
  });
}
