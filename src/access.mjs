// SPDX-License-Identifier: AGPL-3.0-or-later
// PostgreSQL roles behind Tabella accounts and groups. Run with an administrator connection (owner of the data,
// CREATEROLE). Layout, with a configurable prefix (tabella_ live, tabella_test_ in tests):
//   <prefix>user            NOLOGIN group every account belongs to: reads display settings, edits saved views.
//   <prefix>g_<slug>        NOLOGIN groups people make in the admin screen. They hold the table GRANTs.
//                           The group's display name is the role's COMMENT.
//   <prefix>u_<slug>_<hash> NOLOGIN role per account, member of groups WITH INHERIT TRUE, SET FALSE.
//   authenticator           the server's LOGIN role. Granted each account role WITH INHERIT FALSE, SET TRUE: it holds
//                           nothing itself and can only act as an account inside SET LOCAL ROLE.
// Disabling an account revokes that grant, so the server can no longer act as it whatever sessions exist.
import pg from 'pg';
import crypto from 'node:crypto';
import { COMMENT_GRANTS } from './comments.mjs';
import { VOTE_GRANTS } from './votes.mjs';

const id = pg.escapeIdentifier;
const PLAIN = /^[a-z_][a-z0-9_]{0,62}$/;
async function roleExists(db, name) { return (await db.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [name])).rowCount > 0; }
export async function ensureRole(db, name) {
  if (!PLAIN.test(name)) throw new Error(`Role name ${name} is not a plain lowercase identifier.`);
  if (!(await roleExists(db, name))) await db.query(`CREATE ROLE ${id(name)} NOLOGIN`);
  return name;
}
export const slugOf = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'x';
// Two people can share a mailbox name (sam@a, sam@b), so the role carries a short hash of the whole address.
export const accountRoleName = (prefix, email) => `${prefix}u_${slugOf(email.split('@')[0])}_${crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 6)}`;

// The tables of schema tabella an ordinary account may read, by name: anything new starts closed. Not among them,
// read only by the server: the history of changes (whole old and new rows; each person gets a record's history
// after the record itself was read as them), accounts' secrets, the mailbox, emailed forms and keys, templates,
// automations and their runs, import connections, form links, access limits, the admin log and the AI settings.
export const READABLE = ['views', 'user_settings', 'comments', 'notifications', 'follows', 'webhooks', 'votes', 'row_order',
  'table_meta', 'column_meta', 'workspace_meta', 'settings', 'files'];
export async function ensureBase(db, { prefix }) {
  const group = await ensureRole(db, prefix + 'user');
  await db.query(`GRANT USAGE ON SCHEMA tabella TO ${id(group)};
    REVOKE SELECT ON ALL TABLES IN SCHEMA tabella FROM ${id(group)};
    GRANT SELECT ON ${READABLE.map(t => 'tabella.' + id(t)).join(', ')} TO ${id(group)};
    GRANT INSERT, UPDATE, DELETE ON tabella.views TO ${id(group)};
    GRANT INSERT, UPDATE, DELETE ON tabella.user_settings TO ${id(group)};${COMMENT_GRANTS(id(group))}${VOTE_GRANTS(id(group))}
    GRANT INSERT (owner, schema_name, table_name, events, url, secret), UPDATE (events, url, enabled), DELETE ON tabella.webhooks TO ${id(group)};
    GRANT USAGE ON SEQUENCE tabella.views_id_seq TO ${id(group)}`);
  return group;
}

export async function provisionAccountRole(db, { prefix, authenticator, email, groups = [] }) {
  const role = await ensureRole(db, accountRoleName(prefix, email));
  await db.query(`GRANT ${id(prefix + 'user')} TO ${id(role)} WITH INHERIT TRUE, SET FALSE`);
  for (const g of groups) await addToGroup(db, { role, group: g });
  await enableAccountRole(db, { role, authenticator });
  return role;
}
export async function enableAccountRole(db, { role, authenticator }) {
  await db.query(`GRANT ${id(role)} TO ${id(authenticator)} WITH INHERIT FALSE, SET TRUE`);
}
export async function disableAccountRole(db, { role, authenticator }) {
  if (await roleExists(db, role)) await db.query(`REVOKE ${id(role)} FROM ${id(authenticator)}`);
}
// Removes an account's role if it is only memberships. If it owns objects or holds direct rights, it is kept
// (disabled) rather than dropping anything someone might depend on. Returns 'dropped' or 'kept'.
export async function removeAccountRole(db, { role, authenticator }) {
  if (!(await roleExists(db, role))) return 'dropped';
  await disableAccountRole(db, { role, authenticator });
  await db.query('DELETE FROM tabella.user_settings WHERE role = $1', [role]).catch(() => {}); // their own settings go with them
  try { await db.query('SAVEPOINT drop_role'); await db.query(`DROP ROLE ${id(role)}`); await db.query('RELEASE SAVEPOINT drop_role'); return 'dropped'; }
  catch (e) { await db.query('ROLLBACK TO SAVEPOINT drop_role'); if (e.code === '2BP01') return 'kept'; throw e; }
}

