#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Nightly backup for cron: roles + checked pg_dump into BACKUP_HOST_DIR, then delete backups older than BACKUP_KEEP_DAYS.
set -e
cd "$(dirname "$0")/.."
ENV=deploy/tabella.env
KEEP=$(grep -s '^BACKUP_KEEP_DAYS=' "$ENV" | cut -d= -f2); KEEP=${KEEP:-14}
DIR=$(grep -s '^BACKUP_HOST_DIR=' "$ENV" | cut -d= -f2); DIR=${DIR:-./backups}
mkdir -p "$DIR" && chmod 700 "$DIR"
docker compose --env-file "$ENV" --profile tools run --rm backup
find "$DIR" -maxdepth 1 -type f \( -name '*.dump' -o -name '*-roles.sql' \) -mtime +"$KEEP" -delete
