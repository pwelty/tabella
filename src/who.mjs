// SPDX-License-Identifier: AGPL-3.0-or-later
// How a change in the history is told to people: who made it, and the way it came in. The history trigger records
// tabella.actor and tabella.source (src/history.mjs); an agent's changes carry its name in the actor, "(agent: …)".
const AGENT = / \(agent: (.*)\)$/;
export function viaWords(row) {
  switch (row.source) {
    case 'app': return '';
    case 'api': return ' through the API';
    case 'mcp': { const m = AGENT.exec(row.actor || ''); return ` through ${m ? m[1] : 'an agent'}`; }
    case 'automation': case 'form': case 'import': return ` by ${row.source}`;
    default: return ' (direct SQL)';
  }
}
// The person, without the agent part of the actor (that is said by viaWords).
export const actorName = row => String(row.actor || row.db_role || '').replace(AGENT, '');