// ---- groups ----
export const groupRoleName = (prefix, label) => `${prefix}g_${slugOf(label)}`;
export async function createGroup(db, { prefix, label }) {
  const role = groupRoleName(prefix, label);
  if (await roleExists(db, role)) throw new Error(`A group called “${label}” already exists.`);
  await ensureRole(db, role);
  await db.query(`COMMENT ON ROLE ${id(role)} IS ${pg.escapeLiteral(String(label).slice(0, 80))}`);
  return role;
}
export async function addToGroup(db, { role, group }) {
  await ensureRole(db, group);
  await db.query(`GRANT ${id(group)} TO ${id(role)} WITH INHERIT TRUE, SET FALSE`);
}
export async function removeFromGroup(db, { role, group }) { await db.query(`REVOKE ${id(group)} FROM ${id(role)}`); }
export async function deleteGroup(db, { group }) {
  // Grants on tables go with it; members simply lose what it gave them.
  await db.query(`DROP OWNED BY ${id(group)}`);
  await db.query(`DROP ROLE ${id(group)}`);
}
export async function listGroups(db, { prefix }) {
  return (await db.query(`SELECT g.rolname AS role, coalesce(shobj_description(g.oid, 'pg_authid'), g.rolname) AS label,
      (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE m.roleid = g.oid AND u.rolname LIKE $2) AS members
    FROM pg_roles g WHERE g.rolname LIKE $1 ORDER BY 2`, [prefix.replace(/_/g, '\\_') + 'g\\_%', prefix.replace(/_/g, '\\_') + 'u\\_%'])).rows;
}
export async function groupsOf(db, { role, prefix }) {
  return (await db.query(`SELECT g.rolname AS role FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname = $1 AND g.rolname LIKE $2 ORDER BY 1`, [role, prefix.replace(/_/g, '\\_') + 'g\\_%'])).rows.map(r => r.role);
}

// ---- table access per group ----
// Four levels, each the set of ordinary PostgreSQL privileges it means:
//   none, read (SELECT), edit (+UPDATE), full (+INSERT, DELETE). Sequences owned by the table's columns follow.
export const LEVELS = { none: [], read: ['SELECT'], edit: ['SELECT', 'UPDATE'], full: ['SELECT', 'UPDATE', 'INSERT', 'DELETE'] };
export async function businessTables(db) {
  return (await db.query(`SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'tabella%'
    ORDER BY 1, 2`)).rows;
}
// Table-level checks miss column grants, so "any column" is what counts as having access.
export async function groupAccess(db, { group }) {
  const rows = (await db.query(`SELECT n.nspname AS schema, c.relname AS name,
      has_any_column_privilege($1, c.oid, 'SELECT') AS s, has_any_column_privilege($1, c.oid, 'UPDATE') AS u,
      has_any_column_privilege($1, c.oid, 'INSERT') AS i, has_table_privilege($1, c.oid, 'DELETE') AS d,
      l.level AS stored, coalesce(cardinality(l.hidden), 0) + coalesce(cardinality(l.readonly), 0) AS field_limits, l.row_rule,
      coalesce(m.label, regexp_replace(obj_description(c.oid, 'pg_class'), '^Made in Tabella: ', '')) AS label, coalesce(m.hidden, false) AS hidden,
      coalesce(w.label, n.nspname) AS workspace
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN tabella.access_limits l ON l.group_role = $1 AND l.schema_name = n.nspname AND l.table_name = c.relname
    LEFT JOIN tabella.table_meta m ON m.schema_name = n.nspname AND m.table_name = c.relname
    LEFT JOIN tabella.workspace_meta w ON w.schema_name = n.nspname
    WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'tabella%'
    ORDER BY 1, 2`, [group])).rows;
  return rows.map(r => {
    const derived = r.i && r.d && r.u && r.s ? 'full' : r.u && r.s ? 'edit' : r.s ? 'read' : 'none';
    const limited = r.stored && (r.field_limits > 0 || r.row_rule);
    return { schema: r.schema, name: r.name, label: r.label || r.name, workspace: r.workspace, hidden: r.hidden, level: limited && derived !== 'none' ? r.stored : derived, fieldLimits: limited ? r.field_limits : 0, rowRule: limited ? r.row_rule : null };
  });
}

