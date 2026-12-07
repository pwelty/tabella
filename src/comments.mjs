// SPDX-License-Identifier: AGPL-3.0-or-later
// Comments on records, with @mentions and notifications.
// Comments live in tabella.comments, written and read as the person's own role: row-level security lets someone see
// and add comments only for tables they can read, and change or delete only their own. The routes also check that the
// person can see the record itself (row rules), exactly as for a record's history.
// Notifications (tabella.notifications) are one row per person per event, private to that person by row-level
// security. The server writes them (a person cannot write into someone else's list), pushes them to open pages, and
// emails them when email is set up and the person hasn't switched that off.
import { getRow, UserError } from './data.mjs';
import { q } from './catalog.mjs';

export const COMMENTS_SQL = `
CREATE TABLE IF NOT EXISTS tabella.comments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, schema_name text NOT NULL, table_name text NOT NULL, row_id text NOT NULL,
  author_role name NOT NULL DEFAULT current_user, author_name text NOT NULL, body text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  mentions text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), edited_at timestamptz);
CREATE INDEX IF NOT EXISTS comments_record ON tabella.comments (schema_name, table_name, row_id, id);
COMMENT ON TABLE tabella.comments IS 'Comments on records. Row-level security: readable and addable by roles that can read the table; changeable only by their author.';
ALTER TABLE tabella.comments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS comments_read ON tabella.comments; DROP POLICY IF EXISTS comments_add ON tabella.comments;
DROP POLICY IF EXISTS comments_edit ON tabella.comments; DROP POLICY IF EXISTS comments_remove ON tabella.comments;
CREATE OR REPLACE FUNCTION tabella.can_read_table(s text, t text) RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT CASE WHEN to_regnamespace(s) IS NULL THEN false WHEN NOT has_schema_privilege(s, 'USAGE') THEN false
    ELSE coalesce(has_any_column_privilege(to_regclass(format('%I.%I', s, t)), 'SELECT'), false) END $f$;
CREATE POLICY comments_read ON tabella.comments FOR SELECT USING (tabella.can_read_table(schema_name, table_name));
CREATE POLICY comments_add ON tabella.comments FOR INSERT WITH CHECK (author_role = current_user AND tabella.can_read_table(schema_name, table_name));
CREATE POLICY comments_edit ON tabella.comments FOR UPDATE USING (author_role = current_user) WITH CHECK (author_role = current_user);
CREATE POLICY comments_remove ON tabella.comments FOR DELETE USING (author_role = current_user);
CREATE TABLE IF NOT EXISTS tabella.notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, role name NOT NULL, kind text NOT NULL CHECK (kind IN ('mention', 'reply', 'assigned', 'changed')),
  comment_id bigint REFERENCES tabella.comments(id) ON DELETE CASCADE, schema_name text NOT NULL, table_name text NOT NULL, row_id text NOT NULL,
  title text NOT NULL, snippet text NOT NULL, from_name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz);
CREATE INDEX IF NOT EXISTS notifications_role ON tabella.notifications (role, id DESC);
ALTER TABLE tabella.notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE tabella.notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('mention', 'reply', 'assigned', 'changed'));
CREATE TABLE IF NOT EXISTS tabella.follows (
  role name NOT NULL DEFAULT current_user, schema_name text NOT NULL, table_name text NOT NULL, row_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (role, schema_name, table_name, row_id));
CREATE INDEX IF NOT EXISTS follows_record ON tabella.follows (schema_name, table_name, row_id);
COMMENT ON TABLE tabella.follows IS 'Records a person follows: they are told when one changes or is commented on. Row-level security: a role sees and changes only its own.';
ALTER TABLE tabella.follows ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_follows ON tabella.follows;
CREATE POLICY own_follows ON tabella.follows USING (role = current_user) WITH CHECK (role = current_user AND tabella.can_read_table(schema_name, table_name));
COMMENT ON TABLE tabella.notifications IS 'Each person''s notifications (mentions, replies and records assigned to them). Row-level security: a role sees and marks only its own.';
ALTER TABLE tabella.notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_notifications ON tabella.notifications;
CREATE POLICY own_notifications ON tabella.notifications USING (role = current_user) WITH CHECK (role = current_user);`;

