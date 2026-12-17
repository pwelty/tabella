# Deploying Tabella

Tabella is one Node process, one PostgreSQL 17 database and a folder of attachments. `compose.yaml` runs all of it on any host with Docker, listening on `127.0.0.1` only. The project publishes the source, the image and tagged releases; how you reach it, back it up, update it and watch it is your choice, and this page gives tips that fit any stack.

## Host

Anything that runs Docker: a home server, a small VPS, a cloud VM. Tabella needs a long-running process and its own
PostgreSQL, so static hosts and serverless platforms (Cloudflare Pages or Workers and the like) don't fit. The same
`compose.yaml` runs anywhere, so moving hosts is a backup and a restore.

## Files

- `Dockerfile`: the web server image. Production dependencies only, runs as the `node` user, health check on `/health`.
- `compose.yaml`: `db` (postgres:17, data in the `pgdata` volume, no published port), `app` (published on `127.0.0.1` only). Put your own additions (a proxy, a VPN sidecar, an update tool) in `compose.override.yaml`, which compose reads alongside it, and any files they need in `deploy/local/` (git-ignored).
- `deploy/tabella.env.example`: every setting. Copy to `deploy/tabella.env` (git-ignored) and fill in.

## Run

One command on a host with Docker:

```sh
./install.sh
```

It writes `deploy/tabella.env` (mode 600, random passwords) if there isn't one, builds and starts `db` and `app`, waits for `/health`, and prints the one-time setup link for the first administrator. The database creates the `tabella_app` login role on first start (`deploy/initdb/01-app-role.sh`); the server migrates its own schema at every start.

By hand, the same thing is `docker compose --env-file deploy/tabella.env up -d --build`.

## Ready-made images and updates

Instead of building, a server can run the published image: set `TABELLA_IMAGE` in `deploy/tabella.env` and run
`./install.sh`. Pick the tag by how you want to update:

- `ghcr.io/pwelty/tabella:1.2.0` (or `:1.2`): exactly that version (or that line). Nothing changes until you change it.
- `ghcr.io/pwelty/tabella:stable` (also `:latest`): moves to each release.
- `ghcr.io/pwelty/tabella:edge`: moves to every commit on `main` that passes the tests.

Images are built only from commits whose tests passed, for amd64 and arm64. Each carries its version in the
`org.opencontainers.image.version` label, and `/health` reports the same version once it runs.

**To update:** take a backup (below), then `docker compose --env-file deploy/tabella.env pull app && ./install.sh`
(with a version tag, change it first). From source: `git pull && ./install.sh`. The schema migration runs at start-up;
data stays in the `pgdata` volume and the files folder. Check that `/health` reports the new version.

Automating that is up to you: a scheduled job, Watchtower, your platform's own deploys. Whatever you use, back up
before each update and keep the previous image, because migrations only move forward and going back means restoring
the backup taken before the update.

## Versions and releases

Tabella has a version number (`package.json`), a `CHANGELOG.md` that says what each version changed, and a git tag per
release (`v1.0.0`). Settings shows the running version, and `/health` reports it.

- **Cut a release:** write what changed under “Unreleased” in `CHANGELOG.md`, commit, then `npm run release -- minor`
  (or `patch`, `major`, or a number). It runs every test suite, moves the notes under the new version with today's
  date, sets the version, commits and tags. `git push --follow-tags` publishes it: once the tag's tests pass, the
  image is tagged with the version, `stable` and `latest`, and servers on the stable channel pick it up.
- **Go back:** restore the backup taken before the upgrade, then run the earlier version (`TABELLA_IMAGE` with its
  number, or `git checkout v1.0.0 && ./install.sh`): migrations only move forward, so an older version is not
  promised to run on a newer database.

## Move an existing Tabella database

The data and the roles travel separately: `pg_dump` carries tables, grants and ownership but not the roles themselves.

