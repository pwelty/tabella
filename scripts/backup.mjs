// SPDX-License-Identifier: AGPL-3.0-or-later
// Full logical backup of the configured database to .runtime/backups (custom format, mode 0600), with a TOC check.
// Usage: node --env-file=.env scripts/backup.mjs [label]. PostgreSQL client binaries from PG_BIN (default Homebrew postgresql@17).
import { execFileSync } from 'node:child_process'; import fs from 'node:fs';
const u = new URL(process.env.ADMIN_DATABASE_URL), PG = process.env.PG_BIN || '/opt/homebrew/opt/postgresql@17/bin';
const env = { ...process.env, PGHOST: u.hostname, PGPORT: u.port, PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password) };
const f = `.runtime/backups/${u.pathname.slice(1)}-${process.argv[2] || 'backup'}-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`;
fs.mkdirSync('.runtime/backups', { recursive: true, mode: 0o700 });
execFileSync(`${PG}/pg_dump`, ['-Fc', '-f', f, u.pathname.slice(1)], { env });
fs.chmodSync(f, 0o600);
const toc = execFileSync(`${PG}/pg_restore`, ['-l', f], { env }).toString();
console.log(f, fs.statSync(f).size, 'bytes,', (toc.match(/TABLE DATA/g) || []).length, 'table data entries,', (toc.match(/TABLE DATA art /g) || []).length, 'in art');
