// SPDX-License-Identifier: AGPL-3.0-or-later
// Change history written by PostgreSQL itself: an AFTER trigger on each tracked table records every insert, update and
// delete (from Tabella, an agent, a script or plain SQL) in tabella.changes with who made it. It holds whole rows, so
// only the server reads it: a person gets a record's history after reading the record itself as them, with only the
// fields they may read (src/history-routes.mjs); its row-level security stays as a second line. The trigger also NOTIFYs 'tabella_changes'
// so live updates and automations can follow without polling. Admin actions (accounts, groups, structure) that are
// not row changes go to tabella.admin_log from the app.
import pg from 'pg';

const id = pg.escapeIdentifier;

export const HISTORY_SQL = `
CREATE TABLE IF NOT EXISTS tabella.changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(),
  txid bigint NOT NULL DEFAULT txid_current(), schema_name text NOT NULL, table_name text NOT NULL,
  op text NOT NULL CHECK (op IN ('INSERT','UPDATE','DELETE')), row_id text,
  actor text, db_role text NOT NULL, source text NOT NULL, old jsonb, new jsonb, changed text[]);
CREATE INDEX IF NOT EXISTS changes_table_row ON tabella.changes (schema_name, table_name, row_id, id DESC);
CREATE INDEX IF NOT EXISTS changes_at ON tabella.changes (id DESC);
COMMENT ON TABLE tabella.changes IS 'Every row change in tracked tables, written by trigger: who (actor = Tabella account email when known; db_role = the PostgreSQL role), when, old and new values.';
ALTER TABLE tabella.changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS changes_readable ON tabella.changes;
-- CASE, not AND: name lookups in a schema you can't use raise an error, so check the schema first.
CREATE POLICY changes_readable ON tabella.changes FOR SELECT USING (
  CASE WHEN to_regnamespace(schema_name) IS NULL THEN false
       WHEN NOT has_schema_privilege(schema_name, 'USAGE') THEN false
       ELSE coalesce(has_any_column_privilege(to_regclass(format('%I.%I', schema_name, table_name)), 'SELECT'), false) END);

CREATE OR REPLACE FUNCTION tabella.log_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tabella AS $fn$
DECLARE o jsonb; n jsonb; ch text[]; who text; src text; cid bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(e.key ORDER BY e.key) INTO ch FROM jsonb_each(n) e WHERE e.value IS DISTINCT FROM o -> e.key;
    IF ch IS NULL THEN RETURN NULL; END IF;
  END IF;
  -- Inside SECURITY DEFINER current_user is the owner; the SET ROLE setting still names the acting role.
  who := CASE WHEN current_setting('role') IN ('none', '') THEN session_user::text ELSE current_setting('role') END;
  src := coalesce(nullif(current_setting('tabella.source', true), ''), 'sql');
  INSERT INTO tabella.changes (schema_name, table_name, op, row_id, actor, db_role, source, old, new, changed)
  VALUES (TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, coalesce(n, o) ->> TG_ARGV[0],
    nullif(current_setting('tabella.actor', true), ''), who, src, o, n, ch) RETURNING id INTO cid;
  PERFORM pg_notify('tabella_changes', json_build_object('change', cid, 'schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'op', TG_OP, 'id', coalesce(n, o) ->> TG_ARGV[0], 'source', src)::text);
  RETURN NULL;
END $fn$;
REVOKE ALL ON FUNCTION tabella.log_change() FROM PUBLIC;

-- Keeps "modified time" / "modified by" columns current. Arguments: pairs of (kind, column).
CREATE OR REPLACE FUNCTION tabella.touch() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE patch jsonb := '{}'; i int := 0;
BEGIN
  WHILE i < TG_NARGS LOOP
    patch := patch || jsonb_build_object(TG_ARGV[i + 1], CASE TG_ARGV[i] WHEN 'modified_time' THEN to_jsonb(now())
      ELSE to_jsonb(coalesce(nullif(current_setting('tabella.actor', true), ''), CASE WHEN current_setting('role') IN ('none', '') THEN session_user::text ELSE current_setting('role') END)) END);
    i := i + 2;
  END LOOP;
  NEW := jsonb_populate_record(NEW, patch);
  RETURN NEW;
END $fn$;
CREATE TABLE IF NOT EXISTS tabella.automations (
  id serial PRIMARY KEY, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80), enabled boolean NOT NULL DEFAULT true,
  schema_name text, table_name text, trigger jsonb NOT NULL, condition jsonb, actions jsonb NOT NULL DEFAULT '[]',
  run_role text, created_by text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
COMMENT ON TABLE tabella.automations IS 'Automations: when (a row change in a table, or a schedule), only if (optional condition), do (actions). Each runs as its own PostgreSQL role.';
CREATE TABLE IF NOT EXISTS tabella.automation_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, automation_id integer NOT NULL REFERENCES tabella.automations(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(), change_id bigint, status text NOT NULL CHECK (status IN ('ok','failed')), attempt integer NOT NULL DEFAULT 1, detail jsonb NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS automation_runs_recent ON tabella.automation_runs (automation_id, id DESC);
CREATE TABLE IF NOT EXISTS tabella.admin_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL, action text NOT NULL, target text, detail jsonb NOT NULL DEFAULT '{}');
COMMENT ON TABLE tabella.admin_log IS 'Administrator actions that are not row changes: accounts, groups, access, structure, settings.';
`;

// Track one table (idempotent). The trigger argument is the column that identifies a row.
export async function track(db, { schema, table, idColumn }) {
  const t = `${id(schema)}.${id(table)}`;
  await db.query(`DROP TRIGGER IF EXISTS tabella_history ON ${t}`);
  await db.query(`CREATE TRIGGER tabella_history AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION tabella.log_change(${pg.escapeLiteral(idColumn || 'id')})`);
}
export async function untrack(db, { schema, table }) { await db.query(`DROP TRIGGER IF EXISTS tabella_history ON ${id(schema)}.${id(table)}`); }

// Which tables in a schema are tracked, and turning a whole workspace on or off. A table needs a primary key
// (its first key column identifies rows in the history); tables without one are skipped.
export async function schemaTables(db, schema) {
  return (await db.query(`SELECT c.relname AS table, (SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE i.indrelid = c.oid AND i.indisprimary) AS id_column,
      EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = c.oid AND tg.tgname = 'tabella_history') AS tracked
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r','p') ORDER BY 1`, [schema])).rows;
}
export async function setSchemaTracking(db, schema, on) {
  for (const t of await schemaTables(db, schema)) {
    if (on && t.id_column) await track(db, { schema, table: t.table, idColumn: t.id_column });
    if (!on) await untrack(db, { schema, table: t.table });
  }
}

export async function audit(adminPool, { actor, action, target, detail }) {
  if (!adminPool) return;
  await adminPool.query(`INSERT INTO tabella.admin_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [actor, action, target || null, JSON.stringify(detail || {})]).catch(e => console.error('admin_log', e.message));
}
