// SPDX-License-Identifier: AGPL-3.0-or-later
// Saved connections to other apps (Airtable, Baserow, NocoDB), for importing and re-importing without pasting a
// token each time. Administrators only. Tokens are encrypted at rest with AES-256-GCM under a key derived from this
// installation's secret (BETTER_AUTH_SECRET or the one stored at first start), and never sent back to the browser:
// pages show only the last four characters. Losing the installation secret makes saved tokens unreadable (enter them
// again); a database backup alone doesn't reveal them.
import crypto from 'node:crypto';
import { readBaserow, readAirtable, readNocodb, listBases } from './importers.mjs';

export const KINDS = { airtable: 'Airtable', baserow: 'Baserow', nocodb: 'NocoDB' };

const keyFrom = secret => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), 'tabella saved connections v1', 32));
export function seal(secret, text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join(':');
}
export function open(secret, sealed) {
  const [v, iv, tag, body] = String(sealed).split(':');
  if (v !== 'v1') throw new Error('Unknown token format.');
  const d = crypto.createDecipheriv('aes-256-gcm', keyFrom(secret), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
}

const fail = (message, status = 422) => Object.assign(new Error(message), { status });
// What a connection needs besides its token, checked the same way for saving and for one-off imports.
export function cleanSettings(b) {
  const kind = String(b.kind || '');
  if (!KINDS[kind]) throw fail('Choose where to import from.');
  const url = String(b.url || '').trim().replace(/\/+$/, ''), databaseId = String(b.databaseId || '').trim();
  // People paste whole addresses: pick the id out of one (Airtable app…, NocoDB p…).
  let baseId = String(b.baseId || '').trim();
  if (/[/#]/.test(baseId)) baseId = baseId.split(/[/#?&]+/).find(x => (kind === 'airtable' ? /^app[A-Za-z0-9]{8,}$/ : /^p[a-z0-9]{6,}$/).test(x)) || baseId;
  if (kind !== 'airtable' && !/^https?:\/\/\S+$/i.test(url)) throw fail(`Enter the address of your ${KINDS[kind]} (https://…).`);
  // The base id is optional: without one, Tabella lists every base the token can see and you choose.
  if (kind === 'airtable' && baseId && !/^app[A-Za-z0-9]{8,}$/.test(baseId)) throw fail('An Airtable base id starts with “app” (it is in the base’s address). Leave it empty to choose from a list.');
  if (databaseId && !/^\d+$/.test(databaseId)) throw fail('The Baserow database id is a number.');
  return { kind, url: kind === 'airtable' ? null : url, baseId: kind === 'baserow' ? null : baseId || null, databaseId: kind === 'baserow' ? databaseId || null : null };
}

// One base (or Baserow database) by id. `base` overrides the id saved on the connection.
export function readSource({ kind, url, baseId, databaseId, token }, base) {
  if (base) { if (kind === 'baserow') databaseId = base; else baseId = base; }
  if (kind !== 'baserow' && !baseId) throw fail('Choose which base to import.');
  return kind === 'baserow' ? readBaserow({ url, token, databaseId })
    : kind === 'airtable' ? readAirtable({ token, baseId, apiBase: process.env.AIRTABLE_API_BASE })
    : readNocodb({ url, token, baseId });
}

export const basesOf = s => listBases({ ...s, apiBase: process.env.AIRTABLE_API_BASE });

export function makeConnections(adminPool, secret) {
  const shape = r => ({ id: r.id, kind: r.kind, label: KINDS[r.kind], name: r.name, url: r.url, baseId: r.base_id, databaseId: r.database_id,
    tokenHint: r.token_hint, createdBy: r.created_by, createdAt: r.created_at, lastUsed: r.last_used, lastResult: r.last_result });
  const row = async id => (await adminPool.query('SELECT * FROM tabella.connections WHERE id = $1', [Number(id) || 0])).rows[0];
  return {
    async list() { return (await adminPool.query('SELECT * FROM tabella.connections ORDER BY lower(name)')).rows.map(shape); },
    async create(b, actor) {
      const s = cleanSettings(b), name = String(b.name || '').trim().slice(0, 80) || `${KINDS[s.kind]} ${s.baseId || s.databaseId || ''}`.trim();
      const token = String(b.token || '').trim();
      if (!token) throw fail('Paste the token.');
      const r = (await adminPool.query(`INSERT INTO tabella.connections (kind, name, url, base_id, database_id, token_sealed, token_hint, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`, [s.kind, name, s.url, s.baseId, s.databaseId, seal(secret, token), token.slice(-4), actor])).rows[0];
      return shape(r);
    },
    async update(id, b) {
      const r = await row(id); if (!r) throw fail('No such connection.', 404);
      const s = cleanSettings({ kind: r.kind, url: b.url ?? r.url, baseId: b.baseId ?? r.base_id, databaseId: b.databaseId ?? r.database_id });
      const token = String(b.token || '').trim();
      await adminPool.query(`UPDATE tabella.connections SET name = $2, url = $3, base_id = $4, database_id = $5,
          token_sealed = coalesce($6, token_sealed), token_hint = coalesce($7, token_hint) WHERE id = $1`,
        [r.id, String(b.name ?? r.name).trim().slice(0, 80) || r.name, s.url, s.baseId, s.databaseId, token ? seal(secret, token) : null, token ? token.slice(-4) : null]);
      return shape(await row(id));
    },
    async remove(id) { return (await adminPool.query('DELETE FROM tabella.connections WHERE id = $1', [Number(id) || 0])).rowCount > 0; },
    // The settings with the token opened, for the importer. Never returned to the browser.
    async settings(id) {
      const r = await row(id); if (!r) throw fail('No such connection.', 404);
      let token;
      try { token = open(secret, r.token_sealed); } catch { throw fail('This connection’s token can’t be read (the installation secret changed). Enter the token again.'); }
      return { id: r.id, name: r.name, kind: r.kind, url: r.url, baseId: r.base_id, databaseId: r.database_id, token };
    },
    async note(id, result) { await adminPool.query('UPDATE tabella.connections SET last_used = now(), last_result = $2 WHERE id = $1', [id, String(result).slice(0, 300)]); },
  };
}
