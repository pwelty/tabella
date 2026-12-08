#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# An example nightly off-site backup, run on ANOTHER machine: pulls deploy/export.sh's tar from the Tabella host and
# keeps KEEP_DAYS of them. For cron:  45 4 * * * /path/to/backup-offsite.sh
# Check one now and then: tar -xf tabella-<time>.tar && sha256sum -c SHA256SUMS, then restore it into a scratch
# database. I send the folder on to restic afterwards; any backup tool that copies files will do.
set -eu
HOST=${TABELLA_HOST:-you@tabella-host}       # ssh target
DIR=${TABELLA_DIR:-/srv/tabella}              # the Tabella folder on that host
OUT=${BACKUP_DIR:-$HOME/tabella-backups}; KEEP_DAYS=${KEEP_DAYS:-14}
mkdir -p "$OUT" && chmod 700 "$OUT"
F="$OUT/tabella-$(date -u +%Y%m%dT%H%M%SZ).tar"
ssh "$HOST" "sh $DIR/deploy/export.sh" > "$F.part" && mv "$F.part" "$F"
find "$OUT" -maxdepth 1 -name 'tabella-*.tar' -mtime +"$KEEP_DAYS" -delete
echo "Saved $F"
