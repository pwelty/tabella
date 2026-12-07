// SPDX-License-Identifier: AGPL-3.0-or-later
// Agents are people too. When a person approves an agent they choose what it gets, as for a person:
//   me    it acts as them (their own PostgreSQL role);
//   read  it acts as them, but every call is a read-only transaction and it is offered only the tools that read;
//   own   access of its own: a PostgreSQL role of its own (<prefix>a_<hash>), a member of only the groups chosen,
//         so the groups' table levels, hidden fields and row rules apply to it exactly as to a person in them.
// An agent never holds more than its person: they can only give it groups they are in themselves (an administrator
// may give any group), and on every call any group its person has since left is taken from it.
import crypto from 'node:crypto';
import pg from 'pg';
import { ensureRole, addToGroup, removeFromGroup, groupsOf, listGroups, enableAccountRole, removeAccountRole } from './access.mjs';

const fail = (m, status = 422) => Object.assign(new Error(m), { status });
export const agentRoleName = (prefix, userId, clientId) => `${prefix}a_${crypto.createHash('sha256').update(`${userId}\n${clientId}`).digest('hex').slice(0, 16)}`;

export function makeAgents({ adminPool, authPool, prefix, authenticator }) {
  // The groups a person may hand to an agent, with their names.
  async function offer(user) {
    if (!adminPool) return [];
    const all = await listGroups(adminPool, { prefix });
    if (user.role === 'admin') return all.map(g => ({ role: g.role, label: g.label }));
    const mine = new Set(user.pgRole ? await groupsOf(adminPool, { role: user.pgRole, prefix }) : []);
    return all.filter(g => mine.has(g.role)).map(g => ({ role: g.role, label: g.label }));
  }
  const agents = {
    offer,
    // Record the choice for this agent; for "own", make or update its role and set its groups to exactly these.
    async choose(user, clientId, { mode, groups = [] }) {
      if (!['me', 'read', 'own'].includes(mode)) throw fail('Choose what the agent may do.');
      let role = null;
      if (mode === 'own') {
        if (!adminPool) throw fail('Access of its own needs ADMIN_DATABASE_URL on the server.', 503);
        const allowed = new Set((await offer(user)).map(g => g.role)), chosen = [...new Set((Array.isArray(groups) ? groups : []).map(String))];
        if (!chosen.length) throw fail('Choose at least one group for the agent.');
        if (chosen.some(g => !allowed.has(g))) throw fail('You can only give an agent groups you are in yourself.', 403);
        role = agentRoleName(prefix, user.id, clientId);
        const c = await adminPool.connect();
        try {
          await c.query('BEGIN');
          await ensureRole(c, role);
          await c.query(`COMMENT ON ROLE ${pg.escapeIdentifier(role)} IS ${pg.escapeLiteral(`Agent of ${user.email}`)}`);
          await c.query(`GRANT ${pg.escapeIdentifier(prefix + 'user')} TO ${pg.escapeIdentifier(role)} WITH INHERIT TRUE, SET FALSE`);
          const had = await groupsOf(c, { role, prefix });
          for (const g of had) if (!chosen.includes(g)) await removeFromGroup(c, { role, group: g });
          for (const g of chosen) if (!had.includes(g)) await addToGroup(c, { role, group: g });
          await enableAccountRole(c, { role, authenticator });
          await c.query('COMMIT');
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      } else await agents.forget(user.id, clientId, { keepChoice: true });
      await authPool.query(`INSERT INTO tabella_auth.agent_access ("userId", "clientId", read_only, agent_role) VALUES ($1, $2, $3, $4)
        ON CONFLICT ("userId", "clientId") DO UPDATE SET read_only = EXCLUDED.read_only, agent_role = EXCLUDED.agent_role, "updatedAt" = now()`, [user.id, clientId, mode === 'read', role]);
      return { mode, groups: mode === 'own' ? groups : [] };
    },
    // Before each call: an agent of its own loses any group its person is no longer in (administrators excepted).
    async trim(person, role) {
      if (!adminPool || person.role === 'admin') return;
      const mine = new Set(person.pgRole ? await groupsOf(adminPool, { role: person.pgRole, prefix }) : []);
      for (const g of await groupsOf(adminPool, { role, prefix })) if (!mine.has(g)) await removeFromGroup(adminPool, { role, group: g });
    },
    async groups(role) { return adminPool && role ? groupsOf(adminPool, { role, prefix }) : []; },
    // Disconnecting: the agent's own role goes (or is disabled if something depends on it), and its choice with it.
    async forget(userId, clientId, { keepChoice = false } = {}) {
      const r = (await authPool.query(`SELECT agent_role FROM tabella_auth.agent_access WHERE "userId" = $1 AND "clientId" = $2`, [userId, clientId])).rows[0];
      if (r?.agent_role && adminPool) { const c = await adminPool.connect(); try { await c.query('BEGIN'); await removeAccountRole(c, { role: r.agent_role, authenticator }); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } }
      if (!keepChoice) await authPool.query(`DELETE FROM tabella_auth.agent_access WHERE "userId" = $1 AND "clientId" = $2`, [userId, clientId]);
    },
  };
  return agents;
}
