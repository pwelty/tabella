# Architecture

One Node process (Hono), one PostgreSQL database, a folder of attachments. No build step, no client framework: pages
are server-rendered HTML with HTMX fragments, the grid is Tabulator, behaviour is plain ESM JavaScript.

## A request

1. **Host and origin.** The `Host` header must be in `ALLOWED_HOSTS`. Writes need a same-origin `Origin`, except the
   cookie-free endpoints (OAuth token and registration, `/mcp`, `/api/v1/*` with a key, public forms `/f/*`).
2. **Who.** A browser session (better-auth, schema `tabella_auth`), a personal API key (`/api/v1`), an OAuth token
   (`/mcp`), a public form link (`/f/<token>`), or an automation's own role.
3. **One transaction as that person.** The server's login role holds no data rights. It takes a pooled connection,
   `BEGIN` (or `BEGIN READ ONLY` for a read-only key), `set_config('role', <person's role>, true)` and sets
   `tabella.actor` and `tabella.source`. Everything after runs with that role's privileges; PostgreSQL enforces grants,
   column privileges and row-level security. The transaction commits or rolls back, and the role ends with it.
4. **Discovery.** `src/catalog.mjs` reads the catalog as that role (cached per role for 15 seconds, cleared on any
   structure change): schemas become workspaces, readable tables and columns become tables and fields, single-column
   primary keys give row identity, foreign keys become linked-record fields, and junction tables (a primary key of two
   foreign keys) become link fields on both ends. Presentation metadata from schema `tabella` refines labels, kinds,
   order, widths and options; it never contradicts storage.
5. **Reads and writes.** `src/data.mjs` builds SQL from catalog identifiers (quoted) and parameters (cast to the
   column's type). Rows come in pages. An update applies only if the edited fields still hold the values the editor
   saw, so changes from elsewhere are caught (409). Errors become plain words (`pgMessage`).

## Changes and what follows them

- An AFTER row trigger (`tabella.log_change`, SECURITY DEFINER) on each tracked table writes every insert, update and
  delete to `tabella.changes` (who, role, source, old and new values) and sends `NOTIFY tabella_changes`.
- **Live updates:** one LISTEN connection relays notifications over Server-Sent Events (`/api/events`) to pages whose
  person can read the table. Small tables reload; big ones fetch just the changed record.
- **Automations:** read `tabella.changes` from a stored cursor, queue jobs in pg-boss (schema `tabella_jobs`), and run
  each as the automation's own role. Changes made by automations don't start automations.
- **History:** the admin History screen reads `tabella.changes` and `tabella.admin_log`; a record's own history shows
  only fields the reader may see.

## Building structure

`src/build.mjs` runs DDL on the admin connection, which owns what it creates: a workspace is a schema with a members
group and default privileges; a table starts with an identity key and a name; a field is a column; a link is a junction
table with two cascading foreign keys and position columns; a formula is a stored generated column; lookups, rollups
and counts are computed on read and published for SQL in a `<table>__lookups` view. Only things made in Tabella can be
restructured or deleted.

## Agents

`src/mcp.mjs` shapes its tools for a model rather than one per endpoint: a few tools grouped by what they touch,
each with a required `action` (nothing is a write by default), read tools apart from write tools, and arguments
shared by all of them explained once in the server's instructions. The tool list is built per request from what
the person behind the token may do (write tools when they can change some table, `tabella_build` when they build
somewhere), so an agent never even sees a schema it couldn't use. PostgreSQL still decides each call.

## Code map

| Path | What it does |
| --- | --- |
| `server.mjs` | Configuration, middleware (hosts, origin, body limit, the per-request transaction), row/view/file routes, SSE, public forms, errors |
| `src/catalog.mjs` | Discovery: tables, fields, keys, links, metadata, privileges |
| `src/data.mjs` | Listing (paged, filtered, sorted), reading, inserting, updating, deleting, links, lookups |
| `src/build.mjs`, `src/build-routes.mjs` | Workspaces, tables, fields, formulas, type changes, deletes |
| `src/auth.mjs`, `src/accounts.mjs`, `src/account-routes.mjs` | Sign-in, two-step, accounts, invitations, admin screens |
| `src/access.mjs` | Roles, groups, table access, field limits, row-level security policies |
| `src/history.mjs`, `src/history-routes.mjs` | Change tracking trigger, admin log, History screen |
| `src/automations.mjs`, `src/automation-routes.mjs` | Automation engine and screens |
| `src/import.mjs`, `src/importers.mjs`, `src/import-routes.mjs` | CSV import, Airtable/Baserow/NocoDB importers |
| `src/forms.mjs` | Public form links |
| `src/apikeys.mjs`, `src/api-v1.mjs` | Personal API keys and the REST API |
| `src/mcp.mjs` | MCP tools for agents |
| `src/metrics.mjs` | Prometheus metrics and the `/metrics` endpoint |
| `integrations/n8n-nodes-tabella/` | The n8n nodes (a separate small package; not part of the server or its image) |
| `public/colors.js` | Colour rules for records and cells, and the summary bar |
| `public/timeline.js` | Timeline and Gantt views (the other views are in `public/app.js`) |
| `src/buttons.mjs` | Button fields: settings, and pressing one (link, automation, webhook) as the person |
| `src/mailbox.mjs` | Tabella's mailbox: sealed settings, sending (SMTP), reading unread replies each minute (IMAP) |
| `src/ai.mjs` | AI fields: the AI service settings (key sealed), filling one field of one record as the person, counting every call |
| `src/agents.mjs` | What an approved agent may do: as its person, read only, or a PostgreSQL role of its own in chosen groups |
| `src/votes.mjs` | Votes fields and a table's own (dragged) order: their tables, row-level security, routes |
| `src/templates.mjs` | Record templates: named starting values per table, made from a record, offered under New record |
| `src/mailkeys.mjs` | Email keys: a role per key with rights on chosen tables; replies that ask for a list, a blank form or a record to correct |
| `src/mailforms.mjs` | Forms by email: the codes, the email's lines, reading answers out of a reply, applying them as the form's role |
| `src/webhooks.mjs` | Webhook subscriptions: routes, queued deliveries read as the owner's role, signatures |
| `src/undo.mjs` | Undo an edit and restore a deleted record, from tabella.changes, as the person |
| `src/thumbs.mjs` | Small copies of uploaded pictures (sharp), made on upload or first request |
| `src/comments.mjs` | Comments on records, mentions, the notification bell and its emails |
| `src/outbound.mjs`, `src/lockout.mjs` | Rules for addresses the server fetches; pacing of wrong passwords |
| `src/demo.mjs` | The demo workspace |
| `src/themes.mjs`, `src/settings.mjs` | Theme presets; per-person settings |
| `src/connections.mjs` | Saved import connections (tokens encrypted) |
| `src/workspace-admin.mjs` | Admin → Workspaces |
| `views.mjs`, `views-account.mjs` | Server-rendered pages and fragments |
| `public/app.js`, `public/account.js`, `public/style.css` | Browser behaviour and styles |
| `scripts/` | `migrate`, `users`, `backup`, and local development helpers |
| `tests/` | One suite per area, each with its own server on `tabella_test` |
| `Dockerfile`, `compose.yaml`, `install.sh`, `deploy/` | Container install |
