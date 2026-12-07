// SPDX-License-Identifier: AGPL-3.0-or-later
// Records downloaded attachment files in tabella.files after re-checking every byte on disk against the manifest.
// Usage (admin): node --env-file=.env scripts/index-files.mjs <manifest.json>
// Writes only tabella.files. A file is indexed only if its original exists with the expected size and SHA-256.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const manifestPath = process.argv[2];
if (!manifestPath) throw new Error('Pass the manifest.json written by the download step.');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const root = path.resolve(process.env.FILES_DIR || 'storage/attachments');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const good = [], bad = [];
for (const f of manifest.files) {
  const original = path.join(root, 'original', f.name);
  if (!f.original || !fs.existsSync(original)) { bad.push({ name: f.name, problem: 'original missing' }); continue; }
  if (fs.statSync(original).size !== f.original.bytes || sha(original) !== f.original.sha256) { bad.push({ name: f.name, problem: 'original does not match manifest' }); continue; }
  const sizes = ['original', ...Object.keys(f.thumbnails || {}).filter(s => fs.existsSync(path.join(root, s, f.name)) && sha(path.join(root, s, f.name)) === f.thumbnails[s].sha256)];
  good.push([f.name, f.mime_type, f.original.bytes, f.original.sha256, sizes]);
}

const db = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  for (const r of good) await db.query(`INSERT INTO tabella.files(name,mime_type,bytes,sha256,sizes) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (name) DO UPDATE SET mime_type=EXCLUDED.mime_type, bytes=EXCLUDED.bytes, sha256=EXCLUDED.sha256, sizes=EXCLUDED.sizes, fetched_at=now()`, r);
  await db.query('COMMIT');
} catch (e) { await db.query('ROLLBACK'); throw e; } finally { await db.end(); }
console.log(JSON.stringify({ indexed: good.length, problems: bad.length, manifest_failures: manifest.failures.length, references: manifest.references }));
if (bad.length) console.log(bad);
