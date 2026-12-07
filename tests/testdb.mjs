// SPDX-License-Identifier: AGPL-3.0-or-later
// Disposable test database (DEV-01). Rebuilt from scratch before every test run, on the same server as the app
// database but under its own name. It refuses to touch anything except a database literally named tabella_test.
import pg from 'pg';
import crypto from 'node:crypto';
import { migrate } from '../scripts/migrate.mjs';
import { makeAuth, createAccount } from '../src/auth.mjs';
import { ensureBase, provisionAccountRole, ensureRole } from '../src/access.mjs';

// Test roles are cluster-wide, so every one carries this prefix and is dropped at each reset.
export const PREFIX = 'tabella_test_';
export const AUTHENTICATOR = PREFIX + 'auth';
export const ACCOUNTS = {
  alice: { email: 'alice@example.test', name: 'Alice Editor', groups: [PREFIX + 'g_gallery_editor', PREFIX + 'g_public_editor', PREFIX + 'g_archive_reader'] },
  bob: { email: 'bob@example.test', name: 'Bob Reader', groups: [PREFIX + 'g_public_reader'] },
  olive: { email: 'olive@example.test', name: 'Olive Owner', groups: [], appRole: 'admin' },
};

export const TEST_DB = 'tabella_test';

export function testUrls(env = process.env) {
  const admin = new URL(env.TEST_ADMIN_DATABASE_URL || env.ADMIN_DATABASE_URL);
  const app = new URL(env.TEST_DATABASE_URL || env.DATABASE_URL);
  const live = new URL(env.DATABASE_URL).pathname.slice(1);
  if (live === TEST_DB) throw new Error('DATABASE_URL points at the test database; refusing to treat it as disposable.');
  const maintenance = new URL(admin); // where we stand while dropping/creating the test database
  admin.pathname = app.pathname = '/' + TEST_DB;
  return { admin: admin.href, app: app.href, maintenance: maintenance.href, appRole: decodeURIComponent(app.username), live };
}

export async function guard(client) {
  const name = (await client.query('SELECT current_database() AS d')).rows[0].d;
  if (name !== TEST_DB) throw new Error(`Refusing to mutate ${name}: tests only write to ${TEST_DB}.`);
}

