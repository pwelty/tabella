// SPDX-License-Identifier: AGPL-3.0-or-later
// Accounts and sessions come from better-auth (maintained library) with its admin plugin; tables live in schema
// `tabella_auth`. Authorization is PostgreSQL's: each account maps to a NOLOGIN role (user.pgRole) that the server
// switches to, per request, with SET LOCAL ROLE. Account roles are provisioned by src/accounts.mjs.
import { betterAuth } from 'better-auth';
import { admin, jwt, twoFactor } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';
import { getMigrations } from 'better-auth/db/migration';
import pg from 'pg';
import crypto from 'node:crypto';
import { KEYS_SQL } from './apikeys.mjs';

export const RESET_LINK_SECONDS = 7 * 24 * 60 * 60; // invitations and reset links last a week

// sendLink({ user, url }) receives invitation/reset links (see src/accounts.mjs: email if configured, else shown to the admin).
export function makeAuth({ connectionString, secret, baseURL, trustedOrigins = [], quiet = false, sendLink }) {
  if (!secret || secret.length < 32) throw new Error('The session secret must be at least 32 random characters.');
  const pool = new pg.Pool({ connectionString, max: 2, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000, options: '-c search_path=tabella_auth', application_name: 'tabella-auth' });
  pool.on('error', e => { if (!quiet) console.error('accounts database connection lost:', e.message); }); // a dropped idle connection is not fatal
  const auth = betterAuth({
    appName: 'Tabella',
    database: pool,
    secret,
    baseURL,
    trustedOrigins,
    telemetry: { enabled: false },
    ...(quiet ? { logger: { disabled: true } } : {}),
    emailAndPassword: {
      enabled: true, minPasswordLength: 10, autoSignIn: false,
      resetPasswordTokenExpiresIn: RESET_LINK_SECONDS, revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => { await sendLink?.({ user, url }); },
    },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    user: { additionalFields: { pgRole: { type: 'string', required: false, input: false } } },
    // OAuth 2.1 for MCP clients (ChatGPT, Claude): sign in here, approve on the consent page, and the agent acts as
    // that person (their PostgreSQL role). Dynamic client registration lets those clients register themselves;
    // nothing is granted until a person approves.
    disabledPaths: ['/token'],
    plugins: [
      admin({ defaultRole: 'user', adminRoles: ['admin'], bannedUserMessage: 'This account is disabled. Ask an administrator.' }),
      jwt({ disableSettingJwtHeader: true }),
      // Two-step sign-in with an authenticator app (TOTP) and ten one-time backup codes. Turning it on or off needs the password.
      twoFactor({ issuer: 'Tabella', backupCodeOptions: { amount: 10, length: 10 } }),
      mcp({
        loginPage: '/login', consentPage: '/consent', resource: `${baseURL.replace(/\/$/, '')}/mcp`,
        scopes: ['openid', 'profile', 'email', 'offline_access'],
        allowDynamicClientRegistration: true, allowUnauthenticatedClientRegistration: true, clientRegistrationDefaultApplicationType: 'infer',
      }),
    ],
    // Ten sign-in attempts a minute per address. The server sets x-forwarded-for itself from the socket
    // (see server.mjs), so rate limits are per client address.
    advanced: { ipAddress: { ipAddressHeaders: ['x-forwarded-for'] } },
    rateLimit: { enabled: true, window: 60, max: 60, customRules: { '/sign-in/email': { window: 60, max: 10 }, '/sign-up/email': { window: 60, max: 5 }, '/request-password-reset': { window: 60, max: 5 } } },
  });
  auth.pool = pool;
  return auth;
}

