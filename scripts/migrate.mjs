// SPDX-License-Identifier: AGPL-3.0-or-later
// Creates Tabella's presentation-metadata schema. Idempotent and additive: it never touches business tables.
// Run as the database owner/admin: node --env-file=.env scripts/migrate.mjs
// The app role (from DATABASE_URL) gets SELECT only; labels, widths and colours are display settings, not data.
import pg from 'pg';
import { migrateAuth } from '../src/auth.mjs';
import { HISTORY_SQL } from '../src/history.mjs';
import { SETTINGS_SQL } from '../src/settings.mjs';
import { COMMENTS_SQL } from '../src/comments.mjs';
import { WEBHOOKS_SQL } from '../src/webhooks.mjs';
import { MAILBOX_SQL } from '../src/mailbox.mjs';
import { AI_SQL } from '../src/ai.mjs';
import { VOTES_SQL } from '../src/votes.mjs';
import { MAILFORMS_SQL } from '../src/mailforms.mjs';
import { MAILKEYS_SQL } from '../src/mailkeys.mjs';
import { TEMPLATES_SQL } from '../src/templates.mjs';
import { readOnlyView } from '../src/build.mjs';

export async function migrate(adminUrl, appRole) {
  const db = new pg.Client({ connectionString: adminUrl });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`
      CREATE SCHEMA IF NOT EXISTS tabella;
      COMMENT ON SCHEMA tabella IS 'Tabella presentation metadata (labels, order, widths, option colours). Not business data.';
      CREATE TABLE IF NOT EXISTS tabella.workspace_meta (
        schema_name text PRIMARY KEY, label text NOT NULL, position numeric NOT NULL DEFAULT 0,
        members_group text, created_by text, created_at timestamptz NOT NULL DEFAULT now());
      COMMENT ON TABLE tabella.workspace_meta IS 'Workspaces made in Tabella: one PostgreSQL schema each, with a members group.';
      CREATE TABLE IF NOT EXISTS tabella.table_meta (
        schema_name text NOT NULL, table_name text NOT NULL,
        label text, position integer, primary_column text, sort_column text, hidden boolean NOT NULL DEFAULT false,
        PRIMARY KEY (schema_name, table_name));
      CREATE TABLE IF NOT EXISTS tabella.column_meta (
        schema_name text NOT NULL, table_name text NOT NULL, column_name text NOT NULL,
        label text, kind text CHECK (kind IN ('text','long_text','single_select','multiple_select','file','link','hidden')),
        position integer, width integer, hidden boolean NOT NULL DEFAULT false,
        options jsonb NOT NULL DEFAULT '[]'::jsonb,
        PRIMARY KEY (schema_name, table_name, column_name));
      CREATE TABLE IF NOT EXISTS tabella.files (
        name text PRIMARY KEY CHECK (name ~ '^[A-Za-z0-9._-]+$'),
        mime_type text, bytes bigint NOT NULL, sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        sizes text[] NOT NULL DEFAULT '{original}', source_url text, fetched_at timestamptz NOT NULL DEFAULT now());
      COMMENT ON TABLE tabella.files IS 'Local copies of attachment files. JSON attachment values refer to files by name; bytes live under FILES_DIR/<size>/<name>.';
      CREATE TABLE IF NOT EXISTS tabella.views (
        id serial PRIMARY KEY, schema_name text NOT NULL, table_name text NOT NULL,
        name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80), type text NOT NULL CHECK (type IN ('grid','gallery')),
        position numeric NOT NULL DEFAULT 0, config jsonb NOT NULL DEFAULT '{}'::jsonb,
        source text, updated_at timestamptz NOT NULL DEFAULT now());
      COMMENT ON TABLE tabella.views IS 'Saved views: filters, sorts, hidden/ordered fields, widths, gallery cover. Shared by everyone who can see the table.';
      CREATE INDEX IF NOT EXISTS views_table ON tabella.views (schema_name, table_name, position);
      CREATE TABLE IF NOT EXISTS tabella.settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
      COMMENT ON TABLE tabella.settings IS 'Instance settings changed in the admin screen (sign-up mode, default groups).';
      INSERT INTO tabella.settings (key, value) VALUES ('signup', '"closed"'), ('default_groups', '[]') ON CONFLICT DO NOTHING;
      ALTER TABLE tabella.workspace_meta ADD COLUMN IF NOT EXISTS made boolean NOT NULL DEFAULT false;
      ALTER TABLE tabella.views DROP CONSTRAINT IF EXISTS views_type_check;
      ALTER TABLE tabella.views ADD CONSTRAINT views_type_check CHECK (type IN ('grid','gallery','kanban','calendar','form','timeline','gantt'));
      ALTER TABLE tabella.column_meta ADD COLUMN IF NOT EXISTS description text CHECK (length(description) <= 500);
      ALTER TABLE tabella.column_meta DROP CONSTRAINT IF EXISTS column_meta_kind_check;
      ALTER TABLE tabella.column_meta ADD CONSTRAINT column_meta_kind_check CHECK (kind IN ('text','long_text','single_select','multiple_select','file','link','hidden','email','url','person','people','button','currency','formula','lookup','rollup','count','created_time','modified_time','created_by','modified_by','autonumber','votes'));
      ALTER TABLE tabella.column_meta ADD COLUMN IF NOT EXISTS config jsonb;
      ALTER TABLE tabella.table_meta ADD COLUMN IF NOT EXISTS synced_from text;
      ALTER TABLE tabella.table_meta ADD COLUMN IF NOT EXISTS key_column text;
      ALTER TABLE tabella.column_meta ADD COLUMN IF NOT EXISTS formula text;
      CREATE TABLE IF NOT EXISTS tabella.access_limits (
        group_role text NOT NULL, schema_name text NOT NULL, table_name text NOT NULL,
        level text NOT NULL CHECK (level IN ('none','read','edit','full')),
        hidden text[] NOT NULL DEFAULT '{}', readonly text[] NOT NULL DEFAULT '{}', row_rule jsonb,
        updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_role, schema_name, table_name));
      COMMENT ON TABLE tabella.access_limits IS 'Field and row limits per group and table, as set in Groups & access. PostgreSQL enforces them: column GRANTs and row-level security policies are rebuilt from these rows.';
      CREATE TABLE IF NOT EXISTS tabella.form_links (
        token text PRIMARY KEY CHECK (token ~ '^[A-Za-z0-9_-]{20,}$'), view_id integer NOT NULL UNIQUE REFERENCES tabella.views(id) ON DELETE CASCADE,
        role text NOT NULL, schema_name text NOT NULL, table_name text NOT NULL, title text NOT NULL, intro text, fields jsonb NOT NULL,
        created_by text, created_at timestamptz NOT NULL DEFAULT now(), submissions integer NOT NULL DEFAULT 0, last_submission timestamptz);
      COMMENT ON TABLE tabella.form_links IS 'Public form links. Each has its own NOLOGIN role that may only INSERT the listed fields into its table.';
      CREATE TABLE IF NOT EXISTS tabella.connections (
        id serial PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('airtable','baserow','nocodb')), name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
        url text, base_id text, database_id text, token_sealed text NOT NULL, token_hint text NOT NULL,
        created_by text, created_at timestamptz NOT NULL DEFAULT now(), last_used timestamptz, last_result text);
      COMMENT ON TABLE tabella.connections IS 'Saved connections to other apps for importing. Tokens are encrypted (AES-256-GCM) under a key from the installation secret.';
      REVOKE ALL ON ALL TABLES IN SCHEMA tabella FROM PUBLIC;
    `);
    if (appRole) {
      await db.query(`GRANT USAGE ON SCHEMA tabella TO ${pg.escapeIdentifier(appRole)}`);
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA tabella TO ${pg.escapeIdentifier(appRole)}`);
      // Views are edited from the app, so the app role may change them (and only them) in this schema.
      await db.query(`GRANT INSERT, UPDATE, DELETE ON tabella.views TO ${pg.escapeIdentifier(appRole)}`);
      await db.query(`GRANT USAGE ON SEQUENCE tabella.views_id_seq TO ${pg.escapeIdentifier(appRole)}`);
    }
    await db.query(HISTORY_SQL);
    await db.query(SETTINGS_SQL);
    await db.query(COMMENTS_SQL);
    await db.query(WEBHOOKS_SQL);
    await db.query(MAILBOX_SQL);
    await db.query(AI_SQL);
    await db.query(VOTES_SQL);
    // Companion views of lookups made before 0.34 ran with their owner's rights: now the reader's, and read-only.
    for (const v of (await db.query(`SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'v' AND c.relname LIKE '%\\_\\_lookups' AND coalesce(obj_description(c.oid, 'pg_class'), '') LIKE 'Made in Tabella%'`)).rows) {
      await db.query(`ALTER VIEW ${pg.escapeIdentifier(v.schema)}.${pg.escapeIdentifier(v.name)} SET (security_invoker = true)`);
      await readOnlyView(db, v.schema, v.name);
    }
    await db.query(MAILFORMS_SQL);
    await db.query(MAILKEYS_SQL);
    await db.query(TEMPLATES_SQL);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    await db.end();
  }
  await migrateAuth(adminUrl, appRole);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const appRole = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).username : null;
  await migrate(process.env.ADMIN_DATABASE_URL, appRole);
  console.log('tabella metadata and account schemas ready' + (appRole ? `; SELECT granted to ${appRole}` : ''));
}