export async function resetTestDatabase({ accounts = true } = {}) {
  const urls = testUrls();
  const m = new pg.Client({ connectionString: urls.maintenance });
  await m.connect();
  try {
    if ((await m.query('SELECT current_database() AS d')).rows[0].d === TEST_DB) throw new Error('Maintenance connection must not be the test database.');
    await m.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    for (const r of (await m.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'tabella\\_test\\_%' ORDER BY rolname = $1`, [AUTHENTICATOR])).rows)
      await m.query(`DROP ROLE ${pg.escapeIdentifier(r.rolname)}`);
    urls.authPassword = crypto.randomBytes(18).toString('hex');
    await m.query(`CREATE ROLE ${AUTHENTICATOR} LOGIN NOINHERIT PASSWORD '${urls.authPassword}'`);
    await m.query(`CREATE DATABASE ${TEST_DB}`);
  } finally { await m.end(); }
  const db = new pg.Client({ connectionString: urls.admin });
  await db.connect();
  try {
    await guard(db);
    await db.query(FIXTURE);
    // Data access lives in groups; accounts get it only through membership.
    for (const [g, label] of [['gallery_editor', 'Gallery editors'], ['public_editor', 'Public editors'], ['public_reader', 'Public readers'], ['archive_reader', 'Archive readers']]) {
      await ensureRole(db, PREFIX + 'g_' + g); await db.query(`COMMENT ON ROLE ${PREFIX}g_${g} IS '${label}'`);
    }
    await db.query(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA gallery TO ${PREFIX}g_gallery_editor;
      GRANT SELECT ON ALL TABLES IN SCHEMA gallery TO ${PREFIX}g_gallery_editor;
      GRANT UPDATE ON gallery.paintings, gallery.places TO ${PREFIX}g_gallery_editor;
      GRANT INSERT, DELETE ON gallery.paintings, gallery.places, gallery.painting_places TO ${PREFIX}g_gallery_editor;
      GRANT UPDATE (name) ON gallery.no_key TO ${PREFIX}g_gallery_editor;
      GRANT USAGE ON SCHEMA public TO ${PREFIX}g_public_editor, ${PREFIX}g_public_reader;
      GRANT SELECT ON public.artists, public.artworks TO ${PREFIX}g_public_editor, ${PREFIX}g_public_reader;
      GRANT UPDATE, INSERT ON public.artworks TO ${PREFIX}g_public_editor; GRANT USAGE ON SEQUENCE public.artworks_id_seq TO ${PREFIX}g_public_editor;
      GRANT USAGE ON SCHEMA archive TO ${PREFIX}g_archive_reader; GRANT SELECT ON archive.ledger TO ${PREFIX}g_archive_reader;`);
  } finally { await db.end(); }
  const app = new URL(urls.app); app.username = AUTHENTICATOR; app.password = urls.authPassword; urls.app = app.href; urls.appRole = AUTHENTICATOR;
  await migrate(urls.admin, AUTHENTICATOR);
  const meta = new pg.Client({ connectionString: urls.admin });
  await meta.connect();
  try {
    await guard(meta);
    await meta.query(`
      INSERT INTO tabella.table_meta(schema_name,table_name,label,position,sort_column) VALUES
        ('gallery','paintings','Paintings',1,'row_order'),('gallery','places','Places and shows',2,NULL);
      INSERT INTO tabella.column_meta(schema_name,table_name,column_name,label,kind,position,hidden,options) VALUES
        ('gallery','paintings','title','Title',NULL,0,false,'[]'),
        ('gallery','paintings','image','Image','file',1,false,'[]'),
        ('gallery','paintings','status','Status','single_select',2,false,'[{"value":"Available","color":"light-cyan"},{"value":"Sold","color":"light-blue"},{"value":"Not For Sale","color":"light-green"}]'),
        ('gallery','paintings','themes','Themes','multiple_select',3,false,'[{"value":"Birds","color":"light-orange"},{"value":"Sea","color":"blue"}]'),
        ('gallery','paintings','where_am_i','Where am I?',NULL,4,false,'[]'),
        ('gallery','paintings','notes','Notes','long_text',9,false,'[]'),
        ('gallery','paintings','row_order',NULL,'hidden',99,true,'[]'),
        ('gallery','paintings','link:painting_places:painting_id','Shown at',NULL,5,false,'[]');
      INSERT INTO tabella.files(name,mime_type,bytes,sha256) VALUES ('fixture-heron.png','image/png',68,repeat('a',64));`);
    await ensureBase(meta, { prefix: PREFIX });
    if (accounts) for (const a of Object.values(ACCOUNTS)) a.role = await provisionAccountRole(meta, { prefix: PREFIX, authenticator: AUTHENTICATOR, email: a.email, groups: a.groups });
  } finally { await meta.end(); }
  urls.secret = crypto.randomBytes(32).toString('hex');
  // quiet: a short-lived instance; its background schema check would complain when the pool closes.
  const auth = makeAuth({ connectionString: urls.admin, secret: urls.secret, baseURL: 'http://localhost', quiet: true });
  try {
    if (accounts) for (const a of Object.values(ACCOUNTS)) { a.password = crypto.randomBytes(12).toString('base64url'); await createAccount(auth, { email: a.email, name: a.name, password: a.password, pgRole: a.role, role: a.appRole || 'user' }); }
  } finally { await auth.pool.end(); }
  urls.accounts = ACCOUNTS;
  return urls;
}

// Two unlike schemas plus a read-only one. Values chosen to catch precision, null, date and array mistakes.
const FIXTURE = `
CREATE TABLE public.artists (id serial PRIMARY KEY, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100), city text NOT NULL);
CREATE TABLE public.artworks (
  id serial PRIMARY KEY, title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  artist_id integer NOT NULL REFERENCES public.artists(id), year integer CHECK (year BETWEEN 1800 AND 2100),
  price numeric(12,2) CHECK (price >= 0), notes text NOT NULL DEFAULT '');
INSERT INTO public.artists(name,city) VALUES ('Mara Solis','Santa Fe'),('Theo Park','Portland'),('Ada Laurent','Hudson');
INSERT INTO public.artworks(title,artist_id,year,price,notes) VALUES
  ('A quieter horizon',1,2024,2400.00,''),('Botanical interval',2,2025,1800.50,'Layered greens'),('Window, late afternoon',3,2023,NULL,'On loan');

CREATE SCHEMA gallery;
CREATE TABLE gallery.paintings (
  id integer PRIMARY KEY, row_order numeric NOT NULL, title text, image jsonb, status text, themes text[],
  price numeric, date_painted date, commission boolean, where_am_i text, notes text);
CREATE TABLE gallery.places (id integer PRIMARY KEY, row_order numeric NOT NULL, name text, status text);
CREATE TABLE gallery.painting_places (
  painting_id integer NOT NULL REFERENCES gallery.paintings(id), place_id integer NOT NULL REFERENCES gallery.places(id),
  painting_position integer NOT NULL, place_position integer NOT NULL, PRIMARY KEY (painting_id, place_id));
CREATE TABLE gallery.no_key (name text, amount numeric);
INSERT INTO gallery.paintings VALUES
  (10, 2, 'Heron at dusk', '[{"name":"fixture-heron.png","visible_name":"heron.png","mime_type":"image/png","is_image":true,"size":68,"url":"http://example.invalid/heron.png"}]', 'Available', '{Birds,Sea}', 120.10, '2024-02-29', false, 'Studio', 'First line
second line'),
  (11, 1, 'Harbour', '[]', 'Sold', '{Sea}', 0.000100, NULL, true, NULL, NULL),
  (12, 3, 'Untitled study', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '');
INSERT INTO gallery.places VALUES (1, 1, 'Spring market', 'Active'), (2, 2, 'Riverside gallery', NULL);
INSERT INTO gallery.painting_places VALUES (10, 2, 1, 1), (10, 1, 2, 1), (11, 1, 1, 2);
INSERT INTO gallery.no_key VALUES ('loose row', 3.5);

CREATE SCHEMA archive;
CREATE TABLE archive.ledger (id bigint PRIMARY KEY, entry text NOT NULL, amount numeric(14,4), posted_at timestamptz);
INSERT INTO archive.ledger VALUES (1, 'Opening balance', 1000.1234, '2026-01-01 09:00:00+00');
`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const urls = await resetTestDatabase();
  console.log(`Rebuilt ${TEST_DB} (app role ${urls.appRole}); live database ${urls.live} untouched.`);
}
