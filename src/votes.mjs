// SPDX-License-Identifier: AGPL-3.0-or-later
// Votes fields and a table's own order: two things people do together with records that aren't the records' data.
// A votes field is metadata (kind 'votes', column name 'calc:<n>…'); each vote is a row of tabella.votes, written as
// the person, and its primary key is what makes it one vote per person per record. Anyone who can see the record can
// vote. The order people drag records into is tabella.row_order: one order per table, shared by everyone, kept beside
// the table so dragging changes no data and makes no history. Row-level security guards both.
import { q, qt } from './catalog.mjs';
import { getRow, UserError } from './data.mjs';

export const VOTES_SQL = `
CREATE TABLE IF NOT EXISTS tabella.votes (
  schema_name text NOT NULL, table_name text NOT NULL, column_name text NOT NULL, row_id text NOT NULL,
  role name NOT NULL DEFAULT current_user, voter_name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (schema_name, table_name, column_name, row_id, role));
COMMENT ON TABLE tabella.votes IS 'Votes on records (votes fields): one per person, field and record. Row-level security: readable and addable by roles that can read the table; a role adds and removes only its own.';
ALTER TABLE tabella.votes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS votes_read ON tabella.votes; DROP POLICY IF EXISTS votes_add ON tabella.votes; DROP POLICY IF EXISTS votes_remove ON tabella.votes;
CREATE POLICY votes_read ON tabella.votes FOR SELECT USING (tabella.can_read_table(schema_name, table_name));
CREATE POLICY votes_add ON tabella.votes FOR INSERT WITH CHECK (role = current_user AND tabella.can_read_table(schema_name, table_name));
CREATE POLICY votes_remove ON tabella.votes FOR DELETE USING (role = current_user);
CREATE TABLE IF NOT EXISTS tabella.row_order (
  schema_name text NOT NULL, table_name text NOT NULL, row_id text NOT NULL, position numeric NOT NULL,
  PRIMARY KEY (schema_name, table_name, row_id));
CREATE INDEX IF NOT EXISTS row_order_position ON tabella.row_order (schema_name, table_name, position);
COMMENT ON TABLE tabella.row_order IS 'The order people dragged a table''s records into. Row-level security: readable by roles that can read the table, changeable by roles that can update it.';
CREATE OR REPLACE FUNCTION tabella.can_update_table(s text, t text) RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT CASE WHEN to_regnamespace(s) IS NULL THEN false WHEN NOT has_schema_privilege(s, 'USAGE') THEN false
    ELSE coalesce(has_any_column_privilege(to_regclass(format('%I.%I', s, t)), 'UPDATE'), false) END $f$;
ALTER TABLE tabella.row_order ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS row_order_read ON tabella.row_order; DROP POLICY IF EXISTS row_order_change ON tabella.row_order;
CREATE POLICY row_order_read ON tabella.row_order FOR SELECT USING (tabella.can_read_table(schema_name, table_name));
CREATE POLICY row_order_change ON tabella.row_order USING (tabella.can_update_table(schema_name, table_name)) WITH CHECK (tabella.can_update_table(schema_name, table_name));`;
export const VOTE_GRANTS = group => `
  GRANT INSERT (schema_name, table_name, column_name, row_id, voter_name), DELETE ON tabella.votes TO ${group};
  GRANT INSERT, UPDATE (position), DELETE ON tabella.row_order TO ${group};`;

// Tell open pages (the same channel the history trigger uses).
const tell = (db, t, op, id) => db.query(`SELECT pg_notify('tabella_changes', $1)`, [JSON.stringify({ schema: t.schema, table: t.name, op, id, source: 'app' })]);

