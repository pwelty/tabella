# Deploying Tabella

Tabella is one Node process, one PostgreSQL 17 database and a folder of attachments. `compose.yaml` runs all of it on any host with Docker. Nothing in it is reachable from another machine until the `tailnet` profile (Tailscale) is started, and nothing is public until Funnel is switched on.

## Host

Anything that runs Docker: a home server, a small VPS, a cloud VM. Tabella needs a long-running process and its own
PostgreSQL, so static hosts and serverless platforms (Cloudflare Pages or Workers and the like) don't fit. The same
`compose.yaml` runs anywhere, so moving hosts is a backup and a restore.

## Files

- `Dockerfile`: the web server image. Production dependencies only, runs as the `node` user, health check on `/health`.
- `compose.yaml`: `db` (postgres:17, data in the `pgdata` volume, no published port), `app` (published on `127.0.0.1` only), `backup` (profile `tools`), `tailscale` (profile `tailnet`, serving rules in `deploy/tailscale/serve.json`), `updater` (profile `updates`, `deploy/update.sh`).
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
`./install.sh`. The image's tag is the channel it follows:

- `ghcr.io/pwelty/tabella:stable` (also `:latest`): each release.
- `ghcr.io/pwelty/tabella:edge`: every commit on `main` that passes the tests.
- `ghcr.io/pwelty/tabella:1.2.0` (or `:1.2`): exactly that version (or that line).

Images are built only from commits whose tests passed, for amd64 and arm64.

**Updating by itself.** Add `COMPOSE_PROFILES=updates` to `deploy/tabella.env` and run `./install.sh`. That starts
the `updater` service (`deploy/update.sh`), which every `TABELLA_UPDATE_EVERY` minutes (60):

1. pulls `TABELLA_IMAGE`; if that brings a new image,
2. backs up the database into `BACKUP_HOST_DIR` (`before-update-<time>.dump` and its roles file),
3. replaces the app and waits up to `TABELLA_UPDATE_WAIT` seconds (300) for `/health` to report the new version;
4. if it doesn't come up, puts the previous image back, restores that backup (the new version may already have
   changed the schema) and skips that image until a newer one is published.

Its log says what it did: `docker compose --env-file deploy/tabella.env logs updater`. It drives Docker through the
Docker socket, which amounts to root on the host, so it is off unless you switch it on. Backups it took are deleted
after `BACKUP_KEEP_DAYS`.

**Updating by hand.** With an image: `docker compose --env-file deploy/tabella.env pull app && ./install.sh`. From
source: `git pull && ./install.sh`. The schema migration is idempotent and runs at start-up; data stays in the
`pgdata` volume and the files folder. Take a backup first (below).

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

## Public access

The `tailnet` profile adds a Tailscale container that joins your tailnet as its own machine (`TS_HOSTNAME`, default `tabella`) and serves Tabella at `https://<TS_HOSTNAME>.<tailnet>.ts.net` with a real certificate. Set:

- `BETTER_AUTH_URL=https://tabella.<tailnet>.ts.net`
- `ALLOWED_HOSTS=tabella.<tailnet>.ts.net,127.0.0.1:4318`
- `TRUST_PROXY=1`

and start with `--profile tailnet`. With no `TS_AUTHKEY`, `docker compose logs tailscale` shows a sign-in link; opening it adds the machine to your tailnet. No port is opened anywhere, and only devices on your tailnet can reach it.

To make it reachable from the whole internet (needed for ChatGPT's MCP connection), set `AllowFunnel` to `true` in `deploy/tailscale/serve.json`, allow Funnel for the machine in the tailnet's access policy, and restart the `tailscale` container. Any other HTTPS proxy in front of `app:4318` works too, with the same three settings.

## Backups

`docker compose --env-file deploy/tabella.env run --rm backup` writes `<db>-<time>-roles.sql` and `<db>-<time>.dump` (mode 600) into `BACKUP_HOST_DIR` and checks the dump's table of contents. `deploy/backup-nightly.sh` runs that and deletes backups older than `BACKUP_KEEP_DAYS` (14); schedule it nightly, e.g. `30 2 * * * /path/to/tabella/deploy/backup-nightly.sh`. Copy the backups folder off the machine together with the attachments folder. A backup counts only after a restore into a scratch database has been checked.

For an off-site copy in one piece, `deploy/export.sh` writes a tar to standard output with the dump, the roles, the settings and secrets, the attachments and a checksum list, so another machine can pull it over SSH: `ssh root@host 'sh /srv/apps/tabella/deploy/export.sh' > tabella-export.tar`. It only reads; the app keeps running.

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
