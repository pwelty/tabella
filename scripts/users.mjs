// SPDX-License-Identifier: AGPL-3.0-or-later
// Account administration. Each account gets its own NOLOGIN PostgreSQL role; what it can see and change comes
// from the groups (ordinary PG roles holding GRANTs) it belongs to.
//
//   node --env-file=.env scripts/users.mjs add <email> "<Name>" [--groups art_editor,other]
//   node --env-file=.env scripts/users.mjs password <email>      new random password, signs out everywhere
//   node --env-file=.env scripts/users.mjs disable <email>       server can no longer act as this account
//   node --env-file=.env scripts/users.mjs enable <email>
//   node --env-file=.env scripts/users.mjs list
//
// Needs ADMIN_DATABASE_URL (a role with CREATEROLE) and DATABASE_URL (its user is the server's login role).
import pg from 'pg';
import crypto from 'node:crypto';
import { makeAuth, createAccount, setPassword, endSessions } from '../src/auth.mjs';
import { ensureBase, provisionAccountRole, enableAccountRole, disableAccountRole } from '../src/access.mjs';

const prefix = process.env.TABELLA_ROLE_PREFIX || 'tabella_';
const authenticator = new URL(process.env.DATABASE_URL).username;
const newPassword = () => crypto.randomBytes(12).toString('base64url');
const [cmd, email, ...rest] = process.argv.slice(2);
const flag = name => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : undefined; };

const auth = makeAuth({ connectionString: process.env.ADMIN_DATABASE_URL, secret: process.env.BETTER_AUTH_SECRET || crypto.randomBytes(32).toString('hex'), baseURL: 'http://localhost', quiet: true });
const db = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await db.connect();
const roleOf = async e => (await db.query(`SELECT "pgRole" AS role FROM tabella_auth."user" WHERE email=$1`, [e.toLowerCase()])).rows[0]?.role;
try {
  if (cmd === 'add') {
    const name = rest.find(x => !x.startsWith('--') && x !== flag('groups'));
    if (!email || !name) throw new Error('Usage: add <email> "<Name>" [--groups a,b]');
    const groups = (flag('groups') || '').split(',').map(s => s.trim()).filter(Boolean);
    await db.query('BEGIN');
    await ensureBase(db, { prefix });
    const role = await provisionAccountRole(db, { prefix, authenticator, email, groups });
    await db.query('COMMIT');
    const password = process.env.TABELLA_NEW_PASSWORD || newPassword();
    await createAccount(auth, { email, name, password, pgRole: role });
    console.log(`Account ${email} created with database role ${role}${groups.length ? ` (groups: ${groups.join(', ')})` : ''}.`);
    if (!process.env.TABELLA_NEW_PASSWORD) console.log(`Temporary password: ${password}`);
  } else if (cmd === 'password') {
    const password = newPassword();
    await setPassword(auth, email, password);
    console.log(`New password for ${email}: ${password}`);
  } else if (cmd === 'disable' || cmd === 'enable') {
    const role = await roleOf(email);
    if (!role) throw new Error(`No account for ${email}.`);
    if (cmd === 'disable') { await disableAccountRole(db, { role, authenticator }); await endSessions(auth, email); }
    else await enableAccountRole(db, { role, authenticator });
    console.log(`${email} ${cmd}d (role ${role}).`);
  } else if (cmd === 'list') {
    const r = await db.query(`SELECT u.email, u.name, u."pgRole" AS role,
      pg_has_role($1, u."pgRole", 'SET') AS enabled,
      (SELECT string_agg(g.rolname, ', ' ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = u."pgRole") AS groups
      FROM tabella_auth."user" u ORDER BY u.email`, [authenticator]);
    console.table(r.rows);
  } else throw new Error('Commands: add, password, disable, enable, list');
} catch (e) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(e.message); process.exitCode = 1;
} finally { await db.end(); await auth.pool.end(); }