// Creates or updates better-auth's tables and the instance secret (run as the schema owner).
export async function migrateAuth(adminUrl, appRole) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query('CREATE SCHEMA IF NOT EXISTS tabella_auth');
    await admin.query(`COMMENT ON SCHEMA tabella_auth IS 'Tabella accounts and sessions (better-auth). Not business data.'`);
    // The session-signing secret, generated once per installation, so self-hosters don't have to invent one.
    await admin.query(`CREATE TABLE IF NOT EXISTS tabella_auth.instance (id boolean PRIMARY KEY DEFAULT true CHECK (id), secret text NOT NULL CHECK (length(secret) >= 32))`);
    await admin.query(`INSERT INTO tabella_auth.instance (secret) VALUES ($1) ON CONFLICT DO NOTHING`, [crypto.randomBytes(32).toString('hex')]);
  } finally { await admin.end(); }
  // quiet: before migrating, the library logs the (expected) missing tables as an error.
  const auth = makeAuth({ connectionString: adminUrl, secret: crypto.randomBytes(32).toString('hex'), baseURL: 'http://localhost', quiet: true });
  try {
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    await auth.pool.query(KEYS_SQL);
    // What each person let each agent do, chosen on the consent page: read only, or what they themselves may.
    await auth.pool.query(`CREATE TABLE IF NOT EXISTS tabella_auth.agent_access ("userId" text NOT NULL, "clientId" text NOT NULL, read_only boolean NOT NULL DEFAULT false,
      "updatedAt" timestamptz NOT NULL DEFAULT now(), PRIMARY KEY ("userId", "clientId"))`);
    // An agent with access of its own: its PostgreSQL role, a member of only the groups chosen for it (src/agents.mjs).
    await auth.pool.query(`ALTER TABLE tabella_auth.agent_access ADD COLUMN IF NOT EXISTS agent_role text`);
    // Themes used to live on the account row; they are per-person settings now (tabella.user_settings).
    if ((await auth.pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'tabella_auth' AND table_name = 'user' AND column_name = 'theme'`)).rowCount) {
      await auth.pool.query(`INSERT INTO tabella.user_settings (role, key, value) SELECT "pgRole", 'theme', to_jsonb(theme) FROM tabella_auth."user"
        WHERE theme IS NOT NULL AND theme <> '' AND "pgRole" IS NOT NULL ON CONFLICT DO NOTHING`);
      await auth.pool.query(`ALTER TABLE tabella_auth."user" DROP COLUMN theme`);
    }
  } finally { await auth.pool.end(); }
  if (appRole) {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      const r = pg.escapeIdentifier(appRole);
      await c.query(`REVOKE ALL ON SCHEMA tabella_auth FROM PUBLIC; GRANT USAGE ON SCHEMA tabella_auth TO ${r};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA tabella_auth TO ${r};
        REVOKE INSERT, UPDATE, DELETE ON tabella_auth.instance FROM ${r}`);
    } finally { await c.end(); }
  }
}

// The secret: BETTER_AUTH_SECRET if set, otherwise the one stored at migration.
export async function instanceSecret(pool) {
  if (process.env.BETTER_AUTH_SECRET) return process.env.BETTER_AUTH_SECRET;
  const r = await pool.query('SELECT secret FROM tabella_auth.instance').catch(() => ({ rows: [] }));
  if (!r.rows[0]) throw new Error('No session secret: set BETTER_AUTH_SECRET, or set ADMIN_DATABASE_URL so the server can create one.');
  return r.rows[0].secret;
}

// Server-side account creation (first administrator, scripts, tests). Provision the role separately.
export async function createAccount(auth, { email, name, password, pgRole, role = 'user' }) {
  const ctx = await auth.$context;
  const existing = await ctx.internalAdapter.findUserByEmail(email.toLowerCase());
  if (existing) throw new Error(`An account for ${email} already exists.`);
  const user = await ctx.internalAdapter.createUser({ email: email.toLowerCase(), name, emailVerified: true, pgRole, role });
  await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await ctx.password.hash(password) });
  return user;
}
export async function setPassword(auth, email, password) {
  const ctx = await auth.$context;
  const found = await ctx.internalAdapter.findUserByEmail(email.toLowerCase());
  if (!found) throw new Error(`No account for ${email}.`);
  await ctx.internalAdapter.updatePassword(found.user.id, await ctx.password.hash(password));
  await ctx.internalAdapter.deleteUserSessions(found.user.id);
  return found.user;
}
export async function endSessions(auth, email) {
  const ctx = await auth.$context;
  const found = await ctx.internalAdapter.findUserByEmail(email.toLowerCase());
  if (!found) throw new Error(`No account for ${email}.`);
  await ctx.internalAdapter.deleteUserSessions(found.user.id);
  return found.user;
}
