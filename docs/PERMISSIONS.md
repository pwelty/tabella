# Permissions

Tabella authenticates people; PostgreSQL authorizes them. Every request runs as the person's own database role, so
what they can do in the app is exactly what that role can do in SQL.

## Roles

With the configurable prefix `tabella_` (`TABELLA_ROLE_PREFIX`):

| Role | What it is |
| --- | --- |
| `tabella_app` (your `DATABASE_URL` user) | The server's LOGIN role. Holds no data rights. Granted each account role `WITH INHERIT FALSE, SET TRUE`, so it can only act as someone inside `SET LOCAL ROLE`. |
| `tabella_user` | Every account belongs to it: read display settings, edit saved views. |
| `tabella_u_<name>_<hash>` | One NOLOGIN role per account, member of its groups. |
| `tabella_g_<name>` | A group, made in Groups & access. Its display name is the role's COMMENT. Groups hold the table rights. |
| `tabella_b_<schema>` | A workspace's builders. Holds no privileges; membership is what the server checks before structure changes. |
| `tabella_auto_<id>` | One per automation, in the groups chosen for it. |
| `tabella_form_<hash>` | One per public form link: INSERT on that form's fields only. |

Roles are cluster-wide, so the prefix keeps Tabella's apart from other applications on the same server.

## Table access

Per group and table, one of: no access; read (SELECT); read and edit (+UPDATE); read, edit, add and delete
(+INSERT, DELETE, and the table's sequences). A whole workspace can be set at once. A workspace made in Tabella has a
members group with default privileges, so its creator and members get full access to every table made there.

## Field and row limits

Per group and table, from the limits panel under each table:

- **Hidden fields** get no column SELECT: they are absent from the grid, the API and agents, and PostgreSQL refuses
  them in direct SQL. Record history shows only readable fields.
- **Read-only fields** get SELECT but no UPDATE or INSERT.
- **A row rule** (field is / is not a value, is the person signed in, is empty, is not empty) becomes a row-level
  security policy on that group. While any group on a table has a rule, every role with rights on the table gets its
  own permissive policy (its rule, or every row), so people in several groups see what any of them allows. Rows
  outside the rule are invisible, and changes that would move a row outside it are refused.

Limits are stored in `tabella.access_limits` and the grants and policies are rebuilt from it on every change. The
owner role (migrations, history trigger, admin screens) is not affected by row security. Fields added later start
hidden for a group that has field limits on that table.

## Accounts

- First start with no accounts prints a one-time setup link (opened directly on the machine itself, no link needed).
- Administrators invite people (email or a link), choose groups, reset passwords, make administrators, disable
  (revokes the server's right to act as the role at once) and delete accounts.
- Sign-up is invite-only or open; new accounts can join default groups.
- Two-step sign-in with an authenticator app and backup codes; an administrator can turn it off for someone.

## Administrators and workspaces

An administrator is an account with the admin role; any administrator can give or take it on the Users screen. The
Workspaces screen lists every workspace in the database with its tables and members, and lets an administrator change
the members (the workspace's members group), rename it, or delete it if it was made in Tabella. Managing a workspace
doesn't reveal its records: to read them, an administrator adds themselves as a member like anyone else.

## Builders

A workspace's builders are the members of a PostgreSQL role, `tabella_b_<schema>`, which holds no privileges of its
own. Before any change to tables or fields the server checks that the person is an administrator or a member of that
role, and that they can open the workspace; a link field needs the right in both workspaces. Administrators set the
list in Workspaces. Structure changes still run on the administrator connection, as they do for administrators.

## The mailbox and emailed forms

`tabella.mailbox` (one row; its password sealed with the instance secret) and `tabella.mail_forms` (one row per
emailed form, named by the code in the email) are read only by the server's administrator connection: no person's
role has any right on them. A reply acts as the form's own role (the one a public link uses): it may insert the
form's fields and nothing else. When a record is sent out to be corrected, that role is also allowed to find a
record by its id and update those same fields; it still cannot read the table. Changes are marked `form` in the
history, with `email: <sender>` as who.

Who may answer: a reply is applied only when all of these hold. The code in it names a form that is still open
(`expires_at`; a day by default, set in Admin → Settings → Mailbox). The sender's address is the one the form was
sent to. The message is a reply to an email Tabella sent for that code: every such email has a Message-ID of the
form `<tf-CODE-random-signature@tabella>`, the signature an HMAC with the instance secret, and the reply must carry
one in `In-Reply-To` or `References`. And the receiving server's `Authentication-Results` line does not report a
DMARC failure, or an SPF failure with no valid DKIM signature. A passing line earns nothing, so forging one gains
nothing; where the server adds no such line, the other three checks stand alone. Refusals are counted on the form's
row (`refused`, `last_refused`) and shown on the form's share bar.

## Synced tables

A synced table is a view in the target workspace over a table in another (`tabella.table_meta.synced_from`). A
view reads its source as the view's owner, so `SELECT` on the copy is all a role needs: it does not need, and does
not gain, any right on the source, and it sees only the fields the copy was made with. The source's row rules do
not apply to the copy, which shows every record. Only a builder of the target workspace can make one, only of a
table they can see, and only with fields they can see.

## Email keys

A key (`tabella.mail_keys`, read only by the administrator connection) is a PostgreSQL role of its own, named
`<prefix>key_<hash>`. For each table it was given it holds column-level rights on the fields that can be written as
text and are not hidden: `SELECT` to see, `INSERT` to add, `UPDATE` to correct, never `DELETE`. Lists are read, and
forms sent for the key are saved, as that role, so PostgreSQL enforces the limit, row rules included. A message is
acted on under the same checks as an emailed form: from the key's address, a reply to an email Tabella sent for
that key (signed Message-ID), not failing the server's sender checks, before the key's date. Taking a key back, or
its date passing, drops the role and the forms still out for it. The accepted risk is someone who controls that
person's mail: they get what the key allows, no more, and what they change is in the history as
`email: <address>`.

## Personal settings

`tabella.user_settings` holds one row per person and setting, keyed by the person's PostgreSQL role, with a row-level
security policy `role = current_user`. People read and write their own rows as themselves; nobody else's are visible.

## Comments and notifications

`tabella.comments` and `tabella.notifications` are guarded by row-level security like everything else. A comment is
readable by roles that can read its table; it can be added only under the writer's own role and name, and changed or
deleted only by its author. A notification is visible to the one role it was written for. Where a table has row
rules, the server also checks that the person can read that record before showing its comments or notifying them, so
a hidden record's discussion stays hidden. The same check runs before someone is told a record was assigned to them or that one they follow changed.
`tabella.follows` holds each person's followed records, private to them by row-level security.
A person field offers the people whose roles can read the table; its value is an email address in a text column.

## Agents, keys, automations and forms

- **MCP agents** sign in with OAuth and act as the person who approved them; disconnecting stops them at once.
- **API keys** act as their owner; a read-only key runs in a read-only transaction. Keys are stored as hashes.
- **Automations** run as their own role in chosen groups, never as the person who made them.
- **Public form links** can only add records with their fields; they read nothing.

To give an agent or script less than yourself, make it its own account with narrower groups.

## What PostgreSQL doesn't cover

Sessions, invitations, saved views and attachment files are Tabella's. Attachments are served only by indexed name.
Anyone who can read data can copy it; hiding a field in a view is presentation, not security (use a field limit).