// What the base group needs on these two tables (the rest is row-level security).
export const COMMENT_GRANTS = group => `
  GRANT INSERT (schema_name, table_name, row_id, author_name, body, mentions), UPDATE (body, mentions, edited_at), DELETE ON tabella.comments TO ${group};
  GRANT UPDATE (read_at), DELETE ON tabella.notifications TO ${group};
  GRANT INSERT (schema_name, table_name, row_id), DELETE ON tabella.follows TO ${group};`;

const snippet = s => { const one = String(s).replace(/\s+/g, ' ').trim(); return one.length > 140 ? one.slice(0, 139) + '…' : one; };

// The people who can read a table: the ones it makes sense to mention there or to give a record to.
export const tableReaders = async (adminPool, schema, table) => !adminPool ? [] : (await adminPool.query(`SELECT u.id, u.name, u.email, u."pgRole" AS role FROM tabella_auth."user" u
  WHERE u."pgRole" IS NOT NULL AND coalesce(u.banned, false) = false AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = u."pgRole")
    AND has_schema_privilege(u."pgRole", $1, 'USAGE') AND has_any_column_privilege(u."pgRole", (quote_ident($1) || '.' || quote_ident($2))::regclass, 'SELECT') ORDER BY lower(u.name)`, [schema, table])).rows;