1. With the old server stopped: `pg_dumpall --roles-only` and `node --env-file=.env scripts/backup.mjs move`
   (a custom-format dump).
2. Copy both files and the attachments folder (`FILES_DIR`) to the new host.
3. On the new host, start only `db`, load the roles file with `psql`, then `pg_restore -d tabella` the dump.
4. Set `APP_DB_PASSWORD` to the server login role's password from the old setup.
5. Start `app`, sign in as a few people, and compare row counts before retiring the old copy.

## Reaching it from other machines

The app listens on `127.0.0.1:4318`. Put any HTTPS reverse proxy in front of it (Caddy, nginx, Traefik, a Tailscale or
Cloudflare tunnel), then set in `deploy/tabella.env`:

- `BETTER_AUTH_URL=https://tabella.example.org` (the address people use)
- `ALLOWED_HOSTS=tabella.example.org,127.0.0.1:4318`
- `TRUST_PROXY=1`, so sign-in limits see the client's address from `X-Forwarded-For`

Agents running on a machine on the same private network (Claude Code, Hermes Agent) can connect without a public
address; connectors added in hosted apps such as ChatGPT may call from the provider's servers and need one
([CONNECT-AGENTS.md](CONNECT-AGENTS.md)). If imports or the mailbox must reach a private network the host itself can't, set
`OUTBOUND_PROXY` to an HTTP proxy that can.

## Backups

What to keep: the database (with its roles), the attachments folder (`FILES_HOST_DIR`) and `deploy/tabella.env`.

- **One piece, off-site:** `deploy/export.sh` writes a tar to standard output with the dump, the roles, the settings
  and secrets, `compose.override.yaml` and `deploy/local/` if you have them, the attachments and a checksum list. It
  only reads; the app keeps running. From another machine: `ssh you@host 'sh /path/to/tabella/deploy/export.sh' > tabella-export.tar`.
- **Just the database:** `docker compose --env-file deploy/tabella.env exec -T db sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > tabella.dump`
  and `... exec -T db sh -c 'pg_dumpall --roles-only -U "$POSTGRES_USER"' > roles.sql`. A dump doesn't include roles,
  and Tabella's accounts and groups are roles, so keep both.

Schedule it with whatever you already use (cron, a systemd timer, your backup tool), keep copies off the machine, and
count a backup only once a restore into a scratch database has been checked. Keep `BETTER_AUTH_SECRET` (or the stored
secret, which is in the dump) with it, or saved import tokens must be entered again after a restore.

## Monitoring

`GET /health` is public and answers 200 with the version when the server can query its database: point any uptime
check at it. `GET /metrics` gives requests, database pools, automations and live updates in the Prometheus format,
behind a bearer token in `deploy/secrets/metrics-token`; [MONITORING.md](MONITORING.md) says what each number means
and what to check when one looks wrong. Logs go to the containers' output (`docker compose logs app`), rotated at
five files of 10 MB.

## How I run it

None of this is needed, and you can set all of it up your own way. But I care about four things on my own server, so
here is how I do them. The files are in [`deploy/examples/`](../deploy/examples), off until you copy them.

1. **It updates itself.** My server follows `:edge`. An `updater` container checks every hour; when there's a new
   image it backs up the database, swaps the app, and waits for `/health` to report the new version. If it doesn't,
   it puts the old image back, restores that backup, and skips the bad image until a newer one appears.
   Files: `update.sh` and the `backup` and `updater` services in `compose.override.yaml`.
2. **It's on my tailnet, not the internet.** A Tailscale container joins my tailnet as its own machine and serves
   Tabella at `https://tabella.<my-tailnet>.ts.net` with a real certificate. No port is open anywhere. It also gives
   the app a proxy into the tailnet (`OUTBOUND_PROXY=http://tailscale:1055`), which is how my Tabella reads a mailbox
   on another tailnet machine. Files: the `tailscale` service and `tailscale/serve.json` (Funnel off; set
   `AllowFunnel` to `true` to make it public). Set `BETTER_AUTH_URL` and `ALLOWED_HOSTS` to the tailnet address and
   `TRUST_PROXY=1`. Without `TS_AUTHKEY`, `docker compose logs tailscale` shows a link to approve the machine.
