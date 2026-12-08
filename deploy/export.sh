#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Everything needed to bring this Tabella back elsewhere, as one tar on standard output, for an off-site backup:
#   ssh root@your-host 'sh /srv/apps/tabella/deploy/export.sh' > tabella-export.tar
# Inside: database.dump (pg_dump, custom format, with --create: tables, grants, ownership), roles.sql (the PostgreSQL
# roles, which a dump leaves out: accounts, groups, agents), files.tar (compose files, deploy/tabella.env and the other
# settings and secrets, deploy/local/ if you keep your own additions there, and the attachments), VERSION (what /health reported) and SHA256SUMS for all of them.
# It only reads: the app keeps running, and PostgreSQL gives the dump a consistent snapshot.
# To restore: see docs/DEPLOY.md, "Move an existing Tabella database".
set -eu
cd "$(dirname "$0")/.."
ENV=deploy/tabella.env
dc() { docker compose --env-file "$ENV" "$@"; }
setting() { grep -s "^$1=" "$ENV" | tail -1 | cut -d= -f2-; }
umask 077; export COPYFILE_DISABLE=1   # macOS tar: no ._ files
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
dc exec -T db sh -c 'pg_dump -Fc --create -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$T/database.dump"
dc exec -T db sh -c 'pg_dumpall --roles-only -U "$POSTGRES_USER"' > "$T/roles.sql"
dc exec -T db pg_restore -l < "$T/database.dump" > /dev/null || { echo "The dump doesn't read back; not exporting." >&2; exit 1; }
PORT=$(setting APP_PORT)
curl -fsS "http://127.0.0.1:${PORT:-4318}/health" > "$T/VERSION" 2>/dev/null || echo '{"ok":false}' > "$T/VERSION"
FILES=$(setting FILES_HOST_DIR); FILES=${FILES:-./storage/attachments}
set -- compose.yaml deploy/tabella.env
for f in compose.override.yaml deploy/secrets deploy/local deploy/initdb; do [ -e "$f" ] && set -- "$@" "$f"; done
case "$FILES" in
  /*) tar -cf "$T/files.tar" "$@" -C / "${FILES#/}" ;;
  *) tar -cf "$T/files.tar" "$@" "${FILES#./}" ;;
esac
(cd "$T" && sha256sum database.dump roles.sql files.tar VERSION > SHA256SUMS)
tar -cf - -C "$T" SHA256SUMS VERSION database.dump roles.sql files.tar
