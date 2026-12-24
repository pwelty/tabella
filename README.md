# Tabella

A self-hosted, open-source database with a friendly spreadsheet feel, on plain PostgreSQL: workspaces, tables, typed
fields, linked records, views, forms and automations. Underneath, every table is a real PostgreSQL table, every person
is a real PostgreSQL role, and the database itself decides who can see and change what.

![The Pieces table of the demo pottery studio in Tabella's grid view](docs/screenshots/grid.png)

- **Your data stays yours.** Tables built in Tabella are ordinary SQL tables with your own column names, so `psql`,
  BI tools and backups understand them. Tabella keeps its own settings (labels, colours, views) in a separate
  `tabella` schema.
- **Permissions the database enforces.** Groups are PostgreSQL roles. Table access, hidden and read-only fields and row
  rules are GRANTs, column privileges and row-level security, so they hold in the app, the API, AI agents and direct
  SQL alike.
- **Agents are people too.** An MCP server with OAuth lets ChatGPT, Claude and other agents work in Tabella as the
  person who connected them, or as an agent with its own access, under the same rules as everyone else.
- **Data by email, no login.** Anyone can add a record, or correct one, by replying to an email from Tabella.

## A look around

Every screenshot is the demo workspace, a made-up pottery studio you can add when you create the first administrator.

| | |
|---|---|
| ![A kanban board of pieces grouped by status](docs/screenshots/board.png) | ![A record open beside the grid, with linked glazes](docs/screenshots/record.png) |
| Kanban, gallery, calendar, timeline, Gantt and form views of the same table. | Open a record for every field, its links, comments and history. |

![Per-table access for a group](docs/screenshots/access.png)

Access is set group by group and table by table. Each choice is a PostgreSQL GRANT, and "All fields, all rows" opens
hidden fields, read-only fields and row rules.

## What it does

- **Tables and fields:** text, long text, number, currency, date, checkbox, single and multiple choice, email, URL,
  person, attachments, links between tables, formulas, lookups, rollups and counts, buttons, votes, AI fields,
  created/modified time and by, autonumber.
- **Views:** grid (sort, filter, group, hide and reorder fields), gallery, kanban, calendar, timeline, Gantt and form,
  saved and shared. Tables of any size load in pages.
- **People:** invitations, open or invite-only sign-up, groups, per-table access with hidden or read-only fields and row
  rules, two-step sign-in, themes.
- **Safe editing:** every change is checked by PostgreSQL; a change made elsewhere since you opened a record is caught,
  not overwritten. Live updates show other people's changes as they happen. History records every change and who
  made it, with undo.
- **Working together:** comments with mentions, notifications, votes.
- **Automations:** when a record is added, changed or deleted, or on a schedule: update records, add records, call a
  webhook, send an email.
- **Import:** CSV files, and whole bases from Airtable, Baserow and NocoDB (tables, choices, links, attachments).
- **Forms:** share a form view as a link anyone can fill in (off until an administrator allows it).
- **Collect and update data by email:** "Send by email" mails a form's questions to anyone, and each reply becomes a
  record; "Ask by email" mails a record's fields to someone to complete or correct, and the reply changes only what
  they edited. No account or sign-in. Answers count only from the address it went to, only as a reply to that email,
  and only while its code is open (a day by default).
- **API and agents:** a REST API with personal keys (`docs/API.md`), an MCP server with OAuth for AI agents, and an n8n
  node. All of them act as a person or an agent, never as a superuser.

## Why Tabella

I built Tabella in 2026 for my own needs, around the things I actually had to get done, and I'm sharing it to see
whether it's useful to anyone else. It rests on five ideas.

1. **Your exit strategy is your Postgres database.** Every table you build is an ordinary PostgreSQL table with your
   own column names. Point `psql`, a BI tool or your backups at it, or point Tabella at a database you already have.
   Even the permissions are Postgres's own roles, grants and row-level security. Nothing is locked in.
2. **A thin, fun layer on top.** Views, formulas, comments, history with undo, live updates, automations and AI fields,
   kept deliberately small and simple: two containers (Tabella and Postgres), plain JavaScript with no build step, no
   massive platform or framework to bog you down.
3. **Made for AI agents.** An MCP server with OAuth lets Claude, ChatGPT and others work as the person who connected
   them, or with access of their own, under the same rules as everyone else. History shows what each agent changed.
4. **Made by visually sensitive people.** Seven colour palettes or your own, Google Fonts for text and headings, text
   size, compact to roomy spacing, corner shape, and colour rules for records and cells. Each person picks their own.
5. **Anyone can add data by email, no login.** Email a form to someone and they answer by replying; their reply
   becomes a record. Email a record to someone and they correct it the same way, changing only the lines they edit.
   Nobody needs an account, an app or your network: family, clients, volunteers and suppliers just use their own
   email. Answers count only from the address it went to, only as a reply to that email, and only while it's open.

It's new and has one maintainer. If you're coming from Airtable, Baserow or NocoDB, Tabella imports whole bases from
all three.

## What it doesn't do yet

- No hosted version: you run it yourself (one command with Docker, below).
- No dashboards, charts or custom interfaces (point any BI tool at the database instead); no plugins.
- Filters nest only one level of groups; a formula that uses linked records can't feed another formula.
- Structure changes (deleting a field or a table) can't be undone except from a backup.
- Single sign-on (OIDC, SAML) isn't built.

The full list is at the end of [FEATURES.md](docs/FEATURES.md). **What comes next is in the [roadmap](docs/ROADMAP.md).**

## Install

On any machine with Docker:

```sh
git clone https://github.com/pwelty/tabella.git && cd tabella
./install.sh
```

It writes `deploy/tabella.env` with random passwords, starts PostgreSQL and Tabella, and prints a one-time link to
create the first administrator, with the option of adding the demo workspace. It builds Tabella from the folder.

To run the ready-made image instead of building, add one line to `deploy/tabella.env` before running `./install.sh`:

```sh
TABELLA_IMAGE=ghcr.io/pwelty/tabella:1.0.0   # or :stable for each release, :edge for every tested commit
```

Upgrade with `git pull && ./install.sh`. HTTPS, backups, updates and monitoring are up to you; tips for each, and how I
run my own (self-updating, on a tailnet, backed up nightly, watched in Grafana), are in [DEPLOY.md](docs/DEPLOY.md).

## Develop

Needs Node 22+ and PostgreSQL 17.

```sh
npm ci
cp deploy/tabella.env.example .env   # then set DATABASE_URL and ADMIN_DATABASE_URL for your database
npm start                            # http://127.0.0.1:4318
npm test                             # every suite, on a throwaway database named tabella_test
```

The server migrates its own schemas at start-up and prints a setup link while there are no accounts. `npm test` drops
and rebuilds `tabella_test` on the same server (it refuses any other name), drives a real browser and the API against
it, and checks the main database is unchanged afterwards.

No build step: ESM JavaScript on Node, Hono, HTMX fragments, Tabulator for the grid, node-postgres.

**A development machine from scratch.** I work on an Ubuntu VM; any Linux or Mac works the same way.

1. PostgreSQL 17 (on Ubuntu from the PostgreSQL apt repository, `postgresql-17`). If another version already uses
   port 5432, give Tabella a cluster of its own: `sudo pg_createcluster 17 tabella --port 5433` and
   `sudo systemctl enable --now postgresql@17-tabella`.
2. A login role and a database for development: `sudo -u postgres psql -p 5433 -c "create role tabella_dev login
   superuser password '…'"` and `sudo -u postgres createdb -p 5433 -O tabella_dev tabella`. The tests create and drop
   roles and the `tabella_test` database, so this role needs those rights; keep it for development only.
3. `.env` (mode 600) with `DATABASE_URL` and `ADMIN_DATABASE_URL` both set to
   `postgres://tabella_dev:…@127.0.0.1:5433/tabella`.
4. `npm ci`, then `npx playwright install chromium` for the browser the tests drive.
5. `npm test`. It takes about a quarter of an hour. A few checks have time limits (the 12,000-row grid has 30 s and needs
   about 21 s on four shared cores), so on a busy machine rerun a timed-out suite on its own before suspecting the code.

## Contributing

Every kind of contribution is welcome, and you don't need to write code to help:

- **Comments, questions, bug reports and feature requests:** open an issue or join one. Telling me what broke or
  what you wish Tabella did is as useful as a pull request. The templates ask for what helps. It's fine if your
  agent, bot or model files them for you; I'm not precious about who does the typing.
- **Pull requests:** small and focused is best, one change at a time, with the tests passing (`npm test`). For anything
  bigger than a fix, open an issue first so we can talk it through.
- **AI-assisted work is welcome.** Much of Tabella was written with an AI coding assistant. Use one if you like; just
  understand what you submit and say in the pull request that an assistant helped. A person stands behind every pull
  request and signs the agreement below.

Only code needs paperwork: on your first pull request a bot asks you to sign the contributor licence agreement
(`CLA.md`) with a one-line comment. You keep the copyright in your work; the agreement just keeps Tabella's licensing
options open. There are no plans for a paid version.

`CONTRIBUTING.md` has the house rules, and everyone here follows `CODE_OF_CONDUCT.md`. Security problems go through
`SECURITY.md`, not public issues.

## Configuration

Environment variables (the full list with comments is `deploy/tabella.env.example`):

- `DATABASE_URL`: the server's login role. It holds no data rights of its own; it switches to each person's role.
- `ADMIN_DATABASE_URL`: an owner role with CREATEROLE, for migrations and admin actions (accounts, groups, building
  tables). Ordinary requests never use it.
- `BETTER_AUTH_URL`: the public address. `ALLOWED_HOSTS`: `host:port` values accepted in requests. `TRUST_PROXY=1`
  only behind a proxy that sets `X-Forwarded-For`.
- `PORT` (4318), `HOST` (127.0.0.1), `FILES_DIR` (attachments), `TABELLA_SCHEMAS` (limit which schemas show),
  `TABELLA_ROLE_PREFIX` (names of the roles Tabella creates), `SMTP_URL` and `MAIL_FROM` (email), `DB_POOL_MAX`.

## Documentation

- [docs/ROADMAP.md](docs/ROADMAP.md): what comes next.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it is built, request by request.
- [docs/PERMISSIONS.md](docs/PERMISSIONS.md): accounts, roles, groups, limits, agents and keys.
- [docs/FEATURES.md](docs/FEATURES.md): what exists, and what doesn't yet.
- [docs/CONNECT-AGENTS.md](docs/CONNECT-AGENTS.md): connecting an AI agent (Claude Code, Hermes, ChatGPT…) or a script.
- [docs/API.md](docs/API.md): the REST API.
- [docs/DEPLOY.md](docs/DEPLOY.md): running it for real, with security notes and how versions and releases work.
- [docs/MONITORING.md](docs/MONITORING.md): the `/metrics` endpoint, what every number means, and what to do when an alert fires.
- [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md): the internal security review: what was checked, fixed, and left open.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.
- [CONTRIBUTING.md](CONTRIBUTING.md), [CLA.md](CLA.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [SECURITY.md](SECURITY.md).

## About the author

I'm Paul Welty, a philosopher who designs and builds AI systems for organizations and writes about what it takes to
do that well. I built Tabella in 2026 for my own needs, around the things I actually had to get done, and I'm sharing
it to see whether it's useful to anyone else. More about me at [paulwelty.com](https://www.paulwelty.com).

## Licence

GNU Affero General Public License, version 3. See `LICENSE`.
