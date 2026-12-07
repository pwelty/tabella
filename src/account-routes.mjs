// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP routes for accounts. Public ones (sign-up, reset, first-run setup) are registered before the sign-in wall;
// signed-in ones (my account, admin) after it. Admin actions check the app role, then use the library's admin API
// for the account and the administrator database connection for the PostgreSQL role.
import pg from 'pg';
import { loginPage, signupPage, forgotPage, resetPage, setupPage, accountPage, usersPage, groupsPage, groupPage, settingsPage } from '../views-account.mjs';
import { createAccount } from './auth.mjs';
import { addDemo } from './demo.mjs';
import { listWorkspaces } from './workspace-admin.mjs';
import { listGroups, createGroup, deleteGroup, groupAccess, setTableAccess, businessTables, LEVELS, tableColumns, getLimits, RULE_OPS } from './access.mjs';
import { schemaTables } from './history.mjs';
import { syncedCopies } from './build.mjs';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const json = async c => { try { return await c.req.json(); } catch { throw new HttpError(400, 'Invalid request body.'); } };
const emailOk = e => typeof e === 'string' && /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(e.trim());
// On the machine itself (not behind a proxy), first-run setup needs no token: whoever sits at the Mac owns it.
// "On this machine": the connection comes from loopback, was addressed to loopback, and no proxy is in between. A
// reverse proxy on the same host also connects from loopback, so the Host and forwarding headers must agree too.
const isLocal = c => !process.env.TRUST_PROXY && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(c.env?.incoming?.socket?.remoteAddress)
  && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(c.req.header('host') || '')
  && !['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'via'].some(h => c.req.header(h));
const nameOk = n => typeof n === 'string' && n.trim().length >= 1 && n.trim().length <= 80;

export function registerPublicAccountRoutes(app, ctx) {
  const { auth, accounts } = ctx;
  const session = c => auth.api.getSession({ headers: c.req.raw.headers });

  app.get('/login', async c => {
    if (await session(c)) return c.redirect('/');
    if (ctx.setupToken() && !(await accounts.userCount())) return isLocal(c) ? c.redirect('/setup') : c.html(card('Set up', 'This Tabella has no accounts yet. Open it on the server itself, or use the setup link printed in the server log, to create the first administrator.'));
    const s = await accounts.settings();
    return c.html(loginPage({ signup: s.signup === 'open', mailer: accounts.mailer }));
  });
  app.get('/signup', async c => (await accounts.settings()).signup === 'open' ? c.html(signupPage()) : c.redirect('/login'));
  app.get('/forgot', c => c.html(forgotPage({ mailer: accounts.mailer })));
  app.get('/reset', c => c.html(resetPage({ token: c.req.query('token'), invite: c.req.query('invite') === '1', error: c.req.query('error') })));

  // Sign-up goes through the library only when the instance allows it; the new account then gets its role.
  app.post('/api/auth/sign-up/email', async c => {
    if ((await accounts.settings()).signup !== 'open') return c.json({ error: 'Sign-up is invitation only here. Ask an administrator.' }, 403);
    if (!ctx.adminPool) return c.json({ error: 'Sign-up needs ADMIN_DATABASE_URL on the server.' }, 503);
    const res = await ctx.forwardAuth(c);
    if (res.ok) {
      const body = await res.clone().json().catch(() => ({}));
      const user = body.user?.id ? await accounts.user(body.user.id) : null;
      if (user) await accounts.provision(user, (await accounts.settings()).default_groups || []);
    }
    return res;
  });

  // First administrator. Works only while no account exists, with the token printed at start-up.
  app.get('/setup', async c => {
    if (!ctx.setupToken() || (c.req.query('token') !== ctx.setupToken() && !isLocal(c)) || await accounts.userCount()) return c.redirect('/login');
    const schemas = [...new Set((await businessTables(ctx.adminPool)).map(t => t.schema))];
    return c.html(setupPage({ token: isLocal(c) ? ctx.setupToken() : c.req.query('token'), schemas }));
  });
  app.post('/setup', async c => {
    const b = await json(c);
    if (!ctx.setupToken() || b.token !== ctx.setupToken() || await accounts.userCount()) return c.json({ error: 'This setup link has expired. Restart the server for a new one, or sign in.' }, 403);
    if (!nameOk(b.name) || !emailOk(b.email) || typeof b.password !== 'string' || b.password.length < 10) return c.json({ error: 'Enter a name, an email and a password of 10 or more characters.' }, 422);
    const user = await createAccount(auth, { email: b.email.trim(), name: b.name.trim(), password: b.password, role: 'admin' });
    const groups = [];
    if (b.everything) {
      // A group with full access to every table that exists now, so the first admin can see the data at once.
      const group = await createGroup(ctx.adminPool, { prefix: ctx.prefix, label: 'Everything' });
      for (const t of await businessTables(ctx.adminPool)) await setTableAccess(ctx.adminPool, { group, schema: t.schema, table: t.name, level: 'full' }).catch(() => {});
      groups.push(group);
    }
    const account = await accounts.user(user.id);
    await accounts.provision(account, groups);
    if (b.demo) await addDemo(ctx.adminPool, { prefix: ctx.prefix, creatorRole: (await accounts.user(user.id)).pgRole, creatorId: user.id, actor: user.email }).catch(e => console.error('demo workspace:', e.message));
    ctx.clearSetupToken();
    return c.json({ ok: true });
  });
}

function card(title, text) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Tabella</title><link rel="stylesheet" href="/assets/style.css"></head><body class="login-body"><main class="login-card"><a class="brand" href="/"><span class="brand-mark">t</span>tabella</a><h1>${title}<span class="heading-dot">.</span></h1><p>${text}</p></main></body></html>`;
}

export function registerAccountRoutes(app, ctx) {
  const { auth, accounts } = ctx;
  const headers = c => c.req.raw.headers;
  const admin = c => {
    if (c.get('user').role !== 'admin') throw new HttpError(403, 'Only administrators can do that.');
    if (!ctx.adminPool) throw new HttpError(503, 'Admin actions need ADMIN_DATABASE_URL on the server.');
  };
  const target = async c => {
    const u = await accounts.user(c.req.param('id'));
    if (!u) throw new HttpError(404, 'No such account.');
    if (u.id === c.get('user').id) throw new HttpError(422, 'You can’t do that to your own account. Ask another administrator.');
    return u;
  };
  const linkFor = async (u, invite) => {
    await auth.api.requestPasswordReset({ body: { email: u.email, redirectTo: invite ? '/reset?invite=1' : '/reset' } });
    const link = accounts.takeLink(u.id);
    return accounts.mailer ? { emailed: true } : { link };
  };

  // Personal API keys (src/apikeys.mjs): listed, made (shown once) and deleted by their owner.
  app.get('/api/account/keys', async c => c.json(await ctx.apiKeys.list(c.get('user').id)));
  app.post('/api/account/keys', async c => { const b = await json(c); try { return c.json(await ctx.apiKeys.create(c.get('user').id, { name: b.name, readOnly: b.read_only, days: b.days }), 201); } catch (e) { throw new HttpError(e.status || 500, e.message); } });
  app.delete('/api/account/keys/:id', async c => c.json({ deleted: await ctx.apiKeys.remove(c.get('user').id, c.req.param('id')) }));
  app.get('/account', async c => {
    // Read straight from the sessions table: the auth library's own list refuses anyone who signed in more than a
    // day ago ("Session is not fresh"), which is most people most days. Only their own, and only those still valid.
    const sessions = (await auth.pool.query(`SELECT id, "userAgent", "ipAddress", "createdAt", "updatedAt", "expiresAt" FROM tabella_auth.session WHERE "userId" = $1 AND "expiresAt" > now() ORDER BY "updatedAt" DESC`, [c.get('user').id])).rows;
    const current = (await auth.api.getSession({ headers: headers(c) }))?.session?.id;
    const agents = (await auth.pool.query(`SELECT oc."clientId" AS client_id, cl.name, oc."createdAt" AS since, coalesce(aa.read_only, false) AS read_only, aa.agent_role FROM tabella_auth."oauthConsent" oc
      LEFT JOIN tabella_auth."oauthClient" cl ON cl."clientId" = oc."clientId" LEFT JOIN tabella_auth.agent_access aa ON aa."userId" = oc."userId" AND aa."clientId" = oc."clientId" WHERE oc."userId" = $1 ORDER BY oc."createdAt" DESC`, [c.get('user').id])).rows;
    for (const a of agents) a.groups = a.agent_role ? await ctx.agents.groups(a.agent_role) : [];
    const groupNames = Object.fromEntries((await ctx.agents.offer({ role: 'admin' })).map(g => [g.role, g.label]));
    for (const a of agents) a.groups = a.groups.map(g => groupNames[g] || g);
    return c.html(accountPage(c.get('user'), sessions.map(s => ({ ...s, current: s.id === current })).sort((a, b) => b.current - a.current), agents, await ctx.apiKeys.list(c.get('user').id), process.env.BETTER_AUTH_URL || `http://${c.req.header('host')}`, c.get('prefs')));
  });

  // Disconnect an agent: remove its consent and revoke its refresh tokens; the MCP endpoint checks consent on every call.
  app.delete('/api/account/agents/:clientId', async c => {
    const uid = c.get('user').id, cid = c.req.param('clientId');
    await auth.pool.query(`DELETE FROM tabella_auth."oauthConsent" WHERE "userId" = $1 AND "clientId" = $2`, [uid, cid]);
    await ctx.agents.forget(uid, cid);
    await auth.pool.query(`UPDATE tabella_auth."oauthRefreshToken" SET revoked = now() WHERE "userId" = $1 AND "clientId" = $2 AND revoked IS NULL`, [uid, cid]).catch(() => {});
    return c.json({ ok: true });
  });

  // ---- admin pages ----
  const page = fn => async c => {
    if (c.get('user').role !== 'admin') return c.redirect('/account');
    return c.html(await fn(c));
  };
  app.get('/admin', page(async c => {
    const users = ctx.adminPool ? await accounts.list() : [];
    const groups = ctx.adminPool ? await listGroups(ctx.adminPool, { prefix: ctx.prefix }) : [];
    const groupsByUser = {};
    for (const u of users) groupsByUser[u.id] = await accounts.groupsOf(u);
    return usersPage(c.get('user'), { users, groups, groupsByUser, mailer: accounts.mailer, adminReady: !!ctx.adminPool });
  }));
  app.get('/admin/groups', page(async c => groupsPage(c.get('user'), { groups: await listGroups(ctx.adminPool, { prefix: ctx.prefix }) })));
  app.get('/admin/groups/:role', page(async c => {
    const group = (await listGroups(ctx.adminPool, { prefix: ctx.prefix })).find(g => g.role === c.req.param('role'));
    if (!group) return '<p>No such group.</p>';
    const members = (await accounts.list()).filter(u => u.pgRole);
    const inGroup = [];
    for (const u of members) if ((await accounts.groupsOf(u)).includes(group.role)) inGroup.push(u);
    return groupPage(c.get('user'), { group, access: await groupAccess(ctx.adminPool, { group: group.role }), members: inGroup });
  }));
  app.get('/admin/settings', page(async c => {
    const tracking = [];
    // Every workspace, not only the ones this administrator is a member of.
    for (const w of (await listWorkspaces(ctx.adminPool)).map(x => ({ name: x.schema, label: x.label }))) {
      const ts = (await schemaTables(ctx.adminPool, w.name)).filter(t => t.id_column);
      const n = ts.filter(t => t.tracked).length;
      tracking.push({ name: w.name, label: w.label, on: ts.length > 0 && n === ts.length, partial: n > 0 && n < ts.length });
    }
    return settingsPage(c.get('user'), { settings: await accounts.settings(), groups: await listGroups(ctx.adminPool, { prefix: ctx.prefix }), mailer: accounts.mailer, tracking });
  }));

  // ---- admin actions ----
  app.post('/api/admin/users', async c => {
    admin(c);
    const b = await json(c);
    if (!nameOk(b.name) || !emailOk(b.email)) throw new HttpError(422, 'Enter a name and a valid email address.');
    if (await accounts.userByEmail(b.email.trim())) throw new HttpError(409, 'That email already has an account.');
    const { user } = await auth.api.createUser({ headers: headers(c), body: { email: b.email.trim().toLowerCase(), name: b.name.trim(), password: accounts.newPassword(), role: b.role === 'admin' ? 'admin' : 'user' } });
    await accounts.provision(await accounts.user(user.id), Array.isArray(b.groups) ? b.groups : []);
    return c.json({ id: user.id, ...(await linkFor(user, true)) }, 201);
  });
  app.post('/api/admin/users/:id/link', async c => {
    admin(c);
    const u = await target(c);
    const signedIn = (await accounts.list()).find(x => x.id === u.id)?.hasSignedIn;
    return c.json(await linkFor(u, !signedIn));
  });
  // Someone lost their phone and their backup codes: an administrator turns two-step sign-in off for them.
  app.post('/api/admin/users/:id/two-factor/reset', async c => {
    admin(c);
    const u = await target(c);
    await auth.pool.query(`DELETE FROM tabella_auth."twoFactor" WHERE "userId" = $1`, [u.id]);
    await auth.pool.query(`UPDATE tabella_auth."user" SET "twoFactorEnabled" = false WHERE id = $1`, [u.id]);
    return c.json({ ok: true });
  });
  app.put('/api/admin/users/:id/role', async c => {
    admin(c);
    const u = await target(c), { role } = await json(c);
    await auth.api.setRole({ headers: headers(c), body: { userId: u.id, role: role === 'admin' ? 'admin' : 'user' } });
    return c.json({ ok: true });
  });
  app.post('/api/admin/users/:id/disable', async c => {
    admin(c);
    const u = await target(c);
    await accounts.setEnabled(u, false);               // the server can no longer act as them in PostgreSQL
    await auth.api.banUser({ headers: headers(c), body: { userId: u.id } }); // and they can't sign in; sessions end
    return c.json({ ok: true });
  });
  app.post('/api/admin/users/:id/enable', async c => {
    admin(c);
    const u = await target(c);
    await auth.api.unbanUser({ headers: headers(c), body: { userId: u.id } });
    await accounts.setEnabled(u, true);
    return c.json({ ok: true });
  });
  app.put('/api/admin/users/:id/groups', async c => {
    admin(c);
    const u = (await accounts.user(c.req.param('id')));
    if (!u?.pgRole) throw new HttpError(404, 'No such account.');
    const { groups } = await json(c);
    await accounts.setGroups(u, Array.isArray(groups) ? groups : []);
    ctx.invalidate();
    return c.json({ ok: true });
  });
  app.delete('/api/admin/users/:id', async c => {
    admin(c);
    const u = await target(c);
    await accounts.setEnabled(u, false);
    // Their agents with access of their own go first: roles of their own, which nothing else would remove.
    for (const { clientId } of (await auth.pool.query(`SELECT "clientId" FROM tabella_auth.agent_access WHERE "userId" = $1`, [u.id])).rows) await ctx.agents.forget(u.id, clientId);
    await auth.api.removeUser({ headers: headers(c), body: { userId: u.id } });
    return c.json({ ok: true, role: await accounts.removeRole(u) });
  });

  app.post('/api/admin/groups', async c => {
    admin(c);
    const { label } = await json(c);
    if (!nameOk(label)) throw new HttpError(422, 'Give the group a name.');
    try { return c.json({ role: await createGroup(ctx.adminPool, { prefix: ctx.prefix, label: label.trim() }) }, 201); }
    catch (e) { throw new HttpError(409, e.message); }
  });
  app.delete('/api/admin/groups/:role', async c => {
    admin(c);
    const g = (await listGroups(ctx.adminPool, { prefix: ctx.prefix })).find(x => x.role === c.req.param('role'));
    if (!g) throw new HttpError(404, 'No such group.');
    await deleteGroup(ctx.adminPool, { group: g.role });
    ctx.invalidate();
    return c.json({ ok: true });
  });
  app.put('/api/admin/groups/:role/access', async c => {
    admin(c);
    const g = (await listGroups(ctx.adminPool, { prefix: ctx.prefix })).find(x => x.role === c.req.param('role'));
    if (!g) throw new HttpError(404, 'No such group.');
    const { schema, table, level, limits } = await json(c);
    if (!LEVELS[level]) throw new HttpError(422, 'Unknown access level.');
    if (!(await businessTables(ctx.adminPool)).some(t => t.schema === schema && t.name === table)) throw new HttpError(404, 'No such table.');
    // A synced copy shows every row of its source (it is a view, read with its owner's rights). A table's first row
    // rule would not reach its copies, so it waits until they are gone (they can be synced again afterwards, knowingly).
    if (limits?.rowRule) {
      const ruled = (await ctx.adminPool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)`, [`${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(table)}`])).rows[0]?.relrowsecurity;
      const copies = ruled ? [] : await syncedCopies(ctx.adminPool, `${schema}.${table}`);
      if (copies.length) throw new HttpError(409, `This table has synced ${copies.length === 1 ? 'a copy' : 'copies'} (${copies.map(x => `“${x.label}” in ${x.schema_name}`).join(', ')}) that would keep showing every row, whatever the rule. Delete ${copies.length === 1 ? 'it' : 'them'} first; an administrator can sync again afterwards.`);
    }
    const client = await ctx.adminPool.connect();
    try {
      await client.query('BEGIN'); await client.query(`SET LOCAL lock_timeout = '5s'`);
      await setTableAccess(client, { group: g.role, schema, table, level, limits });
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e.code ? e : new HttpError(422, e.message); }
    finally { client.release(); }
    ctx.invalidate();
    return c.json({ ok: true });
  });
  // Field and row limits for one group on one table: the columns, what is set now, and the rule operators.
  app.get('/api/admin/groups/:role/limits', async c => {
    admin(c);
    const g = (await listGroups(ctx.adminPool, { prefix: ctx.prefix })).find(x => x.role === c.req.param('role'));
    const schema = c.req.query('schema'), table = c.req.query('table');
    if (!g || !(await businessTables(ctx.adminPool)).some(t => t.schema === schema && t.name === table)) throw new HttpError(404, 'No such group or table.');
    const columns = (await tableColumns(ctx.adminPool, { schema, table })).map(x => ({ name: x.name, label: x.label || x.name, type: x.type, kind: x.kind, pk: x.pk, generated: x.generated }));
    const lim = await getLimits(ctx.adminPool, { group: g.role, schema, table });
    return c.json({ columns, hidden: lim?.hidden || [], readonly: lim?.readonly || [], rowRule: lim?.row_rule || null, ops: RULE_OPS });
  });
  // The language model AI fields use (src/ai.mjs). The key goes in here and never comes back out.
  app.get('/api/admin/ai', async c => { admin(c); return c.json(await ctx.ai.view()); });
  app.put('/api/admin/ai', async c => { admin(c); try { return c.json(await ctx.ai.save(await json(c))); } catch (e) { throw new HttpError(e.status || 500, e.message); } });
  app.delete('/api/admin/ai', async c => { admin(c); await ctx.ai.remove(); return c.json({ removed: true }); });
  app.post('/api/admin/ai/test', async c => { admin(c); try { return c.json(await ctx.ai.test({ actor: c.get('user').email })); } catch (e) { throw new HttpError(e.status || 500, e.message); } });
  // Tabella's mailbox (src/mailbox.mjs). The password goes in here and never comes back out.
  app.get('/api/admin/mailbox', async c => { admin(c); return c.json({ mailbox: await ctx.mailbox.view(), ingest: { url: `${process.env.BETTER_AUTH_URL || ''}/hooks/mail`, key: ctx.mailKey } }); });
  app.put('/api/admin/mailbox', async c => { admin(c); try { return c.json({ mailbox: await ctx.mailbox.save(await json(c)) }); } catch (e) { throw new HttpError(e.status || 500, e.message); } });
  app.delete('/api/admin/mailbox', async c => { admin(c); await ctx.mailbox.remove(); return c.json({ removed: true }); });
  app.post('/api/admin/mailbox/test', async c => { admin(c); try { return c.json(await ctx.mailbox.test()); } catch (e) { throw new HttpError(e.status || 500, e.message); } });
  // Email keys (src/mailkeys.mjs): narrow access by email, given and taken back here.
  const keyError = e => { throw new HttpError(e.status || 500, e.message); };
  app.get('/api/admin/mail-keys', async c => { admin(c); return c.json({ ready: await ctx.mailbox.ready(), keys: await ctx.mailKeys.list(), tables: await ctx.mailKeys.choices() }); });
  app.post('/api/admin/mail-keys', async c => { admin(c); const b = await json(c); return c.json(await ctx.mailKeys.give({ to: b.to, tables: b.tables, days: b.days, note: typeof b.note === 'string' ? b.note : undefined, actor: c.get('user').email }).catch(keyError), 201); });
  app.delete('/api/admin/mail-keys/:id', async c => { admin(c); return c.json({ ended: await ctx.mailKeys.revoke(c.req.param('id')).catch(keyError) }); });
  app.post('/api/admin/mailbox/check', async c => { admin(c); return c.json({ read: await ctx.mailbox.poll() }); });
  app.put('/api/admin/settings', async c => {
    admin(c);
    const b = await json(c);
    if (b.signup !== undefined) await accounts.saveSetting('signup', b.signup === 'open' ? 'open' : 'closed');
    if (b.public_forms !== undefined) await accounts.saveSetting('public_forms', b.public_forms === true);
    if (b.google_fonts !== undefined) { await accounts.saveSetting('google_fonts', b.google_fonts === true); ctx.fontsChanged?.(); }
    if (b.default_groups !== undefined) {
      const known = new Set((await listGroups(ctx.adminPool, { prefix: ctx.prefix })).map(g => g.role));
      await accounts.saveSetting('default_groups', (Array.isArray(b.default_groups) ? b.default_groups : []).filter(g => known.has(g)));
    }
    return c.json({ ok: true });
  });
}
