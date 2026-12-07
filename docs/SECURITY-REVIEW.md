# Internal security review

Date: 22 November 2026. Version reviewed: 0.1.0, with follow-up fixes in 0.1.1. Reviewer: the development assistant, reading the code and probing a
running test instance. This is preparation for an outside review, not a substitute for one: the same hands wrote and
reviewed the code.

## How to read this

Each finding has a severity (how bad if exploited, in a Tabella reachable by people you don't fully trust), what was
done, and where the check lives. `tests/security.mjs` and the other suites named below run with `npm test`.

## What was examined

| Area | How |
| --- | --- |
| Request handling | Host and origin checks, body limits, response headers, error paths (`server.mjs`) |
| Sign-in and sessions | better-auth configuration, cookies, rate limits, password reset and invitation links, first-run setup |
| Two-step sign-in | Enrolment, verification, backup codes, administrator reset, the OAuth path |
| Authorization | The per-request `SET LOCAL ROLE`, catalog discovery, table, column and row limits, saved views, history |
| Administrator endpoints | Every admin and builder route called as an ordinary member |
| REST API keys | Storage, lookup, read-only keys, rate limit, expiry and deletion |
| MCP and OAuth | Client registration, PKCE, consent, per-call consent check, disconnect |
| Import connections | Token encryption at rest, what reaches the browser and the admin log, addresses the server fetches |
| Public forms | The per-link role, throttling, what a visitor can read or cause |
| Outbound requests | Imports, attachment downloads, automation webhooks (server-side request forgery) |
| Injection | SQL built from identifiers and values, the formula compiler, row-rule SQL, HTML output |
| Files | Upload naming and typing, serving, path handling |
| Dependencies and deployment | `npm audit`, pinned versions, the container, secrets on disk |

## Findings fixed in this review

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| 1 | High (in one setup) | **First-run setup trusted any loopback connection.** With no accounts yet, a request from 127.0.0.1 could create the first administrator without the one-time link. A reverse proxy on the same host also connects from 127.0.0.1, so on a fresh install behind such a proxy (with `TRUST_PROXY` unset) anyone reaching the proxy could have claimed the installation. | The shortcut now also requires the request to be addressed to a loopback host name and to carry no forwarding headers. Otherwise the printed one-time link is required. |
| 2 | Medium | **Server-side request forgery through import addresses, attachment links and webhooks.** An administrator (or data in an imported base) could make the server fetch cloud metadata addresses, or follow a redirect to one; a token could follow a redirect to another site. | All outbound requests go through `src/outbound.mjs`: http and https only, never link-local addresses, redirects followed by hand and re-checked, credentials dropped when a redirect changes site. `OUTBOUND_BLOCK_PRIVATE=1` also blocks loopback and private ranges, for a hosted installation. |
| 3 | Medium | **Rate limits could be dodged behind a proxy.** With `TRUST_PROXY=1` the sign-in rate limit used the first `X-Forwarded-For` entry, which the visitor controls. | The last entry (added by the trusted proxy) is used everywhere. |
| 4 | Medium | **Large bodies were read before authentication.** Any route accepted up to 105 MB, including sign-in and public forms. | 1 MB everywhere except attachment uploads (105 MB) and CSV upload (21 MB), which need a signed-in session. |
| 5 | Low | **`/health` told strangers the database's name.** | It now reports only that the server is up, the version and the build. |
| 6 | Low | **Missing headers.** No HSTS, `X-Frame-Options`, `Permissions-Policy` or `Cross-Origin-Opener-Policy`. | Added; HSTS is sent when the public address is https. The Content-Security-Policy already forbade inline and third-party scripts and framing. |

Earlier in development, and re-checked here: uploads are capped before reading; saved import tokens are encrypted;
API keys are hashed; an intermittent client error in the grid was traced and fixed.

## Fixed after the review (0.1.1)

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| 7 | Medium | **No pacing per account.** Sign-in was limited per address only, so guesses against one account from many addresses were slowed only by the password. | After five wrong passwords in a row for an email address, sign-in for it pauses for a minute, doubling to fifteen; the same for addresses with no account, so it reveals nothing (`src/lockout.mjs`). Kept in memory, so a restart clears it. |
| 8 | Low | **Live-update events named hidden rows.** With a row rule, a browser was told which record of a table changed even when the person could not see it. | For tables with row rules the event says only that the table changed. |
| 9 | Low | **Shared views leaked and lost settings under field limits.** A view's filter values on a hidden field were sent to everyone, and a save by someone with hidden fields erased the parts of the view about those fields. | Reading a view returns only the parts about fields the reader can see; saving keeps the rest. |
| 10 | Low | **Unapproved agent registrations piled up.** | Registrations nobody approved within a week are removed daily. |
| 11 | Low | **Orphaned uploads.** A file was stored before the record was known to exist and be changeable. | The record is checked (and locked) first. |
| 12 | Low | **Public forms were throttled per address only.** | A ceiling of 300 submissions an hour per form as well. |

**A correction.** The first version of this report listed “attachment files are not tied to record permissions” as
open. That was wrong: `/files/…` already served a file only to someone who can read a record that refers to it. It is
now covered by a test (another group, a hidden attachment field, and a row outside a row rule are all refused).

## Second pass (0.33, December 2026)

Date: 7 December 2026. Version reviewed: 0.33.0 and the changes after it. Same reviewer, same caveat. It covered what
was added since 0.1.1, riskiest first: email in and out (forms by email, email keys, the mailbox), AI fields, agents
(MCP tools, read-only and own-access agents), synced tables, templates, printing, comments, votes and the table's
own order, automations, webhook and button fields, and the REST API and n8n nodes.

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| 13 | Medium | **A synced copy ignored the source's row rules.** A copy is a PostgreSQL view, read with its owner's rights, so it shows every row. A workspace builder who is not an administrator could sync a table whose row rules hid rows from them and see them all in the copy. | Only an administrator may sync a table that has row rules (`tests/sync.mjs`). Copies still have rights of their own: whoever is given one sees every row of its fields, which the administrator decides. |
| 14 | Medium | **No ceiling on AI spending.** Anyone who can edit an AI field could ask the model to fill thousands of records. | AI fields make at most a set number of calls a day (Settings → AI, 200 by default) and refuse plainly after that, before asking the model (`tests/ai.mjs`). |
| 15 | Low | **The AI settings tables were readable by every account** through direct SQL since 0.27 (the key itself sealed). | Closed to everyone but the administrator connection, in 0.31 (`tests/ideas.mjs`). |

What held up in this pass: an emailed form answer or an email-key command is acted on only with the email's own
code, from the address it went to, in a reply to a Message-ID Tabella signed, and never when the receiving server's
sender check failed (strict when the receiving server is named, `tests/mailforms.mjs`); email keys and forms run as
roles that can do nothing else. AI fields read the record as the person and write through the person's own update, so
a prompt can name only fields the person can see; record text can steer what the model writes into that one field,
nothing more. An agent approved to read only runs read-only transactions; an agent with access of its own is a role
in groups chosen from its person's, trimmed on every call to what its person still has, removed on disconnect
(`tests/agents.mjs`). Comments, votes and AI generation re-read the record as the person first; history and the print
page show only fields the reader can read. Votes and the table's order are guarded by row-level security on their
own tables. Templates carry only fields the reader may fill; a template knowingly shares the values its maker saved
with everyone who can use the table. Webhook buttons and the AI service address go through the outbound address
rules. `npm audit`: 0 known vulnerabilities.

## Independent pass (December 2026)

A second reviewer, in a separate session, read the code without the first reviewer's notes. Its findings, all fixed:

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| 17 | High | **The lookups view skipped row rules and hidden fields.** A table's companion view (`<table>__lookups`) ran with its owner's rights, members got every right on it by the workspace's default privileges, and the app served it like a table. | The view runs with the reader's rights (`security_invoker`), only reading is granted on it, and it is no table in the app, the API, the agent tools or webhooks; the migration repairs existing views (`tests/limits.mjs`). |
| 18 | Medium | **Members' webhooks could reach the private network.** Private addresses were allowed by default, the test button reported the answer's status (a port scanner), and the name was resolved again when connecting (DNS rebinding). | Members' webhooks reach the public internet only; the connection itself is checked; `OUTBOUND_ALLOW_HOSTS` names exceptions; the test says only delivered or not (`tests/integrations.mjs`). |
| 19 | Medium | **A deletion's webhook carried a row its owner couldn't see.** | On a table with row rules a deletion is told by its id alone. |
| 20 | Medium | **Copies synced before a row rule kept showing every row.** | A table's first row rule waits until its copies are deleted (`tests/sync.mjs`). |
| 21 | Medium | **The history table (whole old and new rows) was readable by column right alone.** | Closed to people; a record's history is read by the server after the record itself was read as the person, and undo writes as the person, so row rules decide (`tests/limits.mjs`). Internal tables are now granted from an allow list, so a new one starts closed. |
| 22 | Low | **A trailing slash skipped the sign-up gate and the per-account sign-in pause.** | Only canonical paths reach the sign-in library (`tests/accounts.mjs`, `tests/security.mjs`). |
| 23 | Low | **Email keys acted on mail with no sender verdict.** | A key needs the receiving server's pass (`tests/mailkeys.mjs`). |
| 24 | Low | **Agents' own roles outlived a deleted account.** | Removed with the account (`tests/agents.mjs`). |

Noted, not changed: an agent names itself (the approval page now says so); automations' message templates use a deleted
record's last values, which only administrators set up. Also found while checking what the administrator connection
creates in a workspace: link tables are writable by members, so someone with plain database access could link to a
record whose id they guess but can't see, and learn it exists; the app checks both records first.

## Open findings

| # | Severity | Finding | Why it stands, and what to do |
| --- | --- | --- | --- |
| A | Low | **Shared views have no owner.** Anyone who can read a table can rename, change or delete its shared views. | By design for now (views are a team's, as in Airtable's collaborative views). Add personal views and a lock for shared ones. |
| B | Low | **Pacing and throttles live in memory.** Account pacing, public-form throttles and API-key rate counts reset on restart and aren't shared between several server processes. | Accepted for now: the standard install runs one process. Move them to the database before supporting more than one. |
| C | Low | **No check against known-breached passwords.** | better-auth has a plugin that asks an outside service; left off so the server contacts nothing outside itself. An offline list is an option. |
| D | Info | **Administrators are fully trusted.** They can read every workspace by adding themselves to it, run automations with chosen groups, and reach private network addresses through imports unless `OUTBOUND_BLOCK_PRIVATE=1`. | By design for self-hosting; a hosted, multi-customer service needs one database per customer and the private-address block. |
| E | Info | **Google Fonts.** By default browsers load fonts from Google, which sees visitors' addresses. | A Settings switch turns it off. |
| F | Info | **better-auth upgrades.** Closed in December: upgraded to 1.7.27 (with its core pinned to match), the newest release at least two weeks old. | Keep upgrading on that rule. |

## What held up

- **Authorization is the database's.** Every request, API call, MCP call, automation and public form runs in one
  transaction as a specific role. As an ordinary member, all 39 administrator and builder endpoints answered 403 or 404
  and every admin page redirected; tables outside the member's groups answered "not found" for reads, writes, views,
  record pages and uploads (`tests/security.mjs`). Hidden fields, read-only fields and row rules were refused by
  PostgreSQL itself in direct SQL as the person's role (`tests/limits.mjs`).
- **Cross-site requests.** State-changing requests need a same-origin `Origin`; the session cookie is `HttpOnly` and
  `SameSite=Lax`; the endpoints exempt from the origin check never use cookies.
- **Injection.** Identifiers come from the catalog and are quoted; values are parameters. The formula language is
  tokenized and compiled, never spliced; row rules use escaped literals. Odd sort and filter input was ignored or
  refused. Record text containing HTML and script was shown as text in the grid, the record panel and the gallery, and
  nothing ran; the Content-Security-Policy would also have blocked it.
- **Secrets at rest.** Passwords are hashed by better-auth; API keys are stored as SHA-256 of 144 random bits; import
  tokens are sealed with AES-256-GCM under a key derived from the installation secret and never returned to the
  browser or the admin log; two-step secrets and backup codes are encrypted by better-auth.
- **Two-step sign-in.** A password alone yields no session; wrong codes are refused; backup codes work once; agents
  connecting over OAuth go through the code step (`tests/twofactor.mjs`).
- **Keys and agents.** A read-only key runs in a read-only transaction; expired and deleted keys and disconnected
  agents stop at once (`tests/api.mjs`, `tests/agents.mjs`).
- **Attachment files.** A file is served only to someone who can read a record that refers to it; another group, a
  hidden attachment field and a row outside a row rule were all refused (`tests/security.mjs`).
- **Public forms.** A link's role can insert its form's fields and nothing else; it cannot read the row it just added
  (`tests/forms.mjs`).
- **Dependencies.** 0 known vulnerabilities in production dependencies; all versions pinned.

## Suggested scope for an outside review

1. The role-switching design: can any path run a query before `SET LOCAL ROLE`, or reuse a connection with a role set?
2. better-auth configuration and the OAuth/MCP flow, including token lifetimes and refresh-token handling.
3. Row-level security policy generation (`src/access.mjs`), especially people in several groups and policy clean-up.
4. File serving (`/files/…` in `server.mjs`): the permission check, and its cost on large tables.
5. Open findings A to C above, and the fixes for findings 13 to 24.
6. The container and deployment defaults (`compose.yaml`, `install.sh`, Tailscale Funnel exposure).
