# Tests

`npm test` runs every suite against a throwaway `tabella_test` database on the PostgreSQL in `.env`, and checks
that the database it points at as the live one is unchanged afterwards. Run one suite with
`node --env-file=.env tests/<name>.mjs`. GitHub runs the same suites on PostgreSQL 17 with Chromium for every push
(`.github/workflows/app-tests.yml`).

## The suites

| Suite | What it proves |
| --- | --- |
| `acceptance` | Discovery, grid, drawer, editing with PostgreSQL readback, conflicts, refusals, links, views, filters, gallery, read-only grants, phone width, and the main database unchanged |
| `accounts` | First-run setup, invitations, groups, sign-up modes, disable/enable, reset links, my account, deleting accounts |
| `build` | Workspaces, tables, every field type and links built in the browser, with the PostgreSQL structure checked |
| `agents` | MCP over OAuth (registration, PKCE, consent) as three people; the four tools and their actions; tools offered by what the person may do; an agent approved to read only; an agent with a role of its own in chosen groups; disconnecting |
| `automations` | The editor (make, edit, test), triggers from the app and plain SQL, starts-to-match, the record button, incoming and signed outgoing webhooks, button fields, schedules, failures, the off switch |
| `import`, `importers` | CSV import through the page; Airtable, Baserow and NocoDB importers against recorded stand-in servers |
| `limits` | Hidden and read-only fields and row rules per group, in the app, the API and direct SQL |
| `twofactor` | Two-step sign-in on and off, codes, backup codes, agents, administrator reset |
| `forms` | Public form links: off by default, anonymous submissions, refusals, no read access, switching off |
| `bigtable` | 12,000 rows loaded in pages, counts, live patching, bounded kanban |
| `api` | REST API keys: made once, hashed, acting as their owner, read-only enforced by PostgreSQL, expiry and deletion |
| `demo` | The demo workspace builds the same every time, with its views |
| `settings` | Per-person settings (private by row-level security, used by the pages), appearance, and the admin Workspaces screen |
| `phone` | Every screen fits an emulated iPhone; a record opens and edits by touch; swipe actions |
| `metrics` | The `/metrics` endpoint and token, route labels and exactly-once counting, a real database outage, the automation engine and queue, live-update gauges |
| `attachments` | Attachments are links; pictures open in the viewer; download keeps the file's name; other files download |
| `people` | Person fields: the list of people, names in the grid and record, assignment notices from the app and plain SQL, row rules |
| `builders` | A workspace's builders: named by an administrator, build there and nowhere else, stopped at once when removed |
| `thumbs` | Thumbnails on upload and on first request, broken pictures, attachments in public forms and their limits |
| `filters` | Filter groups from the panel, saved with the view, through the rows API; refusals |
| `undo` | Undo an edit from a record's history; restore a deleted record with its links; refusals |
| `formulas` | Formulas over rollups, counts, lookups and other formulas: values, sort, filter, the SQL view, refusals |
| `integrations` | Webhook subscriptions (signature, owner's view, retries) and the fuller REST API (upsert, batch, views, comments, links, files, structure, read-only keys) |
| `timeline` | Timeline and Gantt: layout, lanes, dragging and stretching bars, zoom, dependency arrows, read-only |
| `colors` | Colour rules for rows and single cells (live, saved, on cards), option colours, the summary bar and its SQL |
| `n8n` | The n8n nodes called as n8n calls them: actions, paging, the trigger's subscription, signature and filters |
| `touches` | Field descriptions, frozen fields, row height, the duplicates filter, CSV into an existing table |
| `mailforms` | Mailbox settings (sealed, closed to roles), emailing a form, replies into records, corrections, refusals; a stand-in SMTP server |
| `comments` | Comments and mentions between two people, the live bell, PostgreSQL's limits on them, row rules, deletion |
| `ai` | AI settings (sealed key), adding an AI field, refused prompts, Generate in a record and for empty records, calls counted, refusals, an OpenAI-compatible server; a stand-in model |
| `ideas` | Votes (one per person, live, taken back, sort, filter, formulas, refusals in SQL), dragging records into the table's own order for two people, AI settings closed to accounts |
| `security` | Headers, what strangers learn, body limits, first-run setup, outbound address rules, admin endpoints as a member, script injection |
