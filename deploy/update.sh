#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tabella's updater: keeps the app on the newest image of the channel TABELLA_IMAGE names, safely.
# It runs as the `updater` service (compose profile "updates"; switch it on with COMPOSE_PROFILES=updates in
# deploy/tabella.env) and every TABELLA_UPDATE_EVERY minutes (default 60):
#   1. pulls TABELLA_IMAGE (ghcr.io/pwelty/tabella:stable follows releases, :edge every tested commit; a version
#      number such as :1.2.0 never moves);
#   2. if that gives a new image: backs up the database (the `backup` service), replaces the app, and waits for
#      /health to answer with the new version;
#   3. if it doesn't within TABELLA_UPDATE_WAIT seconds (default 300): puts the previous image back, restores the
#      backup taken in step 2 (the new version may have changed the schema), starts the old app again and skips
#      that image until a newer one is published.
# Every step is written to the updater's log: docker compose --env-file deploy/tabella.env logs updater
# `sh deploy/update.sh once` inside the container (docker compose ... run --rm updater once) checks a single time.
set -u
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# Compose gives bind mounts as paths on the host. The project folder is mounted at /project; a link at its host path
# lets compose, run from here, resolve the same files and hand the daemon the same host paths.
SELF=$(docker inspect "$(hostname)" --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}} {{index .Config.Labels "com.docker.compose.project"}}') || { log "Can't see the updater's own container; is /var/run/docker.sock mounted?"; exit 1; }
HOSTDIR=${SELF% *}; export COMPOSE_PROJECT_NAME=${SELF#* }
if [ "$HOSTDIR" != /project ]; then mkdir -p "$(dirname "$HOSTDIR")" && ln -sfn /project "$HOSTDIR"; fi
cd "$HOSTDIR" || exit 1
ENV=deploy/tabella.env
dc() { docker compose --env-file "$ENV" "$@"; }
setting() { grep -s "^$1=" "$ENV" | tail -1 | cut -d= -f2-; }
STATE=/state/skip   # the image ID that failed its health check, so it isn't tried again and again

health() { # prints the version /health reports, or nothing
  wget -qO- -T 5 http://app:4318/health 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p'
}

check() {
  IMAGE=$(setting TABELLA_IMAGE)
  [ -n "$IMAGE" ] || { log "TABELLA_IMAGE isn't set in $ENV, so there's nothing to follow (e.g. ghcr.io/pwelty/tabella:stable)."; return; }
  APP=$(dc ps -q app)
  [ -n "$APP" ] || { log "The app isn't running; not updating."; return; }
  CUR=$(docker inspect "$APP" --format '{{.Image}}')
  # Keep the running image under a second name before the pull moves TABELLA_IMAGE, so it can come back.
  docker tag "$CUR" tabella-updater:previous 2>/dev/null || docker tag "$IMAGE" tabella-updater:previous \
    || { log "Can't keep a copy of the running image to roll back to; not updating."; return; }
  docker pull -q "$IMAGE" >/dev/null 2>&1 || { log "Couldn't pull $IMAGE; trying again later."; return; }
  NEW=$(docker image inspect "$IMAGE" --format '{{.Id}}')
  [ "$NEW" = "$CUR" ] && return
  # The image that failed before: put the name back on the running one, so a restart or `up` doesn't pick it up.
  if [ "$NEW" = "$(cat "$STATE" 2>/dev/null)" ]; then docker tag tabella-updater:previous "$IMAGE"; return; fi
  VER=$(docker image inspect "$IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')
  OLD=$(health)
  log "New image for $IMAGE (${VER:-unlabelled}); running ${OLD:-unknown}. Backing up first."
  STAMP=$(date -u +%Y%m%dT%H%M%SZ)
  DUMP="before-update-$STAMP"
  if ! OUT=$(dc --profile tools run --rm -T --entrypoint sh backup -c "umask 077 && pg_dumpall --roles-only -f /backups/$DUMP-roles.sql && pg_dump -Fc -f /backups/$DUMP.dump && pg_restore -l /backups/$DUMP.dump >/dev/null" 2>&1); then
    docker tag tabella-updater:previous "$IMAGE"; log "The backup failed, so the update was not applied:"; echo "$OUT"; return
  fi
  log "Backed up to $DUMP.dump. Replacing the app."
  dc up -d --no-deps --no-build --pull never app >/dev/null 2>&1
  WAIT=$(setting TABELLA_UPDATE_WAIT); WAIT=${WAIT:-300}; i=0; GOT=
  while [ $i -lt "$WAIT" ]; do
    GOT=$(health); [ -n "$GOT" ] && [ -z "$VER" -o "$GOT" = "$VER" ] && break; GOT=
    # A new version that keeps crashing won't come good: stop waiting after its third start.
    [ "$(docker inspect "$(dc ps -aq app)" --format '{{.RestartCount}}' 2>/dev/null || echo 0)" -ge 2 ] && break
    sleep 5; i=$((i + 5))
  done
  if [ -n "$GOT" ]; then
    log "Updated: ${OLD:-unknown} -> $GOT."
    rm -f "$STATE"
    KEEP=$(setting BACKUP_KEEP_DAYS); KEEP=${KEEP:-14}
    dc --profile tools run --rm -T --entrypoint sh backup -c "find /backups -maxdepth 1 -name 'before-update-*' -mtime +$KEEP -delete" >/dev/null 2>&1
    docker image prune -f --filter "label=org.opencontainers.image.title=tabella" >/dev/null 2>&1
    return
  fi
  log "The new version didn't come up (it must answer /health within ${WAIT}s). Rolling back to ${OLD:-the previous image} and restoring $DUMP.dump."
  dc logs --tail 40 app 2>&1 | sed 's/^/  app: /'
  echo "$NEW" > "$STATE"
  dc stop app >/dev/null 2>&1
  docker tag tabella-updater:previous "$IMAGE"
  OUT=$(dc --profile tools run --rm -T --entrypoint sh backup -c "dropdb --force --if-exists --maintenance-db=postgres \"\$PGDATABASE\" && pg_restore -C -d postgres /backups/$DUMP.dump" 2>&1) \
    || { log "Restoring $DUMP.dump failed, so the database needs a hand (docs/DEPLOY.md, Backups):"; echo "$OUT"; }
  dc up -d --no-deps --no-build --pull never app >/dev/null 2>&1
  i=0; while [ $i -lt "$WAIT" ] && [ -z "$(health)" ]; do sleep 5; i=$((i + 5)); done
  if [ -n "$(health)" ]; then log "Rolled back: running $(health) again. That image is skipped until a newer one is published."
  else log "Rolled back, but the previous version isn't answering either. See: docker compose logs app"; fi
}

if [ "${1:-}" = once ]; then check; exit 0; fi
log "Updater on: following $(setting TABELLA_IMAGE)."
while :; do
  check
  EVERY=$(setting TABELLA_UPDATE_EVERY); sleep $(( ${EVERY:-60} * 60 ))
done