3. **It's backed up off the machine every night.** Another machine runs `backup-offsite.sh` at 4:45, which pulls
   `deploy/export.sh`'s tar over SSH, and then hands the folder to restic. Now and then I restore one into a scratch
   database to check it.
4. **I can see how it's doing in Grafana.** Prometheus scrapes `/metrics` with the token from
   `deploy/secrets/metrics-token`, and a blackbox probe checks `/health`. Files in `monitoring/`: the scrape job,
   eleven alert rules (with tests: `promtool test rules tabella.rules.test.yml`) and the “Tabella / Overview”
   dashboard. [MONITORING.md](MONITORING.md) explains each alert.

To use them: copy `deploy/examples/compose.override.yaml` to the project folder, copy the files it names into
`deploy/local/` (git-ignored, and included by `deploy/export.sh`), delete the services you don't want, add their
settings to `deploy/tabella.env`, and run `docker compose --env-file deploy/tabella.env up -d`. `git pull` never
touches either place.

## Security notes

- Every request is one PostgreSQL transaction as the signed-in person's role, so the database decides what anyone can read or change, including agents (MCP) and automations, which have roles of their own.
- Writes need a same-origin `Origin` header except the cookie-free endpoints (OAuth, `/mcp`, `/api/v1/` with a key, public forms); the `Host` header must be in `ALLOWED_HOSTS`. Pages send a strict Content-Security-Policy, `nosniff`, `no-referrer` and `frame-ancestors 'none'`; uploaded files other than images download rather than render.
- Request bodies are capped at 105 MB before they are read; uploads at 25 MB a file and CSV at 20 MB.
- Sign-in is rate limited by client address (from the socket, or `X-Forwarded-For` only with `TRUST_PROXY=1`).
- Imports from Baserow, NocoDB and Airtable use a token either pasted for one import (then forgotten) or saved as a connection: encrypted with AES-256-GCM under a key derived from the installation secret, readable only by administrators through the server, never sent back to the browser. Keep `BETTER_AUTH_SECRET` (or the stored secret) with your backups, or saved tokens must be entered again after a restore. The server fetches the address an administrator types, so on a shared network it can reach internal addresses: only administrators can start an import.
- Fonts are loaded from Google Fonts by default, so people's browsers contact `fonts.googleapis.com` and `fonts.gstatic.com` (the Content-Security-Policy allows exactly those). For a private or offline installation, turn off “Load fonts from Google Fonts” in Settings: Tabella then uses fonts already on each device and contacts nothing outside itself.
- The server only fetches http and https addresses, never link-local ones (where clouds keep machine credentials).
  Webhooks made by members, who aren't administrators, reach the public internet only: not this server, its private
  network or a tailnet. The address a name resolves to when connecting is the one checked, so a name that answers
  differently the second time gets nowhere. `OUTBOUND_ALLOW_HOSTS` lists exact hosts they may reach besides (an
  internal n8n, say). Imports, automations and webhooks set up by administrators may reach private addresses; set
  `OUTBOUND_BLOCK_PRIVATE=1` on a hosted, multi-customer installation to refuse those for everyone.
- The full internal review, with what is still open, is `SECURITY-REVIEW.md`.
- Run `npm audit --omit=dev` before each release (0 known vulnerabilities on 2026-11-21).
- Two-step sign-in is available to everyone (My account). Field limits and row rules are enforced by PostgreSQL.
- Public form links are off until an administrator allows them; each link has a role that may only insert its fields,
  submissions are throttled per address, and a hidden field catches simple robots.
- API keys are stored as SHA-256 hashes, limited to 600 requests a minute, and stop working when deleted, expired or
  when their owner is disabled.
