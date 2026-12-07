// SPDX-License-Identifier: AGPL-3.0-or-later
// Importers against real accounts, read-only on their side, into the disposable tabella_test database.
// Runs every connection saved on the Import page of the main Tabella (read with its installation secret), plus any
// source whose settings are in .env:
//   AIRTABLE_TEST_TOKEN, AIRTABLE_TEST_BASE_ID
//   BASEROW_TEST_URL, BASEROW_TEST_TOKEN, BASEROW_TEST_DATABASE_ID (optional)
//   NOCODB_TEST_URL, NOCODB_TEST_TOKEN, NOCODB_TEST_BASE_ID
// Tokens are read from the environment only, never printed or stored. `npm run test:importers-live`.
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';
import { readAirtable, readBaserow, readNocodb, buildImport } from '../src/importers.mjs';
import { makeConnections, readSource, KINDS } from '../src/connections.mjs';
import { instanceSecret } from '../src/auth.mjs';

const env = process.env;
const sources = [
  env.AIRTABLE_TEST_TOKEN && env.AIRTABLE_TEST_BASE_ID && ['Airtable', () => readAirtable({ token: env.AIRTABLE_TEST_TOKEN, baseId: env.AIRTABLE_TEST_BASE_ID })],
  env.BASEROW_TEST_URL && env.BASEROW_TEST_TOKEN && ['Baserow', () => readBaserow({ url: env.BASEROW_TEST_URL, token: env.BASEROW_TEST_TOKEN, databaseId: env.BASEROW_TEST_DATABASE_ID })],
  env.NOCODB_TEST_URL && env.NOCODB_TEST_TOKEN && env.NOCODB_TEST_BASE_ID && ['NocoDB', () => readNocodb({ url: env.NOCODB_TEST_URL, token: env.NOCODB_TEST_TOKEN, baseId: env.NOCODB_TEST_BASE_ID })],
].filter(Boolean);
// Connections saved in the main Tabella: only read here (their tokens are opened in memory, never printed).
{
  const live = new pg.Pool({ connectionString: env.ADMIN_DATABASE_URL, max: 1 });
  try {
    const saved = makeConnections(live, await instanceSecret(live));
    for (const k of await saved.list()) { const s = await saved.settings(k.id); sources.push([`${KINDS[s.kind]} “${s.name}”`, () => readSource(s)]); }
  } catch (e) { if (e.code !== '42P01') throw e; } finally { await live.end(); }
}
// IMPORT_ONLY=text runs only the sources whose name contains it.
if (env.IMPORT_ONLY) for (let i = sources.length - 1; i >= 0; i--) if (!sources[i][0].toLowerCase().includes(env.IMPORT_ONLY.toLowerCase())) sources.splice(i, 1);
if (!sources.length) { console.log('SKIP No saved connections on the Import page and no importer settings in .env.'); process.exit(0); }

const urls = await resetTestDatabase();
const pool = new pg.Pool({ connectionString: urls.admin, max: 2 });
const c = await pool.connect(); await guard(c); c.release();
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-live-import-'));
let failed = false;
for (const [name, read] of sources) {
  try {
    const t0 = Date.now();
    const source = await read();
    const links = source.tables.flatMap(t => t.fields.filter(f => f.type === 'link')).length;
    const files = source.tables.flatMap(t => t.fields.filter(f => f.type === 'attachment').flatMap(f => t.rows.flatMap(r => r.values[f.key] || []))).length;
    const r = await buildImport(pool, { source, label: `${name} live test`, prefix: PREFIX, creatorRole: urls.accounts.olive.role, creatorId: null, actor: 'importer test', filesDir });
    const counts = [];
    for (const t of (await pool.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY 1`, [r.schema])).rows)
      counts.push(`${t.relname} ${(await pool.query(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(r.schema)}.${pg.escapeIdentifier(t.relname)}`)).rows[0].n}`);
    const expected = source.tables.reduce((n, t) => n + t.rows.length, 0);
    if (r.records !== expected) throw new Error(`expected ${expected} records, imported ${r.records}`);
    console.log(`PASS ${name}: ${r.tables} tables, ${r.records} records, ${links} link fields, ${files} attachments in ${((Date.now() - t0) / 1000).toFixed(1)} s (${counts.join(', ')})`);
  } catch (e) { failed = true; console.log(`FAIL ${name}: ${e.message}`); }
}
await pool.end(); fs.rmSync(filesDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
