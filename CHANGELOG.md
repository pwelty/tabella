# Changelog

What changed in each version of Tabella, newest first, written for the people who run and use it. Versions follow
`MAJOR.MINOR.PATCH`: a patch fixes things, a minor version adds things, a major version changes something you have to
act on when upgrading (it will say what). `npm run release` turns the Unreleased section into a version.

## Unreleased

### Documentation
- `docs/CONNECT-AGENTS.md`: how to connect an AI agent (Claude Code, Hermes Agent, the Claude and ChatGPT apps, any
  MCP client) or a script, when to use MCP with OAuth and when an API key, the three access choices on the approval
  page, and why an agent must be able to reach your Tabella's address.
- README, “Develop”: setting up a development machine from scratch, including PostgreSQL 17 on a port of its own.

## 1.1.0 (2026-12-08)

### Changed
- The repository now ships the app, its image and a plain `compose.yaml`, and leaves the rest of a deployment to you.
  The updater, the Tailscale service, the backup job and the Prometheus rules and Grafana dashboard are no longer
  part of `compose.yaml`: they are examples in `deploy/examples/`, off until you copy them, and `docs/DEPLOY.md`
  (“How I run it”) shows how I use them. It also has stack-neutral tips for HTTPS, backups, updates and monitoring.
  `/health`, `/metrics` and `deploy/export.sh` stay.

### Upgrading
- If you used the `updates` or `tailnet` profiles: copy `deploy/examples/compose.override.yaml` to the project
  folder and `update.sh` and `tailscale/` into `deploy/local/` (keeping your own `serve.json`), remove
  `COMPOSE_PROFILES` from `deploy/tabella.env`, and run `docker compose --env-file deploy/tabella.env up -d`. Your
  Tailscale state and the updater's memory are kept.

## 1.0.0 (2026-12-08)

The first public release. Tabella had 33 earlier versions as a private project; this summarises where they arrived.

### What's in it
- Workspaces, tables and fields on plain PostgreSQL, built in the app or discovered in a database you already have:
  text, numbers, currency, dates, choices, people, attachments, links, formulas, lookups, rollups, counts, buttons,
  votes and AI fields.
- Grid, gallery, kanban, calendar, timeline, Gantt and form views, saved and shared; filters with groups, sorting,
  grouping, colours and your own drag-and-drop order.
- People and access as PostgreSQL itself: accounts are roles, groups are roles, table access is GRANTs, hidden and
  read-only fields are column privileges, and row rules are row-level security. Invitations, sign-up modes and
  two-step sign-in.
- Editing you can trust: PostgreSQL checks every value, changes made elsewhere are caught rather than overwritten, live
  updates, a full history with undo, comments with mentions, and notifications.
- Automations on record changes and schedules; webhooks; email.
- Import from CSV, Airtable, Baserow and NocoDB; public form links; forms answered by email.
- A REST API with personal keys, an MCP server with OAuth for AI agents (acting as a person, or as an agent with its
  own access), and an n8n node.
- A demo workspace (a made-up pottery studio) offered when you create the first administrator.
- One-command install with Docker, a built-in backup job, and `/metrics` for monitoring.
- Ready-made images for amd64 and arm64 on two channels, `stable` (each release) and `edge` (every commit that passes
  the tests), and an optional updater that follows one: it backs up first, checks the new version answers, and rolls
  back (image and database) if it doesn't.

### Security
- An internal security review, refreshed for this release and checked by a second, independent pass, is published in
  `docs/SECURITY-REVIEW.md`, with what was fixed and what is left open.

### Upgrading
- No special action: this is the first public release. Install it as `docs/DEPLOY.md` describes.

