// SPDX-License-Identifier: AGPL-3.0-or-later
// The MCP server: tools an agent uses to read and change Tabella data. Every call runs in its own transaction as the
// PostgreSQL role of the person who approved the agent (from the OAuth token), with tabella.source = 'mcp', so the
// agent sees and changes exactly what that person may, and history shows it came through an agent.
// To give an agent less than yourself: approve it to read only (the consent page), or make it its own account with
// narrower groups and approve it as that account.
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { discover } from './catalog.mjs';
import { listRows, getRow, insertRow, updateRow, deleteRow, upsertRow, addLink, removeLink, pgMessage, UserError } from './data.mjs';
import { buildsIn } from './access.mjs';
import { createTable, addField } from './build.mjs';
import { vote } from './votes.mjs';

const text = obj => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] });
const fail = e => ({ isError: true, content: [{ type: 'text', text: pgMessage(e) || e.message || 'Something went wrong.' }] });

export function makeMcpHandler({ db, userById, schemas, adminPool = null, prefix = '', invalidate = () => {}, comments = () => null, viewsOf = (t, rows) => rows, ai = null, agents = null }) {
  // Run fn as the person behind the token, in one transaction.
  async function asUser(authInfo, fn) {
    const user = await userById(authInfo?.extra?.userId, authInfo?.clientId);
    if (!user?.pgRole || user.banned) throw new UserError('This agent’s account is disabled or has no access.', 403);
    // Disconnecting an agent (My account) removes its consent; tokens already issued stop working at once.
    if (!user.consented) throw new UserError('This agent was disconnected. Connect it again from your agent to continue.', 403);
    // An agent with access of its own acts as its own role, never as more than its person (src/agents.mjs).
    if (user.agent_role) await agents?.trim(user, user.agent_role);
    // The history names the agent whichever way it was connected, as the consent page promises.
    const actor = `${user.email} (agent: ${user.agent_name || 'unnamed'})`;
    const as = user.agent_role ? { ...user, pgRole: user.agent_role, role: 'agent', actor } : { ...user, actor };
    const client = await db.connect();
    try {
      await client.query(user.read_only ? 'BEGIN READ ONLY' : 'BEGIN'); // an agent approved to read only: PostgreSQL refuses every write
      await client.query("SELECT set_config('role', $1, true)", [as.pgRole]);
      await client.query("SELECT set_config('tabella.actor', $1, true), set_config('tabella.source', 'mcp', true)", [as.actor]);
      const after = [];
      const r = await fn(client, await discover(client, { schemas }), as, after);
      await client.query('COMMIT');
      for (const job of after) await Promise.resolve(job()).catch(e => console.error('mcp after commit', e.message)); // notices, once it is really saved
      return r;
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  }
  const tableOf = (cat, name) => {
    const t = cat.tables[name] || Object.values(cat.tables).find(x => !x.isJunction && (x.name === name || x.label.toLowerCase() === String(name).toLowerCase()));
    if (!t || t.isJunction) throw new UserError(`No table “${name}” that you can read. Use tabella_schema with action "tables" to see them.`, 404);
    return t;
  };
  const describe = t => ({
    table: t.key, label: t.label, id_field: t.idColumn, read_only: t.readOnlyReason || false, can_add: !t.readOnlyReason && t.can_insert, can_delete: !t.readOnlyReason && t.can_delete,
    fields: t.columns.filter(c => !c.hidden).map(c => ({ name: c.name, label: c.label, type: c.kind, editable: !!c.editable, ...(c.options?.length ? { options: c.options.map(o => o.value) } : {}), ...(c.ref ? { links_to: c.ref } : {}), ...(c.formula ? { formula: c.formula } : {}), ...(c.description ? { description: c.description } : {}) })),
  });
  // Agents see links as lists of {id, label}; strip noise such as file URLs to the remote source.
  const clean = row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Array.isArray(v) && v[0]?.name && 'mime_type' in v[0] ? v.map(f => ({ name: f.visible_name || f.name, type: f.mime_type })) : v]));

  // The tools are shaped for a model rather than one per endpoint (see docs/ARCHITECTURE.md, "Agents"): four tools,
  // each with a required action, read and write kept apart. An agent only sees the tools its person can use: write
  // tools appear when they can change some table, building tools when they build somewhere, so a person who can only
  // read hands their agent read tools alone. PostgreSQL still decides every call.
  const id = z.coerce.string().describe('a record id');
  const condition = z.object({ field: z.string(), op: z.enum(['contains', 'not_contains', 'is', 'is_not', 'empty', 'not_empty', 'gt', 'lt', 'has', 'has_not', 'duplicate']), value: z.union([z.string(), z.number(), z.boolean()]).optional() });
  const cond = f => ({ column: f.field, op: f.op, value: f.value ?? '' });
  const viewsFor = async (client, t) => viewsOf(t, (await client.query('SELECT id, name, type, position, config FROM tabella.views WHERE schema_name = $1 AND table_name = $2 ORDER BY position, id', [t.schema, t.name])).rows);
  const linkName = (t, f) => { const c = t.columns.find(x => x.kind === 'link' && (x.name === f || x.label.toLowerCase() === String(f).toLowerCase())); if (!c) throw new UserError(`No link field “${f}” on ${t.label}.`, 404); return c.name; };
  const needs = (v, what, action) => { if (v === undefined || v === null || v === '') throw new UserError(`The ${action} action needs ${what}.`); return v; };
  const commentsOf = async (client, t, rowId) => (await client.query('SELECT id, author_name, body, created_at FROM tabella.comments WHERE schema_name = $1 AND table_name = $2 AND row_id = $3 ORDER BY id', [t.schema, t.name, String(rowId)])).rows.map(r => ({ id: Number(r.id), author: r.author_name, body: r.body, at: r.created_at }));
  // Structure: for administrators, and for a workspace's builders in their workspace. The change itself is made on
  // the administrator connection, as in the app, after checking the person may.
  const mayBuild = async (user, cat, schema) => {
    if (!adminPool) throw new UserError('Building needs ADMIN_DATABASE_URL on the server.', 503);
    if (!cat.workspaces.some(w => w.name === schema)) throw new UserError(`No workspace “${schema}” that you can open. Use tabella_schema with action "tables".`, 404);
    if (user.role !== 'admin' && !(await buildsIn(adminPool, { prefix, role: user.pgRole, schemas: [schema] })).length) throw new UserError('You can’t change the structure of this workspace. An administrator can make you one of its builders.', 403);
  };

  const factory = async ctx => {
    // What this person may do decides which tools the agent is offered.
    const can = await asUser(ctx.authInfo, async (client, cat, user) => user.read_only ? { write: false, build: false } : ({
      write: Object.values(cat.tables).some(t => !t.isJunction && !t.readOnlyReason && (t.can_insert || t.can_update || t.can_delete)),
      build: !!adminPool && (user.role === 'admin' || (await buildsIn(adminPool, { prefix, role: user.pgRole, schemas: cat.workspaces.map(w => w.name) })).length > 0),
    })).catch(() => ({ write: false, build: false })); // a refused token still gets the read tools, which answer with the reason
    const server = new McpServer({ name: 'tabella', version: '2.0.0' }, { instructions: [
      'Tabella keeps spreadsheet-style tables in PostgreSQL. You see and change exactly what the person who connected you may.',
      'Start with tabella_schema (action "tables", then "describe") to learn the tables and their fields.',
      'Shared arguments: table is a table key "workspace.table" (a table\'s name or label also works); id is a record id; values maps field names (not labels) to values: text, numbers, dates as YYYY-MM-DD, lists for multiple selects.',
    ].join(' ') });
    const tool = (name, description, input, fn, annotations) => server.registerTool(name, { description, inputSchema: z.object(input), annotations },
      async (args) => { try { return text(await asUser(ctx.authInfo, (client, cat, user, after) => fn(args, client, cat, user, after))); } catch (e) { return fail(e); } });

    tool('tabella_schema', 'Learn the structure. action "tables": the workspaces and tables you can read. action "describe": a table\'s fields (names, labels, types, options, links) and whether you can edit, add or delete. action "views": a table\'s saved views with their filters and order.', {
      action: z.enum(['tables', 'describe', 'views']), table: z.string().optional().describe('for describe and views'),
    }, async ({ action, table }, client, cat) => {
      if (action === 'tables') return cat.workspaces.map(w => ({ workspace: w.name, label: w.label, tables: w.tables.map(k => ({ table: k, label: cat.tables[k].label, read_only: cat.tables[k].readOnlyReason || false })) }));
      const t = tableOf(cat, needs(table, 'a table', action));
      if (action === 'describe') return describe(t);
      return (await viewsFor(client, t)).map(v => ({ id: Number(v.id), name: v.name, type: v.type, filters: v.config.filters || [], match: v.config.match || 'and', sort: v.config.sort || [] }));
    }, { readOnlyHint: true });

    tool('tabella_records', 'Read records. With id: that one record, and its comments when comments is true. Without id: a search, with free text (query), filters (a filter may be a group with its own match), a saved view to start from, sort, and paging (limit up to 200, offset; next_offset says where to continue).', {
      table: z.string(), id: id.optional(), comments: z.boolean().optional(), query: z.string().optional(),
      filters: z.array(z.union([condition, z.object({ match: z.enum(['and', 'or']), filters: z.array(condition) })])).optional(),
      match: z.enum(['and', 'or']).optional().describe('how the filters combine; and when left out'), view: z.string().optional().describe('a saved view\'s id or name: its filters and order apply'),
      sort: z.object({ field: z.string(), direction: z.enum(['asc', 'desc']).optional() }).optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional(),
    }, async ({ table, id: rowId, comments: withComments, query, filters, match, view, sort, limit, offset }, client, cat) => {
      const t = tableOf(cat, table);
      if (rowId !== undefined) {
        const row = await getRow(client, cat, t, rowId);
        if (!row) throw new UserError('No such record.', 404);
        return withComments ? { record: clean(row), comments: await commentsOf(client, t, rowId) } : clean(row);
      }
      let mine = (filters || []).map(f => f.filters ? { match: f.match, filters: f.filters.map(cond) } : cond(f)), how = match === 'or' ? 'or' : 'and';
      let order = sort ? [{ column: sort.field, dir: sort.direction || 'asc' }] : [];
      if (view !== undefined) {
        const v = (await viewsFor(client, t)).find(x => String(x.id) === String(view) || x.name.toLowerCase() === String(view).toLowerCase());
        if (!v) throw new UserError(`No view “${view}” on ${t.label}. Use tabella_schema with action "views".`, 404);
        const group = (list, m) => !list.length ? [] : m === 'or' ? (list.some(f => f.filters) ? null : [{ match: 'or', filters: list }]) : list;
        const a = group(v.config.filters || [], v.config.match || 'and'), b = group(mine, how);
        if (!a || !b) throw new UserError('That view (or your filters) mixes “or” with groups, so the two can’t be combined. Use the view alone, or your filters alone.', 422);
        mine = [...a, ...b]; how = 'and'; if (!order.length) order = v.config.sort || [];
      }
      const r = await listRows(client, cat, t, { search: query || '', filters: mine, match: how, sort: order, limit: limit || 50, offset: offset || 0 });
      return { table: t.key, total_in_table: r.total, matching: r.matching, returned: r.rows.length, next_offset: r.next, records: r.rows.map(clean) };
    }, { readOnlyHint: true });

    if (can.write) {
      const values = z.record(z.string(), z.any());
      const change = z.discriminatedUnion('action', [
        z.object({ action: z.literal('create'), values }),
        z.object({ action: z.literal('update'), id, values }).describe('only the fields given change'),
        z.object({ action: z.literal('upsert'), match: z.array(z.string()).min(1).describe('fields that identify the record, e.g. ["email"]'), values }).describe('updates the one record whose match fields equal values; creates it when there is none'),
        z.object({ action: z.literal('delete'), id }).describe('its links to other records go too'),
        z.object({ action: z.literal('link'), id, link_field: z.string(), target_id: id }),
        z.object({ action: z.literal('unlink'), id, link_field: z.string(), target_id: id }),
        z.object({ action: z.literal('comment'), id, body: z.string().min(1).max(5000) }).describe('as the person; followers are told'),
        z.object({ action: z.enum(['vote', 'unvote']), id, field: z.string() }).describe('the person\'s own vote in a votes field'),
        z.object({ action: z.literal('generate'), id, field: z.string() }).describe('an AI field writes itself from the record'),
      ]);
      tool('tabella_write', 'Change records in one table: up to 200 changes, made together in one transaction, so either all happen or none (the error names the one that failed). Each change has an action: create, update, upsert, delete, link, unlink, comment, vote, unvote or generate (fills an AI field).', {
        table: z.string(), changes: z.array(change).min(1).max(200),
      }, async ({ table, changes }, client, cat, user, after) => {
        const t = tableOf(cat, table), out = [];
        for (const [i, ch] of changes.entries()) {
          try {
            if (ch.action === 'create') out.push({ created: clean(await insertRow(client, cat, t, ch.values)) });
            else if (ch.action === 'update') out.push({ updated: clean(await updateRow(client, cat, t, ch.id, ch.values, {})) });
            else if (ch.action === 'upsert') { const r = await upsertRow(client, cat, t, ch.match, ch.values); out.push({ [r.action]: clean(r.row) }); }
            else if (ch.action === 'delete') { await deleteRow(client, cat, t, ch.id); out.push({ deleted: ch.id }); }
            else if (ch.action === 'link') out.push({ linked: clean(await addLink(client, cat, t, ch.id, linkName(t, ch.link_field), ch.target_id)) });
            else if (ch.action === 'unlink') out.push({ unlinked: clean(await removeLink(client, cat, t, ch.id, linkName(t, ch.link_field), ch.target_id)) });
            else if (ch.action === 'comment') {
              const row = await getRow(client, cat, t, ch.id), api = comments();
              if (!row) throw new UserError('No such record.', 404);
              if (!api) throw new UserError('Comments aren’t available on this server.', 503);
              const r = await api.postComment(client, t, row, ch.id, user, { body: ch.body }); after.push(r.after); out.push({ commented: r.id });
            } else if (ch.action === 'vote' || ch.action === 'unvote') {
              const c = t.columns.find(x => x.kind === 'votes' && (x.name === ch.field || x.label.toLowerCase() === ch.field.toLowerCase()));
              if (!c) throw new UserError(`No votes field “${ch.field}” on ${t.label}.`, 404);
              out.push({ [ch.action === 'vote' ? 'voted' : 'unvoted']: clean(await vote(client, cat, t, ch.id, c.name, ch.action === 'vote', user)) });
            } else if (ch.action === 'generate') {
              if (!ai) throw new UserError('AI fields aren’t available on this server.', 503);
              const c = t.columns.find(x => x.ai && (x.name === ch.field || x.label.toLowerCase() === ch.field.toLowerCase()));
              if (!c) throw new UserError(`No AI field “${ch.field}” on ${t.label}.`, 404);
              out.push({ generated: clean(await ai.generate({ db: client, cat, t, column: c.name, id: ch.id, actor: user.email })) });
            }
          } catch (e) { throw new UserError(`Change #${i + 1} (${ch.action}): ${(pgMessage(e) || e.message).replace(/ ?Nothing was saved\.$/, '')} Nothing in this call was saved.`, e.status || 422); }
        }
        return out;
      }, { destructiveHint: true });
    }

    if (can.build) {
      tool('tabella_build', 'Change the structure, for administrators and a workspace\'s builders. action "create_table": a new table in a workspace, starting with a Name field. action "add_field": a field on a table. Field types: text, long_text, number, currency, date, checkbox, single_select and multiple_select (give options), email, url, person, people, attachment, formula (give formula, e.g. "{Price} * {Qty}"), ai (give prompt, e.g. "Describe {Name} in one line"), link (give target, a table in the same workspace), votes (one per person), created_time, modified_time, autonumber.', {
        action: z.enum(['create_table', 'add_field']), workspace: z.string().optional().describe('for create_table'), table: z.string().optional().describe('for add_field'),
        label: z.string().min(1).max(80), type: z.string().optional().describe('for add_field'), options: z.array(z.string()).optional(), formula: z.string().optional(), prompt: z.string().optional(), target: z.string().optional(),
      }, async ({ action, workspace, table, label, type, options, formula, prompt, target }, _client, cat, user, after) => {
        if (action === 'create_table') {
          await mayBuild(user, cat, needs(workspace, 'a workspace', action));
          const r = await createTable(adminPool, { schema: workspace, label }); after.push(invalidate); invalidate(); return r;
        }
        const t = tableOf(cat, needs(table, 'a table', action)); await mayBuild(user, cat, t.schema);
        needs(type, 'a type', action);
        if (['lookup', 'rollup', 'count', 'button'].includes(type)) throw new UserError('Lookup, rollup, count and button fields are set up in the app.');
        const other = type === 'link' ? tableOf(cat, needs(target, 'a target table', 'link field')) : null;
        if (other) await mayBuild(user, cat, other.schema);
        const r = await addField(adminPool, { t, target: other, cat, label, type, prompt, options: type === 'formula' ? { formula } : options });
        after.push(invalidate); invalidate();
        return { added: label, field: r.column, type };
      }, { destructiveHint: false });
    }
    return server;
  };
  return createMcpHandler(factory, { onerror: e => console.error('mcp', e.message) });
}