// Whether that person can see this very record (row rules): checked as their own role, so nobody is told about a
// record that is hidden from them.
async function canSee(adminPool, t, id, role) {
  const idType = t.columns.find(x => x.name === t.idColumn).sqlType, k = await adminPool.connect();
  try { await k.query('BEGIN READ ONLY'); await k.query("SELECT set_config('role', $1, true)", [role]); return (await k.query(`SELECT 1 FROM ${q(t.schema)}.${q(t.name)} WHERE ${q(t.idColumn)} = $1::${idType}`, [String(id)])).rowCount > 0; }
  catch { return false; } finally { await k.query('ROLLBACK').catch(() => {}); k.release(); }
}
const recordLink = (publicURL, t, id) => `${publicURL}/#/${encodeURIComponent(t.schema)}/${encodeURIComponent(t.name)}?record=${encodeURIComponent(id)}`;
// One notification: a row in the person's list, a push to their open pages, and an email unless they switched it off.
async function deliver({ adminPool, accounts, pushToRole }, { u, kind, commentId = null, t, id, title, snip, from, subject, text }) {
  const n = (await adminPool.query(`INSERT INTO tabella.notifications (role, kind, comment_id, schema_name, table_name, row_id, title, snippet, from_name)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [u.role, kind, commentId, t.schema, t.name, String(id), title, snip, from])).rows[0];
  pushToRole(u.role, 'notification', { id: Number(n.id) });
  const wants = (await adminPool.query(`SELECT value FROM tabella.user_settings WHERE role = $1 AND key = 'notify_email'`, [u.role])).rows[0]?.value;
  if (wants !== 'off') accounts.send({ to: u.email, subject, text: `${text}\n\nYou can turn these emails off in My account → Preferences.` }).catch(() => {});
}

// Person fields: when a record is given to someone (by anyone, any way: the app, the API, an agent, an automation,
// plain SQL), they are told. Fed with each batch of new rows from tabella.changes by the automation engine's scan,
// so every change is looked at once. Imports are skipped: bringing a base in shouldn't flood anyone.
export function makeAssignmentNotifier({ adminPool, accounts, pushToRole, publicURL, adminCatalog }) {
  // People who follow a record hear when it changes: who changed it and which fields (only fields they can read).
  // While an earlier notice about the same record is still unread, that one is brought up to date instead of
  // adding another, so a run of edits is one line in the bell and one email.
  async function tellFollowers(updates) {
    if (!updates.length) return;
    const follows = (await adminPool.query(`SELECT f.role, f.schema_name, f.table_name, f.row_id FROM tabella.follows f
      JOIN unnest($1::text[], $2::text[], $3::text[]) AS c(s, t, r) ON (f.schema_name, f.table_name, f.row_id) = (c.s, c.t, c.r) GROUP BY 1, 2, 3, 4`,
      [updates.map(c => c.schema_name), updates.map(c => c.table_name), updates.map(c => String(c.row_id))])).rows;
    if (!follows.length) return;
    const cat = await adminCatalog(), readers = new Map();
    for (const ch of updates) {
      const mine = follows.filter(f => f.schema_name === ch.schema_name && f.table_name === ch.table_name && f.row_id === String(ch.row_id));
      const t = cat.tables[`${ch.schema_name}.${ch.table_name}`];
      if (!mine.length || !t?.idColumn) continue;
      const full = (await adminPool.query('SELECT actor, new FROM tabella.changes WHERE id = $1', [ch.id])).rows[0];
      if (!full?.new) continue;
      if (!readers.has(t.key)) readers.set(t.key, await tableReaders(adminPool, t.schema, t.name));
      const people = readers.get(t.key), actor = String(full.actor || '').toLowerCase();
      const from = people.find(p => p.email.toLowerCase() === actor)?.name || full.actor || 'Someone';
      const title = snippet(full.new[t.displayColumn] ?? `${t.label} ${ch.row_id}`);
      for (const f of mine) {
        const u = people.find(p => p.role === f.role);
        if (!u || u.email.toLowerCase() === actor || !(await canSee(adminPool, t, ch.row_id, u.role))) continue;
        const readable = new Set((await adminPool.query(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, a.attrelid, a.attnum, 'SELECT')`, [u.role, `${q(t.schema)}.${q(t.name)}`])).rows.map(r => r.attname));
        const labels = (ch.changed || []).filter(n => readable.has(n)).map(n => t.columns.find(c => c.name === n)).filter(c => c && !['modified_time', 'modified_by'].includes(c.kind)).map(c => c.label);
        if (!labels.length) continue;
        const open = (await adminPool.query(`SELECT id, snippet FROM tabella.notifications WHERE role = $1 AND kind = 'changed' AND read_at IS NULL AND schema_name = $2 AND table_name = $3 AND row_id = $4 ORDER BY id DESC LIMIT 1`, [u.role, t.schema, t.name, String(ch.row_id)])).rows[0];
        if (open) {
          const all = [...new Set([...open.snippet.split(', '), ...labels])].join(', ');
          await adminPool.query(`UPDATE tabella.notifications SET snippet = $2, title = $3, from_name = $4, created_at = now() WHERE id = $1`, [open.id, snippet(all), title, from]);
          pushToRole(u.role, 'notification', { id: Number(open.id) });
        } else await deliver({ adminPool, accounts, pushToRole }, { u, kind: 'changed', t, id: ch.row_id, title, snip: snippet(labels.join(', ')), from,
          subject: `${from} changed “${title}”`, text: `${from} changed ${labels.join(', ')} on “${title}” (${t.label}), which you follow.\n\nOpen it: ${recordLink(publicURL, t, ch.row_id)}` });
      }
    }
  }
  return async changes => {
    const fresh = changes.filter(ch => ch.op !== 'DELETE' && ch.source !== 'import');
    if (!fresh.length) return;
    await tellFollowers(fresh.filter(ch => ch.op === 'UPDATE'));
    const fields = (await adminPool.query(`SELECT schema_name, table_name, column_name FROM tabella.column_meta WHERE kind IN ('person', 'people')`)).rows;
    const hits = fresh.map(ch => ({ ch, cols: fields.filter(m => m.schema_name === ch.schema_name && m.table_name === ch.table_name && (ch.op === 'INSERT' || (ch.changed || []).includes(m.column_name))).map(m => m.column_name) })).filter(h => h.cols.length);
    if (!hits.length) return;
    const cat = await adminCatalog(), readers = new Map();
    for (const { ch, cols } of hits) {
      const t = cat.tables[`${ch.schema_name}.${ch.table_name}`];
      if (!t?.idColumn || ch.row_id == null) continue;
      const full = (await adminPool.query('SELECT actor, old, new FROM tabella.changes WHERE id = $1', [ch.id])).rows[0];
      if (!full?.new) continue;
      if (!readers.has(t.key)) readers.set(t.key, await tableReaders(adminPool, t.schema, t.name));
      const people = readers.get(t.key), actor = String(full.actor || '').toLowerCase();
      const from = people.find(p => p.email.toLowerCase() === actor)?.name || full.actor || 'Someone';
      const title = snippet(full.new[t.displayColumn] ?? `${t.label} ${ch.row_id}`);
      const list = v => [].concat(v ?? []).map(x => String(x || '').toLowerCase()).filter(Boolean);
      for (const name of cols) {
        const col = t.columns.find(c => c.name === name); if (!col) continue;
        // A field of several people tells only those who were added by this change.
        const before = new Set(list(full.old?.[name]));
        for (const who of list(full.new[name]).filter(x => !before.has(x))) {
        const u = who !== actor && people.find(p => p.email.toLowerCase() === who);
        if (!u || !(await canSee(adminPool, t, ch.row_id, u.role))) continue;
        await deliver({ adminPool, accounts, pushToRole }, { u, kind: 'assigned', t, id: ch.row_id, title, snip: col.label, from,
          subject: `${from} assigned you “${title}”`, text: `${from} put you in ${col.label} on “${title}” (${t.label}).\n\nOpen it: ${recordLink(publicURL, t, ch.row_id)}` });
        }
      }
    }
  };
}

