# Features

What Tabella does today, and what it doesn't yet.

## Workspaces, tables and fields

- **Existing databases:** every schema and table the person's role can read appears as a workspace and table, with
  keys, foreign keys (linked-record fields) and junction tables (link fields both ways) discovered from the catalog.
  Tables without a single-column primary key, and views, are browsable but read-only, with the reason shown.
- **Building:** administrators make workspaces (a schema plus a members group); they, and the people they name as
  a workspace's builders, make its tables and fields; rename anything;
  change a field's type (every value is checked first, and the change is refused with an example rather than lose
  data); delete fields, tables and workspaces made in Tabella (typed confirmation).
- **Field types:** single line text, long text, number, currency, date, checkbox, single and multiple choice (coloured
  options), email, URL, person, people (several), button, attachment, link to another table, formula (`{Field}`, arithmetic, `&`, comparisons, IF, ROUND,
  ABS, UPPER, LOWER, LENGTH, TRIM, COALESCE, YEAR, MONTH, DAY), lookup, rollup (sum, average, min, max, count filled,
  join), count, created time, last modified time, created by, last modified by, autonumber.

- **Formulas over linked records:** a formula can use lookup, rollup and count fields, and other formulas:
  `{Total} - {Discount}`, `IF({How many} > 3, "bulk", "single")`. An ordinary formula is a stored, computed
  PostgreSQL column; one that uses linked records is worked out each time it is read, so it always follows them.
  Both sort, filter and search, and plain SQL sees the live ones in the table's `__lookups` view.

- **Button fields:** a button in every row of the grid, in the record panel and on gallery cards. Pressing it opens
  a link built from the record (`https://maps.google.com/?q={Address}`, `mailto:{Email}`), runs an automation on
  the record, or calls a webhook with it (signed; good for n8n). Each button has its wording, a look (plain,
  filled, red), an optional "ask first" question, and can be kept to people who can edit the table; for others it
  shows greyed out. A button holds no data, so it adds no column to the table.

- **Votes fields:** one vote per person per record, from anyone who can see it, taken back with a second press. Shows
  how many and who; sorts, filters, sums and works in formulas. Votes are rows of `tabella.votes`, under row-level
  security. With comments and your own order, a table makes an idea list.
- **AI fields:** a long-text field with a prompt that names other fields (`Describe {Name} in one line, using
  {Medium}`). "✨ Generate" in a record writes it from that record; "Generate for empty records" in the header menu
  fills the rest of the view, one record at a time. The answer is saved as an ordinary edit by the person who
  pressed it (PostgreSQL decides whether they may), and stays plain text anyone allowed can change. Nothing runs by
  itself. The service is set in Admin → Settings → AI: Anthropic, or anything speaking the OpenAI API (OpenAI,
  OpenRouter, Ollama or LM Studio on your own network). Every call is counted in `tabella.ai_calls`.

## Views

- **Grid:** inline editing, sort, filters by field type (AND or OR, with groups for “A and (B or C)”), search, group by choice, checkbox, date or link
  (collapsible, with counts), hide, reorder and resize fields. A field's header menu (its ▾, or a right-click on
  the header) hides it in the current view; Fields shows it again.
- **Your own order:** drag a record by its number to move it. One order per table, shared by everyone, kept beside the
  data (`tabella.row_order`); while the view has no sort or groups, with a mouse, for people who can change the table.
- **New view:** "＋ New view" beside the view tabs offers the kinds this table can have (grid; gallery when it has
  attachments; kanban when it has a choice field; calendar, timeline and Gantt when it has dates; form). "⋯"
  duplicates, renames or deletes the current view.
- **Grid layout** (per view, in Fields): keep the first one to four fields in place while the rest scroll, and
  give the view its own row height (short to extra tall; tall rows wrap long text).
- **Find duplicates:** the filter "has duplicates" shows records whose value in a field appears in another record,
  ignoring capitals and outer spaces.
