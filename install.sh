#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# One-command install with Docker: creates deploy/tabella.env with random passwords if it doesn't exist, builds and
# starts PostgreSQL and Tabella, waits until Tabella answers, and prints the link that creates the first administrator.
set -e
cd "$(dirname "$0")"
ENV=deploy/tabella.env
if [ ! -f "$ENV" ]; then
  umask 077
  rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
  cat > "$ENV" <<CONF
PG_OWNER=tabella_owner
PG_OWNER_PASSWORD=$(rand)
PG_DATABASE=tabella
APP_DB_PASSWORD=$(rand)
BETTER_AUTH_URL=http://127.0.0.1:4318
ALLOWED_HOSTS=127.0.0.1:4318,localhost:4318
APP_PORT=4318
CONF
  echo "Created $ENV (keep it private; it holds the database passwords)."
fi
APP_PORT=$(grep '^APP_PORT=' "$ENV" | cut -d= -f2); APP_PORT=${APP_PORT:-4318}
# The app runs as uid 1000 (node) in its container and writes attachments to this folder.
FILES=$(grep '^FILES_HOST_DIR=' "$ENV" | cut -d= -f2); FILES=${FILES:-./storage/attachments}
mkdir -p "$FILES" && { [ "$(id -u)" != 0 ] || chown 1000:1000 "$FILES"; }
# The token the monitoring system presents to read /metrics: made once, kept in a file only the app's user can read.
mkdir -p deploy/secrets && chmod 700 deploy/secrets
if [ ! -s deploy/secrets/metrics-token ]; then (umask 077; od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > deploy/secrets/metrics-token); echo "Created deploy/secrets/metrics-token (give it to your Prometheus as the bearer token for /metrics)."; fi
if [ "$(id -u)" = 0 ]; then chown 1000:1000 deploy/secrets/metrics-token && chmod 400 deploy/secrets/metrics-token; else chmod 444 deploy/secrets/metrics-token; fi
# TABELLA_IMAGE in the settings means a ready-made image: pull it. Otherwise build from this folder. Either way this
# starts db and app, plus the services COMPOSE_PROFILES switches on (the updater, Tailscale).
IMAGE=$(grep -s '^TABELLA_IMAGE=' "$ENV" | cut -d= -f2-)
if [ -n "$IMAGE" ]; then
  docker compose --env-file "$ENV" pull app || { echo "Couldn't pull $IMAGE (TABELLA_IMAGE in $ENV). Check the name and tag, or remove the line to build from this folder."; exit 1; }
  docker compose --env-file "$ENV" up -d --no-build
else docker compose --env-file "$ENV" up -d --build; fi
printf 'Starting Tabella'
i=0; until curl -fs http://127.0.0.1:${APP_PORT:-4318}/health >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 90 ] && { echo; echo 'Tabella did not start; see: docker compose logs app'; exit 1; }; printf '.'; sleep 2; done; echo
LINK=$(docker compose --env-file "$ENV" logs app 2>/dev/null | grep -o 'http[^ ]*/setup?token=[^ ]*' | tail -1)
if [ -n "$LINK" ]; then echo "Tabella is running. Create the first administrator here: $LINK"; else echo "Tabella is running at http://127.0.0.1:$APP_PORT"; fi