export function registerCommentRoutes(app, { catalog, adminPool, accounts, pushToRole, publicURL }) {
  const record = async c => {
    const cat = await catalog(c), t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t || t.isJunction || !t.idColumn) throw new UserError('No such table, or your account cannot read it.', 404);
    const row = await getRow(c.get('db'), cat, t, c.req.param('id'));
    if (!row) throw new UserError('This record no longer exists, or you can’t see it.', 404); // row rules apply to comments too
    return { t, row };
  };
  const readers = t => tableReaders(adminPool, t.schema, t.name);
  const shape = (r, me) => ({ id: Number(r.id), author: r.author_name, mine: r.author_role === me.pgRole, body: r.body, at: r.created_at, edited: !!r.edited_at });
  const listFor = async (c, t) => (await c.get('db').query(`SELECT id, author_role, author_name, body, created_at, edited_at FROM tabella.comments
    WHERE schema_name = $1 AND table_name = $2 AND row_id = $3 ORDER BY id`, [t.schema, t.name, String(c.req.param('id'))])).rows.map(r => shape(r, c.get('user')));

  app.get('/api/people/:schema/:table', async c => {
    const cat = await catalog(c), t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    if (!t) throw new UserError('No such table, or your account cannot read it.', 404);
    return c.json((await readers(t)).map(u => ({ id: u.id, name: u.name, email: u.email })));
  });
  app.get('/api/comments/:schema/:table/:id', async c => { const { t } = await record(c); return c.json(await listFor(c, t)); });
  // Adds a comment as the person on `db` (their transaction) and works out who should hear. Returns the comment's id
  // and `after`, to be called once that transaction has committed: it writes the notifications and sends the emails.
  async function postComment(db, t, row, id, me, b) {
    const body = String(b?.body || '').trim();
    if (!body) throw new UserError('Write something first.');
    if (body.length > 5000) throw new UserError('That comment is too long (5,000 characters at most).');
    const people = await readers(t);
    const mentioned = [...new Set((Array.isArray(b.mentions) ? b.mentions : []).map(String))].map(x => people.find(u => u.id === x)).filter(Boolean).slice(0, 20);
    id = String(id);
    const made = (await db.query(`INSERT INTO tabella.comments (schema_name, table_name, row_id, author_name, body, mentions) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [t.schema, t.name, id, me.name || me.email, body, mentioned.map(u => u.id)])).rows[0];
    // Who hears about it: the people mentioned, everyone who commented on this record before (a reply) and everyone
    // who follows it. Never the author, and only people who can still read the table.
    const earlier = adminPool ? (await adminPool.query(`SELECT DISTINCT author_role FROM tabella.comments WHERE schema_name = $1 AND table_name = $2 AND row_id = $3 AND id <> $4`, [t.schema, t.name, id, made.id])).rows.map(r => r.author_role) : [];
    const following = adminPool ? (await adminPool.query(`SELECT role FROM tabella.follows WHERE schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, id])).rows.map(r => r.role) : [];
    const recipients = new Map();
    for (const u of people.filter(u => earlier.includes(u.role) || following.includes(u.role))) recipients.set(u.role, { u, kind: 'reply' });
    for (const u of mentioned) recipients.set(u.role, { u, kind: 'mention' });
    recipients.delete(me.pgRole);
    const title = snippet(row[t.displayColumn] ?? `${t.label} ${id}`), link = recordLink(publicURL, t, id), from = me.name || me.email;
    const after = async () => {
      for (const { u, kind } of recipients.values()) {
        if (!(await canSee(adminPool, t, id, u.role))) continue;
        await deliver({ adminPool, accounts, pushToRole }, { u, kind, commentId: made.id, t, id, title, snip: snippet(body), from,
          subject: `${from} ${kind === 'mention' ? 'mentioned you' : 'replied'} on “${title}”`,
          text: `${from} ${kind === 'mention' ? 'mentioned you in a comment' : 'added a comment'} on “${title}” (${t.label}):\n\n${body}\n\nOpen it: ${link}` });
      }
    };
    return { id: Number(made.id), after };
  }
  app.post('/api/comments/:schema/:table/:id', async c => {
    const { t, row } = await record(c);
    const r = await postComment(c.get('db'), t, row, c.req.param('id'), c.get('user'), await c.req.json().catch(() => ({})));
    c.set('afterCommit', r.after); // only once the comment is really saved
    return c.json({ id: r.id, comments: await listFor(c, t) }, 201);
  });
  app.patch('/api/comments/:cid', async c => {
    const b = await c.req.json().catch(() => ({})), body = String(b.body || '').trim();
    if (!body || body.length > 5000) throw new UserError('A comment needs between 1 and 5,000 characters.');
    const r = await c.get('db').query(`UPDATE tabella.comments SET body = $2, edited_at = now() WHERE id = $1 RETURNING id`, [Number(c.req.param('cid')) || 0, body]); // row-level security: only your own
    if (!r.rowCount) throw new UserError('That comment isn’t yours to change, or it is gone.', 404);
    return c.json({ ok: true });
  });
  app.delete('/api/comments/:cid', async c => {
    const cid = Number(c.req.param('cid')) || 0;
    let n = (await c.get('db').query(`DELETE FROM tabella.comments WHERE id = $1`, [cid])).rowCount; // your own
    // An administrator may remove anyone's comment on a table they can read (moderation).
    if (!n && c.get('user').role === 'admin' && adminPool && (await c.get('db').query('SELECT 1 FROM tabella.comments WHERE id = $1', [cid])).rowCount) n = (await adminPool.query('DELETE FROM tabella.comments WHERE id = $1', [cid])).rowCount;
    if (!n) throw new UserError('That comment isn’t yours to delete, or it is gone.', 404);
    return c.json({ deleted: true });
  });

  // Following a record: your own row in tabella.follows, written as you.
  app.get('/api/follow/:schema/:table/:id', async c => { const { t } = await record(c);
    return c.json({ following: (await c.get('db').query(`SELECT 1 FROM tabella.follows WHERE role = current_user AND schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, String(c.req.param('id'))])).rowCount > 0 }); });
  app.put('/api/follow/:schema/:table/:id', async c => { const { t } = await record(c);
    await c.get('db').query(`INSERT INTO tabella.follows (schema_name, table_name, row_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [t.schema, t.name, String(c.req.param('id'))]);
    return c.json({ following: true }); });
  app.delete('/api/follow/:schema/:table/:id', async c => {
    await c.get('db').query(`DELETE FROM tabella.follows WHERE role = current_user AND schema_name = $1 AND table_name = $2 AND row_id = $3`, [c.req.param('schema'), c.req.param('table'), String(c.req.param('id'))]);
    return c.json({ following: false }); });

  app.get('/api/notifications', async c => {
    const rows = (await c.get('db').query(`SELECT id, kind, schema_name, table_name, row_id, title, snippet, from_name, created_at, read_at FROM tabella.notifications WHERE role = current_user ORDER BY id DESC LIMIT 30`)).rows;
    const unread = (await c.get('db').query(`SELECT count(*)::int AS n FROM tabella.notifications WHERE role = current_user AND read_at IS NULL`)).rows[0].n;
    return c.json({ unread, items: rows.map(r => ({ id: Number(r.id), kind: r.kind, table: `${r.schema_name}.${r.table_name}`, record: r.row_id, title: r.title, snippet: r.snippet, from: r.from_name, at: r.created_at, read: !!r.read_at })) });
  });
  app.post('/api/notifications/read', async c => {
    const b = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : null;
    await c.get('db').query(`UPDATE tabella.notifications SET read_at = now() WHERE role = current_user AND read_at IS NULL AND ($1::bigint[] IS NULL OR id = ANY($1))`, [ids]);
    return c.json({ ok: true });
  });
  return { postComment };
}
// When a record is deleted its comments go too (the server does it: comments belong to several people).
export async function dropComments(adminPool, t, id) {
  if (!adminPool) return;
  await adminPool.query(`DELETE FROM tabella.comments WHERE schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, String(id)]);
  await adminPool.query(`DELETE FROM tabella.notifications WHERE schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, String(id)]);
  for (const x of ['votes', 'row_order']) await adminPool.query(`DELETE FROM tabella.${x} WHERE schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, String(id)]);
  await adminPool.query(`DELETE FROM tabella.follows WHERE schema_name = $1 AND table_name = $2 AND row_id = $3`, [t.schema, t.name, String(id)]);
}