- **Field descriptions:** a note on what a field is for, shown beside its name in the grid and the record panel.
- **Colour** (per view): colour whole records by rule (Year is more than 2023; or a choice field's own option
  colours), and colour **single cells** of a field by a rule on that field or another one (Price in orange when
  it is more than 2000). The first rule that holds wins. Colours show in the grid, on cards, calendar entries and
  timeline bars, and follow edits as they happen.
- **Summary bar** under the grid: per field, pick sum, average, smallest, largest, filled, empty, unique or
  checked. PostgreSQL works it out over every record the view's search and filters let through.
- **Timeline:** records as bars from a start date to an end date, in lanes by a choice, person or link field;
  bars that don't overlap share a line. Drag a bar to move it, or its end to stretch it; zoom by days, weeks or months.
- **Gantt:** one line per record with its name at the left, the same dragging, and arrows from the records it
  depends on (a link field from the table to itself), red where something starts before what it depends on ends.
- **Gallery** (cover from an attachment field), **kanban** (by a choice field; drag to change), **calendar** (by a date
  field; drag to another day), **form** (add records one at a time; can be shared publicly).
- Views are saved per table and shared with everyone who can see it. Rows load in pages, so any size of table works;
  the gallery and kanban draw a bounded number of cards.
- **Record drawer:** every field, links both ways, attachments (upload, download, remove), history of the record.
- **Attachments:** a click on a picture, in the grid or the record, opens it in a viewer with next and previous and
  a download button; other files download; each one is a real link, so right-click saves it under its own name.
  Uploaded pictures get small copies (240 and 900 pixels), so grids and galleries don't load the originals.

## Comments and notifications

- **Comments** on any record, in the record panel, for everyone who can read its table. You can change or delete
  your own; nobody else's.
- **Mentions:** type `@` and pick a name. Only people who can read that table are offered.
- **Notifications:** a bell beside your name counts what's new, live. You hear when someone mentions you, and when
  someone replies on a record you commented on. A click opens the record. Email as well, unless you switch it off
  in My account → Preferences.
- **Person fields:** a field that holds one of the people who can read the table, picked from a list and shown by
  name; filter, sort and group by it. Whoever is given a record hears in their bell (and by email), whichever way
  it was assigned: the grid, the record panel, the API, an agent, an automation or plain SQL. Giving yourself a
  record tells no one, and imports stay quiet. The column itself is plain text holding the person's email address,
  and adding a person field switches on the table's history, which the notices follow.
- **People fields** hold several people (a plain `text[]` of addresses), ticked in the record panel. Only the
  people a change adds are told.
- **Follow** a record (the button beside Comments) to hear when someone else changes it or comments on it. A run
  of edits is one line in the bell, naming the fields that changed (only fields you can read).
- A record hidden from you by a row rule keeps its comments from you too, and a mention there doesn't reach you.
  Deleting a record deletes its comments.

## Editing you can trust

- PostgreSQL checks every value (types, constraints, foreign keys, required fields) and the messages say what's wrong.
- A change made elsewhere (another person, an agent, direct SQL) since you opened a record is caught, not overwritten,
  and the current value is shown.
- Live updates: other people's changes appear as they happen; an open record says it changed elsewhere and how.
- History: every insert, update and delete in tracked workspaces, with who, how (app, API, agent, automation, form,
  import, direct SQL) and the old and new values. Administrators see it all; a record's history shows readable fields.
- **Undo:** each edit in a record's history has an Undo that puts its fields back to what they were. A deleted
  record can be restored from Admin → History with its id, values, attachments and links. Both are done as you, so
  you can only put back what you could have typed; an undo is itself in the history. Comments on a deleted record
  are not kept. Needs history switched on for the workspace (it is for everything made in Tabella).
- An admin log of account, access, structure, import, form and automation changes.

## People and access

See `PERMISSIONS.md`. In short: invitations, sign-up modes, groups as PostgreSQL roles, per-table access levels,
hidden and read-only fields, row rules, two-step sign-in, disable and delete.

- **Appearance** (My account): seven colour presets or your own three colours (background, accent, text), a random
  palette that is checked for readable contrast, a text font and a heading font (open fonts from Google Fonts; only
  the two a person chose are loaded), text size, spacing (compact, comfortable or roomy, which scales the whole layout) and corner shape. Applied as you choose and drawn by the server afterwards.