// Give or take back this person's vote. Doing the same twice changes nothing.
export async function vote(db, cat, t, id, column, on, user) {
  const c = t.columns.find(x => x.kind === 'votes' && x.name === column);
  if (!c) throw new UserError('That votes field isn’t there any more.', 404);
  if (!(await getRow(db, cat, t, id))) throw new UserError('This record no longer exists, or you can’t see it.', 404); // as the person: row rules apply
  const at = [t.schema, t.name, column, String(id)];
  if (on) await db.query(`INSERT INTO tabella.votes (schema_name, table_name, column_name, row_id, voter_name) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [...at, user.name || user.email]);
  else await db.query(`DELETE FROM tabella.votes WHERE schema_name = $1 AND table_name = $2 AND column_name = $3 AND row_id = $4 AND role = current_user`, at);
  await tell(db, t, 'VOTE', id);
  return getRow(db, cat, t, id);
}

// Put a record right after another one, or right before it, in the table's own order.
export async function moveRow(db, cat, t, id, { after, before } = {}) {
  if (t.readOnlyReason || !t.can_update || !t.idColumn) throw new UserError(t.readOnlyReason || 'Your database role cannot reorder this table.', 403);
  const anchor = after ?? before;
  if (anchor === undefined || anchor === null || String(anchor) === String(id)) throw new UserError('Say which record it goes next to.', 400);
  for (const x of [id, anchor]) if (!(await getRow(db, cat, t, x))) throw new UserError('One of these records no longer exists, or you can’t see it.', 404);
  const at = [t.schema, t.name], mine = 'schema_name = $1 AND table_name = $2';
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`tabella.row_order ${t.key}`]); // two people dragging at once take turns
  // Records without a place yet (all of them the first time, new ones later) go to the end, in the order they show in.
  const rest = t.sortColumn && t.sortColumn !== t.idColumn ? `r.${q(t.sortColumn)} ASC NULLS LAST, ` : '';
  await db.query(`INSERT INTO tabella.row_order (schema_name, table_name, row_id, position)
    SELECT $1, $2, r.${q(t.idColumn)}::text, (SELECT coalesce(max(position), 0) FROM tabella.row_order WHERE ${mine}) + row_number() OVER (ORDER BY ${rest}r.${q(t.idColumn)})
    FROM ${qt(t)} r WHERE NOT EXISTS (SELECT 1 FROM tabella.row_order o WHERE o.schema_name = $1 AND o.table_name = $2 AND o.row_id = r.${q(t.idColumn)}::text)
    ON CONFLICT DO NOTHING`, at);
  // Whole numbers again, with room between them; then the record takes the half step beside its neighbour.
  await db.query(`UPDATE tabella.row_order o SET position = n.p FROM (SELECT row_id, row_number() OVER (ORDER BY position, row_id) AS p FROM tabella.row_order WHERE ${mine}) n
    WHERE o.schema_name = $1 AND o.table_name = $2 AND o.row_id = n.row_id AND o.position <> n.p`, at);
  await db.query(`UPDATE tabella.row_order SET position = (SELECT position FROM tabella.row_order WHERE ${mine} AND row_id = $4) + $5::numeric WHERE ${mine} AND row_id = $3`, [...at, String(id), String(anchor), after !== undefined && after !== null ? 0.5 : -0.5]);
  await tell(db, t, 'ORDER', null);
  return { moved: id };
}

export function registerVoteRoutes(app, { tableFrom, markLocal }) {
  for (const [method, on] of [['put', true], ['delete', false]]) app[method]('/api/votes/:schema/:table/:id/:column', async c => {
    const { cat, t } = await tableFrom(c);
    return c.json((await markLocal(t, [await vote(c.get('db'), cat, t, c.req.param('id'), c.req.param('column'), on, c.get('user'))]))[0]);
  });
  app.put('/api/order/:schema/:table/:id', async c => {
    const { cat, t } = await tableFrom(c), b = await c.req.json().catch(() => ({}));
    return c.json(await moveRow(c.get('db'), cat, t, c.req.param('id'), { after: b?.after, before: b?.before }));
  });
}
