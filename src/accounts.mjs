// SPDX-License-Identifier: AGPL-3.0-or-later
// Account lifecycle around better-auth: provisioning each account's PostgreSQL role, instance settings,
// invitation/reset links (emailed when SMTP_URL is set, otherwise handed to the admin to pass on), first-run setup.
// Uses the administrator connection (ADMIN_DATABASE_URL) only for these steps; ordinary requests never touch it.
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { ensureBase, provisionAccountRole, enableAccountRole, disableAccountRole, removeAccountRole, groupsOf, addToGroup, removeFromGroup, listGroups } from './access.mjs';

export function makeAccounts({ adminPool, prefix, authenticator, smtpUrl, mailFrom }) {
  const mailer = smtpUrl ? nodemailer.createTransport(smtpUrl) : null;
  const lastLink = new Map(); // userId -> most recent link, so the admin screen can show it when there is no email
  const tx = async fn => {
    const c = await adminPool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  };
  const accounts = {
    mailer: !!mailer,
    // Sends one plain email when email is set up; says whether it did.
    async send({ to, subject, text }) { if (!mailer) return false; await mailer.sendMail({ from: mailFrom || 'Tabella <no-reply@localhost>', to, subject, text }); return true; },
    async sendLink({ user, url }) {
      lastLink.set(user.id, url);
      if (!mailer) return;
      const invite = /invite=1/.test(url);
      await mailer.sendMail({
        from: mailFrom || 'Tabella <no-reply@localhost>', to: user.email,
        subject: invite ? 'You’re invited to Tabella' : 'Reset your Tabella password',
        text: `${invite ? 'You have been invited to Tabella. Choose a password to get started:' : 'Use this link to choose a new password:'}\n\n${url}\n\nThe link works for 7 days. If you didn’t expect this, ignore it.`,
      });
    },
    takeLink(userId) { const u = lastLink.get(userId); lastLink.delete(userId); return u; },
    async settings() {
      const rows = (await adminPool.query('SELECT key, value FROM tabella.settings')).rows;
      return { signup: 'closed', default_groups: [], public_forms: false, google_fonts: true, ...Object.fromEntries(rows.map(r => [r.key, r.value])) };
    },
    async saveSetting(key, value) {
      if (!['signup', 'default_groups', 'public_forms', 'google_fonts'].includes(key)) throw new Error('Unknown setting.');
      await adminPool.query(`INSERT INTO tabella.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
    },
    async userCount() { return Number((await adminPool.query('SELECT count(*) FROM tabella_auth."user"')).rows[0].count); },
    async ensureBase() { await tx(c => ensureBase(c, { prefix })); },
    // Creates (or re-applies) the account's role and records it on the account.
    async provision(user, groups = []) {
      const role = await tx(async c => {
        await ensureBase(c, { prefix });
        const r = await provisionAccountRole(c, { prefix, authenticator, email: user.email, groups });
        await c.query(`UPDATE tabella_auth."user" SET "pgRole" = $1 WHERE id = $2`, [r, user.id]);
        return r;
      });
      return role;
    },
    async setEnabled(user, enabled) {
      if (!user.pgRole) return;
      await tx(c => (enabled ? enableAccountRole : disableAccountRole)(c, { role: user.pgRole, authenticator }));
    },
    async removeRole(user) { return user.pgRole ? tx(c => removeAccountRole(c, { role: user.pgRole, authenticator })) : 'dropped'; },
    async groupsOf(user) { return user.pgRole ? groupsOf(adminPool, { role: user.pgRole, prefix }) : []; },
    async setGroups(user, groups) {
      const known = new Set((await listGroups(adminPool, { prefix })).map(g => g.role));
      if (groups.some(g => !known.has(g))) throw new Error('Unknown group.');
      await tx(async c => {
        const current = await groupsOf(c, { role: user.pgRole, prefix });
        for (const g of current.filter(g => !groups.includes(g))) await removeFromGroup(c, { role: user.pgRole, group: g });
        for (const g of groups.filter(g => !current.includes(g))) await addToGroup(c, { role: user.pgRole, group: g });
      });
    },
    async user(id) { return (await adminPool.query(`SELECT * FROM tabella_auth."user" WHERE id = $1`, [id])).rows[0]; },
    async userByEmail(email) { return (await adminPool.query(`SELECT * FROM tabella_auth."user" WHERE email = $1`, [String(email).toLowerCase()])).rows[0]; },
    async list() {
      return (await adminPool.query(`SELECT u.id, u.name, u.email, u.role, u.banned, u."pgRole", u."createdAt", coalesce(u."twoFactorEnabled", false) AS "twoFactor",
          (SELECT max(s."updatedAt") FROM tabella_auth.session s WHERE s."userId" = u.id) AS "lastActive",
          EXISTS (SELECT 1 FROM tabella_auth.account a WHERE a."userId" = u.id AND a.password IS NOT NULL AND a."updatedAt" > a."createdAt") OR
          EXISTS (SELECT 1 FROM tabella_auth.session s WHERE s."userId" = u.id) AS "hasSignedIn"
        FROM tabella_auth."user" u ORDER BY u.role = 'admin' DESC, lower(u.name)`)).rows;
    },
    newPassword: () => crypto.randomBytes(24).toString('base64url'),
  };
  return accounts;
}

// First-run: while there are no accounts, a one-time token (printed in the server log) lets someone create the
// first administrator. It changes on every start and stops working once any account exists.
export function makeSetupToken() { return crypto.randomBytes(18).toString('base64url'); }