- **Preferences** (My account): date format, the day the week starts on, and whether Tabella opens on the table used
  last. Tabella also remembers each person's
  last table and view. All of it lives in `tabella.user_settings`, private to each person by row-level security.
- **Administrators** manage people (Users), every workspace including ones they aren't members of (Workspaces: members,
  rename, delete), groups and access, history, automations, imports and settings. Any administrator can make another
  person an administrator from the Users screen.
- **Builders** (Workspaces → ⋯ → Builders): people who can make tables and add, change and delete fields in one
  workspace without being administrators. Making, renaming and deleting workspaces, importing, access and
  automations stay with administrators.

## Automations

Kept to the core on purpose: anything heavier belongs in a workflow tool such as n8n, which Tabella talks to both ways.

- **When:** a record is created, updated or deleted; chosen fields change; a record *starts to match* conditions
  (runs once, at that moment); someone presses the automation's button in the record panel; on a schedule; or a
  webhook arrives at the automation's own address.
- **Only if:** several conditions joined by and or or (is, is not, contains, more than, less than, empty…).
- **Then,** in order, in one transaction: update the record, add a record, call a webhook, send an email. Text takes
  `{Field}`, `{Field (before)}` for the value before the change, and `{payload.name}` from an incoming webhook.
- **Outgoing webhooks** carry the record, the previous values of the fields that changed, who pressed the button,
  and an `X-Tabella-Signature` (HMAC-SHA256 of the body with the step's secret); extra headers can be added.
- **Edit and test:** every automation can be changed in place, and tried on a real record: Tabella shows what each
  step would do, changes nothing and sends nothing.
- Retries with backoff, a run history with plain reasons, an on/off switch, and an email to whoever made the
  automation when it has failed for the last time. Each automation runs as its own PostgreSQL role.

## Import

- **CSV** (20 MB, 100,000 rows): a suggested type per column from every value; rename, retype or skip columns; a new
  table in one transaction, or nothing if any value doesn't fit (with its row number). Or **into a table that
  exists**: match each column to a field (matched by name where it can), and optionally pick a field to match
  records on, so rows already there are updated and the rest added.
- **Airtable, Baserow, NocoDB:** a whole base into a new workspace, with tables, fields, choice colours, links and
  attachments (downloaded). Save a connection to import again later (its token is encrypted and never
  shown again). Test lists every base the token can see with its tables; Import lets you tick one or several, each
  becoming its own workspace. Or paste a token for one import and it is forgotten.
- **Demo workspace:** a made-up pottery studio, offered at first start and on the Import page.

## Sharing, API and agents

- **Public form links** (off until allowed in Settings): anyone with the link adds records; nothing can be read.
  A form that shows an attachment field takes files too: five per field, 10 MB each, 25 MB a submission.
- **Forms by email**, for people who can't open Tabella (family outside a private network, say). Set up a mailbox
  in Admin → Settings; then "Send by email" on a form view mails its questions, one per line, and each reply becomes
  a record. "Ask by email" in a record's panel sends that record out to be completed or corrected, and the reply
  changes only the lines the person altered. Each email has its own code, good for a day unless Settings says otherwise; answers are taken only from the address
  it was sent to, only in a reply to that email, and never from mail that failed the mail server's sender checks.
  Replies without a live code are ignored,
  a reply is never applied twice, and the sender is told what was saved or what wasn't understood. Attachments
  can't be sent this way. Naming the receiving mail server in Settings ("Trust sender checks only from") makes
  the check strict: a reply counts only when that server's own Authentication-Results says SPF or DKIM passed and
  DMARC didn't fail, so headers written by a sender can't pass. Messages over 2 MB are left unread. A mail server
  named on the tailnet (…ts.net) is reached through Tabella's tailnet connection, with its certificate name set
  when it differs.
- **Synced tables**: a live, read-only copy of a table from another workspace ("Sync a table here"), with chosen
  fields. Always current, because it is a PostgreSQL view over the original; people can be given the copy
  without the original. A table can't be deleted, or lose a field its copies show, until those copies are removed.
- **Print or PDF of a record**: "Print…" in a record's panel opens a page of its own laid out for paper, with
  the fields of the view you came from, the record's pictures, and optional comments and history. Print it or
  save it as a PDF from the browser.
- **Record templates**: save a record's values under a name ("Save as template" in its panel), then start new
  records from it: "New record" lists the table's templates and opens the form already filled in. Files, links
  and computed fields aren't carried.
- **Email keys**, also for people who can't open Tabella: an administrator gives one address a key to a few tables,
  each with one right (see it, add to it, or see, add and correct). The person replies to Tabella's email with
  "list Devices", "add Devices" or "change Devices 12" and gets the list, or a form to fill in, by return. A key
  never deletes, reaches nothing it wasn't given, ends on its date, and is taken back in one click in
  Admin → Settings, next to a link to everything that address changed.
- **REST API** with personal keys (read-only or read & write, optional expiry): records with filters, a saved
  view's records, paging, create-or-update by matching fields, batches in one transaction, links, comments,
  attachments, views, and tables and fields for administrators and builders. See `API.md`.
- **Webhooks:** tell an address whenever records in a table are created, updated or deleted (My account →
  Webhooks, or through the API). Signed, retried, and limited to what their owner can see.
- **With n8n** or any workflow tool: `N8N.md`. Two n8n nodes (a trigger and actions) are in
  `integrations/n8n-nodes-tabella`, installed from the folder.
- **MCP** for AI agents (ChatGPT, Claude) with OAuth sign-in and consent, as the person who connected them. Four
  tools, each with a required action: `tabella_schema` (tables, fields, saved views), `tabella_records` (one record
  with its comments, or a search with filter groups, saved views and paging), `tabella_write` (up to 200 changes,
  all or nothing: create, update, upsert by matching fields, delete, link, unlink, comment, fill an AI field) and
  `tabella_build` (new tables and fields). An agent is offered only what its person can use: no write tool for
  someone who can only read, no building tool for someone who builds nowhere. On the approval page the person chooses
  what the agent may do, as for a person: what they can do; only read (the read tools alone, every call a read-only
  transaction); or access of its own, a PostgreSQL role of its own in only the groups they tick from their own, so
  those groups' table levels, hidden fields and row rules apply to it, and History names it. It never holds more
  than its person: a group they leave is taken from it on its next call. My account shows each agent's access;
  disconnecting removes its role.

## On a phone

Every screen works at phone width, with touch wording and tap-to-open records. Tabella can be added to the home
screen (Share → Add to Home Screen on iPhone, Install app in Chrome) and then opens as its own app. It needs the
connection to the server: nothing is kept on the phone for use offline.

**Swipe actions:** swipe a record right to tick or untick the view's first checkbox field (or, with none, to open
it), and left to delete it, after asking. In the grid the swipe starts on the record's number or its frozen fields,
so the rest of the row still scrolls sideways; gallery cards swipe anywhere.

## Running it

One-command Docker install and upgrade, backups, Tailscale for private access (Funnel for public), security notes: `DEPLOY.md`.

## Not yet

- Open security findings are listed in `docs/SECURITY-REVIEW.md` (none above low severity).
- Reading a real inbox over IMAP is not covered by the suite: replies reach the tests through `POST /hooks/mail`, the
  door a workflow tool would use. Check it against a real mailbox after any change there.
- The suite tests the Airtable, Baserow and NocoDB importers against recorded stand-ins; they were also tried
  against real bases during development.
- Filter groups go one level deep (“A and (B or C)”), not deeper.
- Only administrators make workspaces; a workspace's builders make its tables and fields.
- Each server uses about 13 PostgreSQL connections (requests 5, accounts 2, admin 2, job queue 2, two LISTEN); size
  `max_connections` for the number of servers.
- Following a whole table or view; a digest instead of single emails.
- Formulas built on other live formulas (one that uses linked records can't feed another yet).
- Dashboards, charts and custom interfaces; plugins; single sign-on (OIDC, SAML).
- Undo for structure changes (a deleted field or table is final apart from backups).
