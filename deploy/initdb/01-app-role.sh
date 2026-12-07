#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Runs once, when the database volume is first created: the server's login role. It holds no data rights of its own;
# Tabella grants it each account's role (SET only) as people are added.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE tabella_app LOGIN PASSWORD '${APP_DB_PASSWORD}';
GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO tabella_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