// The columns an administrator can limit, as the owner sees them.
export async function tableColumns(db, { schema, table }) {
  return (await db.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attgenerated <> '' AS generated,
      a.attidentity <> '' AS identity, a.attnotnull AS not_null, a.atthasdef AS has_default,
      coalesce(EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype = 'p' AND a.attnum = ANY(k.conkey)), false) AS pk,
      m.label, m.kind
    FROM pg_attribute a LEFT JOIN tabella.column_meta m ON m.schema_name = $1 AND m.table_name = $2 AND m.column_name = a.attname
    WHERE a.attrelid = (quote_ident($1) || '.' || quote_ident($2))::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [schema, table])).rows;
}
export async function getLimits(db, { group, schema, table }) {
  return (await db.query('SELECT level, hidden, readonly, row_rule FROM tabella.access_limits WHERE group_role = $1 AND schema_name = $2 AND table_name = $3', [group, schema, table])).rows[0] || null;
}

// A row rule is one condition on one column, compiled to SQL for a row-level security policy. Values become literals
// (policies cannot take parameters), so every value goes through escapeLiteral and a cast to the column's own type.
export const RULE_OPS = ['is', 'is_not', 'is_me', 'empty', 'not_empty'];
export function ruleSql(rule, cols) {
  const c = cols.find(x => x.name === rule?.column);
  if (!c) throw new Error('Choose a field for the row rule.');
  if (!RULE_OPS.includes(rule.op)) throw new Error('Unknown row rule.');
  const col = id(c.name), isArray = /\[\]$/.test(c.type);
  if (rule.op === 'empty') return isArray ? `coalesce(cardinality(${col}), 0) = 0` : `(${col} IS NULL OR ${col}::text = '')`;
  if (rule.op === 'not_empty') return isArray ? `cardinality(${col}) > 0` : `(${col} IS NOT NULL AND ${col}::text <> '')`;
  if (rule.op === 'is_me') return isArray ? `current_setting('tabella.actor', true) = ANY(${col}::text[])` : `${col}::text = current_setting('tabella.actor', true)`;
  const v = rule.value;
  if (v === undefined || v === null || String(v) === '') throw new Error('Enter the value the rows must have.');
  const cond = isArray ? `${pg.escapeLiteral(String(v))} = ANY(${col}::text[])` : `${col} = ${pg.escapeLiteral(String(v))}::${c.type}`;
  return rule.op === 'is' ? cond : `NOT coalesce(${cond}, false)`;
}

export async function setTableAccess(db, { group, schema, table, level, limits }) {
  if (!LEVELS[level]) throw new Error('Unknown access level.');
  const t = `${id(schema)}.${id(table)}`, g = id(group);
  const cols = await tableColumns(db, { schema, table });
  if (limits !== undefined) {
    const known = new Set(cols.map(c => c.name)), pick = a => [...new Set((Array.isArray(a) ? a : []).map(String))].filter(n => known.has(n));
    const hidden = pick(limits?.hidden).filter(n => !cols.find(c => c.name === n).pk);
    const readonly = pick(limits?.readonly).filter(n => !hidden.includes(n));
    const rule = limits?.rowRule ? { column: String(limits.rowRule.column), op: String(limits.rowRule.op), value: limits.rowRule.value ?? null } : null;
    if (rule) ruleSql(rule, cols); // refuse a bad rule before anything changes
    if (!hidden.length && !readonly.length && !rule) await db.query('DELETE FROM tabella.access_limits WHERE group_role = $1 AND schema_name = $2 AND table_name = $3', [group, schema, table]);
    else await db.query(`INSERT INTO tabella.access_limits (group_role, schema_name, table_name, level, hidden, readonly, row_rule) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (group_role, schema_name, table_name) DO UPDATE SET level = $4, hidden = $5, readonly = $6, row_rule = $7, updated_at = now()`, [group, schema, table, level, hidden, readonly, rule]);
  } else await db.query('UPDATE tabella.access_limits SET level = $4, updated_at = now() WHERE group_role = $1 AND schema_name = $2 AND table_name = $3', [group, schema, table, level]);
  const lim = level === 'none' ? null : await getLimits(db, { group, schema, table });
  const hidden = new Set((lim?.hidden || []).filter(n => cols.some(c => c.name === n)));
  const readonly = new Set(lim?.readonly || []);

  await db.query(`REVOKE ALL ON ${t} FROM ${g}`); // takes the column grants with it
  if (level !== 'none') {
    await db.query(`GRANT USAGE ON SCHEMA ${id(schema)} TO ${g}`);
    if (!hidden.size && !readonly.size) await db.query(`GRANT ${LEVELS[level].join(', ')} ON ${t} TO ${g}`);
    else {
      // Column grants: hidden fields get nothing; read-only fields only SELECT. PostgreSQL then refuses the rest.
      const list = names => names.map(id).join(', ');
      const readable = cols.filter(c => !hidden.has(c.name));
      await db.query(`GRANT SELECT (${list(readable.map(c => c.name))}) ON ${t} TO ${g}`);
      const writable = readable.filter(c => !readonly.has(c.name) && !c.generated && !c.pk).map(c => c.name);
      if (level !== 'read' && writable.length) await db.query(`GRANT UPDATE (${list(writable)}) ON ${t} TO ${g}`);
      if (level === 'full') {
        const insertable = readable.filter(c => !readonly.has(c.name) && !c.generated).map(c => c.name);
        if (insertable.length) await db.query(`GRANT INSERT (${list(insertable)}) ON ${t} TO ${g}`);
        await db.query(`GRANT DELETE ON ${t} TO ${g}`);
      }
    }
  }
  // serial/identity sequences of this table: needed to insert rows
  const seqs = (await db.query(`SELECT s.oid::regclass::text AS seq FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
    WHERE d.refobjid = $1::regclass AND d.deptype IN ('a','i')`, [t])).rows;
  for (const s of seqs) await db.query(level === 'full' ? `GRANT USAGE, SELECT ON SEQUENCE ${s.seq} TO ${g}` : `REVOKE ALL ON SEQUENCE ${s.seq} FROM ${g}`);
  await syncRowPolicies(db, { schema, table, cols });
}

