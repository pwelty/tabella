// SPDX-License-Identifier: AGPL-3.0-or-later
// Personal API keys: a person makes a key in My account and a script uses it as `Authorization: Bearer tab_…`.
// The key acts as that person (their PostgreSQL role), never more; a read-only key runs every request in a READ ONLY
// transaction, so PostgreSQL itself refuses writes. Only a SHA-256 of the key is stored; the key is shown once.
import crypto from 'node:crypto';

export const KEYS_SQL = `
CREATE TABLE IF NOT EXISTS tabella_auth.api_key (
  id text PRIMARY KEY, "userId" text NOT NULL REFERENCES tabella_auth."user"(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80), start text NOT NULL, hash text NOT NULL UNIQUE,
  read_only boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), last_used timestamptz, expires_at timestamptz);
COMMENT ON TABLE tabella_auth.api_key IS 'Personal API keys (hash only). A key acts as its owner''s PostgreSQL role.';
CREATE INDEX IF NOT EXISTS api_key_user ON tabella_auth.api_key ("userId");`;

const hash = key => crypto.createHash('sha256').update(key).digest('hex');

export function makeKeys(db) {
  const hits = new Map(); // key id -> timestamps in the last minute
  return {
    async list(userId) {
      return (await db.query(`SELECT id, name, start, read_only, created_at, last_used, expires_at FROM tabella_auth.api_key WHERE "userId" = $1 ORDER BY created_at DESC`, [userId])).rows;
    },
    async create(userId, { name, readOnly, days }) {
      const label = String(name || '').trim().slice(0, 80);
      if (!label) throw Object.assign(new Error('Give the key a name, such as the script that will use it.'), { status: 422 });
      if ((await db.query(`SELECT count(*)::int n FROM tabella_auth.api_key WHERE "userId" = $1`, [userId])).rows[0].n >= 25) throw Object.assign(new Error('You have 25 keys already. Delete one first.'), { status: 422 });
      const key = 'tab_' + crypto.randomBytes(24).toString('base64url');
      const d = Number(days);
      const id = crypto.randomUUID();
      await db.query(`INSERT INTO tabella_auth.api_key (id, "userId", name, start, hash, read_only, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, userId, label, key.slice(0, 10), hash(key), !!readOnly, Number.isInteger(d) && d > 0 && d <= 3650 ? new Date(Date.now() + d * 864e5) : null]);
      return { id, key };
    },
    async remove(userId, id) { return (await db.query(`DELETE FROM tabella_auth.api_key WHERE id = $1 AND "userId" = $2`, [id, userId])).rowCount > 0; },
    // header: the Authorization header. Returns { user, readOnly, keyId } or null; throws 429 when a key is too busy.
    async resolve(header) {
      const m = /^Bearer (tab_[A-Za-z0-9_-]{20,})$/.exec(header || '');
      if (!m) return null;
      const row = (await db.query(`SELECT k.id, k.read_only, k.expires_at, u.id AS user_id, u.email, u.name, u.role, u."pgRole", u.banned
        FROM tabella_auth.api_key k JOIN tabella_auth."user" u ON u.id = k."userId" WHERE k.hash = $1 AND (k.expires_at IS NULL OR k.expires_at > now())`, [hash(m[1])])).rows[0];
      if (!row || row.banned || !row.pgRole) return null;
      const now = Date.now(), list = (hits.get(row.id) || []).filter(t => now - t < 60000);
      if (list.length >= 600) throw Object.assign(new Error('Too many requests with this key: at most 600 a minute.'), { status: 429 });
      list.push(now); hits.set(row.id, list);
      db.query(`UPDATE tabella_auth.api_key SET last_used = now() WHERE id = $1 AND (last_used IS NULL OR last_used < now() - interval '1 minute')`, [row.id]).catch(() => {});
      return { keyId: row.id, readOnly: row.read_only, user: { id: row.user_id, email: row.email, name: row.name, role: row.role, pgRole: row.pgRole } };
    },
  };
}
