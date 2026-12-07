# Monitoring

Tabella reports on itself in the Prometheus format at `/metrics`. This page says how to scrape it, what every number
means, and what to do when an alert fires. The files to load into a monitoring stack are in `deploy/monitoring/`:

| File | What it is |
| --- | --- |
| `scrape-job.yml` | The Prometheus scrape job, and the `/health` target for a blackbox probe |
| `tabella.rules.yml` | Alert rules (11) |
| `tabella.rules.test.yml` | Their tests: `promtool test rules tabella.rules.test.yml` |
| `tabella-overview.dashboard.json` | The Grafana dashboard “Tabella / Overview” (datasource uid `prometheus`, for file provisioning) |

## The endpoint

- `GET /metrics` with `Authorization: Bearer <token>`. The token is the contents of the file named by
  `METRICS_TOKEN_FILE`. With Docker, `install.sh` creates it once at `deploy/secrets/metrics-token` (64 hex
  characters, readable only by the app's user) and `compose.yaml` mounts it at `/run/secrets/tabella-metrics-token`.
- No file, an empty file or a token shorter than 16 characters: the endpoint answers 503 to everyone. A missing or
  wrong token: 401. A person's session or API key is not accepted, and the token opens nothing else.
- To rotate: write a new token into the file. It takes effect on the next scrape, with no restart.
- The `Host` header must be one of `ALLOWED_HOSTS`, as for every request. Give Prometheus the target without a
  port (`tabella.example.org`, scheme `https`): with `:443` the Host header includes the port and the answer is 403.
- The handler touches no database, so it keeps answering when PostgreSQL is down. That is the point.

`GET /health` is separate and public: it runs one query and answers 200 with the version, or fails when the database
doesn't answer. Use it for an outside “is it up” probe.

## What the numbers mean

No label ever carries a person, a role, a table, a record, an automation, a file name, a query, a token or an error
message. `route` is the registered pattern (`/api/rows/:schema/:table/:id`), or `middleware` when a request was
answered before reaching a route (refused host, not signed in), or `unmatched` for a 404.

| Metric | Type | Meaning |
| --- | --- | --- |
| `tabella_http_requests_total{method,route,status}` | counter | Every request, counted once with the status actually sent. Unusual methods are `OTHER`. |
| `tabella_http_request_duration_seconds{method,route}` | histogram | Time until the response was ready, including waiting for a database connection and the commit; not the time to send a large attachment. `/metrics`, `/health` and the live-update stream are left out. |
| `tabella_db_pool_connections{pool,state}` | gauge | `pool` is `requests` (pages and API), `auth` (sign-in) or `admin` (admin screens, automations' bookkeeping). `state` is `total` open, `idle`, or `waiting` (requests queued for a connection). In use = total − idle. |
| `tabella_db_pool_max_connections{pool}` | gauge | The pool's configured ceiling. |
| `tabella_db_probe_success` | gauge | 1 or 0: the last readiness check. Every 30 s in the background the server opens a fresh connection and runs one query, each with a 3 s limit. |
| `tabella_db_probe_timestamp_seconds` | gauge | When that check last finished, pass or fail. Old = the checker has stopped. |
| `tabella_automation_enabled` | gauge | 1 when this server is meant to run automations (it has an admin database connection). |
| `tabella_automation_started` | gauge | 1 once the engine has completely started; 0 before, after a failed start, and after shutdown. |
| `tabella_automation_scan_last_success_timestamp_seconds` | gauge | When the scanner last finished a scan without error. It scans every 15 s and on every change, and an idle scan counts. |
| `tabella_automation_scan_errors_total` | counter | Scans that failed. |
| `tabella_automation_attempts_total{outcome}` | counter | Attempts to run an automation: `success`, `failure` (will be retried up to three times, so this is not lost work) or `skipped` (switched off, or its condition didn't hold). |
| `tabella_automation_attempt_duration_seconds` | histogram | How long successful and failed attempts took. |
| `tabella_automation_queue_jobs{state}` | gauge | The automation queue as of the last good sample: `ready` (waiting to run now), `active`, `deferred` (scheduled or waiting to retry), `failed` (kept after retries ran out: an inventory, not a rate). |
| `tabella_automation_queue_sample_timestamp_seconds` | gauge | When the queue was last sampled successfully (every 30 s). If the sample fails the counts are left as they were, so old = stale, not empty. |
| `tabella_live_listener_connected` | gauge | 1 while the server holds its LISTEN connection for live updates. It retries every 5 s when it drops. |
| `tabella_sse_connections` | gauge | Open pages currently receiving live updates. |
| `tabella_build_info{version,revision}` | gauge | Always 1; the labels name the running version and deployed revision. |
| `process_*`, `nodejs_*` | | The client library's standard process and runtime metrics: CPU, memory, heap, event-loop delay, garbage collection. |

`METRICS_SAMPLE_MS` changes the 30 s sampling interval (the tests use 1 s).

## Alerts and what to do

Each alert's `runbook` annotation points at its heading here. Dependent alerts fire together: when the database is
down, expect the scan, queue and live-update alerts as well, and fix the database first.

### TabellaMetricsScrapeFailing
Prometheus can't read `/metrics` (critical, 2 min). Is the container up (`docker compose ps`)? Does
`https://<host>/health` answer from the monitoring machine? A 401 in Prometheus's target page means the token file on
the monitoring side doesn't match `deploy/secrets/metrics-token`; a 503 means the app has no token file mounted; a 403
means the host name isn't in `ALLOWED_HOSTS`.

### TabellaMetricsMissing
There is no scrape target at all (critical, 2 min): the job was removed or renamed in `prometheus.yml`. Every other
Tabella alert is blind until it is back.

### TabellaDatabaseNotReady
Tabella can't reach PostgreSQL (critical, 2 min). People see errors on every page. Check the `db` container
(`docker compose ps`, `docker compose logs db`), disk space on the host, and whether PostgreSQL is refusing connections
(`max_connections`). Tabella reconnects by itself when the database returns.

### TabellaDatabaseProbeStale
The readiness check hasn't reported for 2 minutes (warning), while the scrape still works. The process is alive but
its timers aren't running: look at event-loop delay and CPU on the dashboard, then restart the `app` container.

### TabellaAutomationEngineNotStarted
Automations are enabled but the engine isn't running (critical, 2 min). It starts once, at boot; if the database was
unavailable then, it stays down. Check `docker compose logs app` for “automations failed to start”, then restart the
`app` container.

### TabellaAutomationScanStale
The scanner hasn't completed a scan for 2 minutes (critical). Record changes are not becoming automation runs; they
are not lost, the scanner continues from where it stopped. Usually the database (see above). Otherwise check the app
log for “automations scan”.

### TabellaAutomationBacklog
Jobs have been ready to run for 5 minutes without being picked up (warning). Look at attempt time and failures on the
dashboard: a slow webhook or mail server holds the single worker. Admin → Automations shows each automation's recent
runs and their reasons.

### TabellaAutomationQueueSampleStale
The queue counts are old (warning). The queue panel proves nothing until this clears; it normally accompanies a
database problem.

### TabellaLiveUpdatesDisconnected
The server isn't listening for changes (warning, 2 min). Pages work but don't refresh by themselves. It retries every
5 seconds; if it stays down with a healthy database, restart the `app` container.

### TabellaServerErrors
Five or more requests failed with a 5xx status in 10 minutes, out of at least 20 (warning). The dashboard's error
panel names the routes. `docker compose logs app` has the stack traces (unexpected errors are logged in full).

### TabellaBackupHeartbeatMissing
The series that records the nightly backup's last success has vanished (warning, 15 min), so the existing stale-backup
alert can't fire. Check that the backup job on the host still writes its heartbeat file for the node exporter.

## Not covered here

Host CPU, memory and disk come from the host's own exporter. PostgreSQL's internals (locks, slow queries, replication)
would need a PostgreSQL exporter. Backup freshness is the backup job's heartbeat; a fresh heartbeat is not proof that a
restore works.