// Row-level security, rebuilt from tabella.access_limits. Off (no policies) while no group on the table has a row rule.
// When on, every role holding any right on the table gets its own permissive policy: its rule, or every row. People in
// several groups see the union, as with grants. The owner (the admin connection, history trigger) is not affected.
export async function syncRowPolicies(db, { schema, table, cols }) {
  const t = `${id(schema)}.${id(table)}`;
  cols ||= await tableColumns(db, { schema, table });
  const rules = new Map((await db.query(`SELECT group_role, row_rule FROM tabella.access_limits WHERE schema_name = $1 AND table_name = $2 AND row_rule IS NOT NULL AND level <> 'none'`, [schema, table])).rows.map(r => [r.group_role, r.row_rule]));
  for (const p of (await db.query(`SELECT policyname FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND policyname LIKE 'tabella\\_%'`, [schema, table])).rows)
    await db.query(`DROP POLICY ${id(p.policyname)} ON ${t}`);
  if (!rules.size) { await db.query(`ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`); return; }
  const grantees = (await db.query(`SELECT DISTINCT coalesce(r.rolname, 'public') AS role FROM (
      SELECT (aclexplode(c.relacl)).grantee AS g, c.relowner FROM pg_class c WHERE c.oid = $1::regclass
      UNION ALL SELECT (aclexplode(a.attacl)).grantee, c.relowner FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.attrelid = $1::regclass AND a.attacl IS NOT NULL
    ) x LEFT JOIN pg_roles r ON r.oid = x.g WHERE x.g <> x.relowner`, [t])).rows.map(r => r.role);
  for (const role of grantees) {
    const rule = rules.get(role), cond = rule ? ruleSql(rule, cols) : 'true';
    const name = 'tabella_' + crypto.createHash('sha256').update(role).digest('hex').slice(0, 12);
    await db.query(`CREATE POLICY ${id(name)} ON ${t} AS PERMISSIVE FOR ALL TO ${role === 'public' ? 'PUBLIC' : id(role)} USING (${cond}) WITH CHECK (${cond})`);
  }
  await db.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
}

// Builders: people who may shape a workspace (its tables and fields) without being administrators. Like every other
// right it is membership of a PostgreSQL role, one per workspace, which itself holds no privileges: the server
// checks membership before it does structural work on its administrator connection.
export const builderRole = (prefix, schema) => `${prefix}b_${schema}`.slice(0, 63);
export async function buildersOf(db, { prefix, schema }) {
  return (await db.query(`SELECT u.id, u.name, u.email FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
    JOIN tabella_auth."user" u ON u."pgRole" = r.rolname WHERE g.rolname = $1 ORDER BY lower(u.name)`, [builderRole(prefix, schema)])).rows;
}
export async function buildsIn(db, { prefix, role, schemas }) {
  if (!role || !schemas.length) return [];
  const mine = new Set((await db.query(`SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1`, [role])).rows.map(r => r.rolname));
  return schemas.filter(s => mine.has(builderRole(prefix, s)));
}
export async function dropBuilders(db, { prefix, schema }) {
  const g = builderRole(prefix, schema);
  if (await roleExists(db, g)) await db.query(`DROP ROLE ${id(g)}`);
}
