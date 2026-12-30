# Operations guide

Applies to v0.6.0 and later. All commands assume Docker Compose deployment; adapt paths for
a native installation.

## Environment variables and defaults

| Variable | Default | Purpose |
| --- | --- | --- |
| `BASIC_AUTH_USERS_JSON`, `AUTHZ_ROLE_MAP_JSON`, `CSRF_SECRET` | required | Authentication, roles, CSRF (secret ≥ 32 chars) |
| `AUTH_SESSION_SECRET` | optional | Session-signing secret; if set, must contain at least 32 characters |
| `AUTH_PROVIDER` | `env` | `env` keeps legacy credentials; use `sqlite` only after CLI migration and admin verification |
| `TRUSTED_PROXY` / `SSL_CERT`+`SSL_KEY` | none | One is required in production unless `ALLOW_HTTP=true` |
| `COMMAND_TIMEOUT_MS` | `300000` | Task timeout; `0` disables it |
| `COMMAND_MEMORY_LIMIT_MB`, `COMMAND_CPU_SECONDS`, `COMMAND_MAX_PROCESSES` | `0` (off) | Per-task limits |
| `MANUAL_RUN_CONCURRENCY` | `allow` | `forbid` rejects a second manual run of a task with 409 |
| `BACKUP_RETENTION_COUNT` | see `.env.example` | Backups kept locally and in `BACKUP_EXTERNAL_DIR` |
| `BACKUP_EXTERNAL_DIR` | unset | Second copy of each backup outside the data volume |
| `ALERT_WEBHOOK_URL` | unset | JSON POST on scheduler-down / audit-write failures and on recovery |
| `CONTAINER_CPUS`, `CONTAINER_MEMORY_LIMIT`, `CONTAINER_PIDS_LIMIT` | `2`, `1g`, `512` | Compose container limits |
| `STRUCTURED_EXECUTION_ROOTS`, `STRUCTURED_EXECUTION_EXECUTABLES` | unset | Both are required to enable structured execution inside the Linux container; paths must be reviewed and canonical |
| `CRONTAB_UI_AGENT_HMAC_SECRET`, `CRONTAB_UI_AGENT_GID`, `CRONTAB_UI_AGENT_RUNTIME_DIR` | unset | Required only when enabling the optional Ubuntu agent Compose overlay |

`.env.example` is the authoritative list.

For user-account migration and day-to-day administration, use the [user management guide](USER_MANAGEMENT.md). Keep `AUTH_PROVIDER=env` until the backup-backed CLI migration succeeds and an active SQLite administrator is verified; `AUTH_PROVIDER=sqlite` deliberately refuses startup otherwise.

## Compatibility

| Component | Supported |
| --- | --- |
| Node.js | 20 and 22 (CI matrix) |
| Docker image | Node 22 Alpine, Supercronic scheduler, runs as `node` |
| Native cron | Linux/POSIX with `crontab`; Windows runs the UI and tests only |

## Pre-deploy and upgrade

1. Read [CHANGELOG.md](../CHANGELOG.md) for the target version.
2. `npm run predeploy` with the production environment loaded.
3. Take a backup (UI or `POST` backup) and confirm it appears in `BACKUP_EXTERNAL_DIR`.
4. Pin the image tag: `IMAGE_VERSION` from `/diagnostics` identifies what is running.
5. `docker compose up -d`; verify `/healthz`, then republish the schedule from the UI.

### Rollback

Choose between an application rollback (previous image on the current volume, when the data is
compatible) and a backup restore (corruption or an incompatible change); the full decision is in
[RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md#5-rollback). Changing the image does not undo
changes already written to persistent files.

**A. Application rollback** (the problem is in the code; data is intact and compatible):

1. Stop the service: `docker compose stop` (running tasks are cancelled within the grace period).
2. Keep the current volume. Start the previous pinned image tag.
3. Check `/diagnostics` (`version`, `commit`) and republish the schedule. Never roll back by
   tracking `main`.

**B. Backup restore** (corruption, or an incompatible or irreversible data change):

Open a saved file from the **Backups** menu to preview its tasks, schedule, enabled
state and last modification time. Expand **Details** to inspect a legacy command or
structured script and its argument array. This preview is read-only; use **Restore
backup** to start the existing confirmation flow.

1. Stop the service as above.
2. Restore the pre-upgrade backup in the UI, or copy the saved `crontab.db` back into the volume.
3. Start the previous pinned image tag, check `/diagnostics` and republish the schedule.

Start with A; use B only when the data itself is the problem.

Data written by 0.6.0 uses new execution states (`timeout`, `output_limit`, `interrupted`).
Older versions display them as failures; no schema change is required.

## Migration 0.5.x to 0.6.0

- No manual data migration; SQLite history is read as is.
- Running as root in production, or data directories/files open to group/others, now stops the
  service at startup: run as a non-root user and `chmod 700` directories, `chmod 600` files.
- Timeouts and output-limit stops are no longer recorded as `failed`; adjust any external
  reports that filter on status.
- Review the new variables above and run `npm run predeploy`.

## Diagnostics runbook

| Symptom | Check |
| --- | --- |
| Service not starting | Container logs: privilege, permission or transport validation errors name the cause |
| Task did not run | `GET /diagnostics` (loopback, no auth): `scheduler.running` is `false` when Supercronic is down (`status: degraded`; `null` for native cron, which is not observable). Then compare installed vs intended schedule in the UI and republish if different |
| Task fails or stops | Execution history status (`timeout`, `output_limit`, `cancelled`, `interrupted`) and `GET /audit?jobId=<id>` |
| Output missing | Audit event `execution_output` with `status=failed` means the log directory was not writable |
| Email not sent | Audit events for notification; SMTP failures never change the task result |
| Manual run rejected 409 | Another run is active and `MANUAL_RUN_CONCURRENCY=forbid` |

Always quote the `operationId` from the UI error when searching the audit.

## Automation process codes

Tasks require a `process_code`, such as `ETL-DSI-063`, when creating or editing
them. The code is the cross-platform identifier used by Automation Hub
integrations; it does not replace the task `_id` stored by Crontab UI.

Codes contain 1–64 letters, digits, dots, underscores, hyphens or colons and must
be unique, case-insensitively, across tasks. Duplicates are rejected during save.
Creation and editing reject a missing or empty code. Import and restore remain
compatible with older records that do not contain the field, but re-saving or
restored configuration with the UI requires assignment of a code.

## PostgreSQL database

SQLite remains the default database. PostgreSQL is enabled explicitly with the
`DATABASE_ENGINE=postgresql` setting or by restoring a saved PostgreSQL
configuration and restarting.

Required settings:

| Variable | Purpose |
| --- | --- |
| `POSTGRES_HOST` | PostgreSQL server |
| `POSTGRES_PORT` | TCP port, default `5432` |
| `POSTGRES_DATABASE` | PostgreSQL database |
| `POSTGRES_USER` | Dedicated application user |
| `POSTGRES_PASSWORD` | Secret password |
| `POSTGRES_SSL_MODE` | `disable`, `prefer`, `require` or `verify-full` |
| `POSTGRES_SCHEMA` | Dedicated schema, default `crontab_ui` |

The password is never returned by the settings API. Leave it blank when saving
a configuration that already has a password and only the non-secret fields are
changing.

The **Test**, **Migrate** and **Save** actions are administrator-only:

1. Test confirms the PostgreSQL connection.
2. Migrate creates the dedicated schema and copies data from SQLite.
3. Save records the pending configuration.
4. Restart the application for the pending engine to become active.

The migration is repeatable and skips conflicting records. It copies jobs,
executions, manual runs, alerts, sessions, users, environments and validations.
PostgreSQL sequences are adjusted after the copy. Back up SQLite before migration.
The active engine never falls back silently to SQLite.

For Docker Compose, use:

```bash
docker compose -f docker-compose.yml -f docker-compose.postgresql.yml up -d
```

PostgreSQL then runs in the private Compose network. Do not expose the database
port to untrusted networks. Keep `POSTGRES_PASSWORD` in a secret file or process
environment, never in Git.

### PostgreSQL startup 502 recovery

If the Node process exits during PostgreSQL initialisation and Nginx reports
`502 Bad Gateway`, inspect the service log before changing data:

```bash
sudo systemctl status crontab-ui --no-pager -l
sudo journalctl -u crontab-ui -n 200 --no-pager
```

The PostgreSQL schema and table identifiers must remain correctly quoted.
When upgrading to a release containing the PostgreSQL datastore fix, deploy the
new application build and restart the service:

```bash
cd /opt/crontab-ui
git pull --ff-only
npm ci --omit=dev
sudo systemctl restart crontab-ui
sudo systemctl status crontab-ui --no-pager -l
curl --fail --silent http://127.0.0.1:8509/healthz
```

To recover immediately with SQLite while PostgreSQL is investigated, stop the
service, preserve the pending PostgreSQL configuration, remove or rename
`CRON_DB_PATH/database.json`, and restart. If `DATABASE_ENGINE=postgresql` is
set in the environment or `.env.production`, change it to `sqlite` or remove it:

```bash
sudo systemctl stop crontab-ui
sudo mv /opt/crontab-ui-data/database.json \
  /opt/crontab-ui-data/database.json.postgresql-backup
sudo systemctl start crontab-ui
curl --fail --silent http://127.0.0.1:8509/healthz
```

## Process dependencies

Configure dependencies in the task editor. Every dependency must reference another
saved Executor task and must not create a cycle. The condition may require success,
error, or any terminal result. `before` mode checks when the task starts; `after`
mode starts it automatically when a prerequisite reaches a terminal result.

An empty validity window requires the prerequisite to finish after the dependent
task's latest actual execution. A minute value accepts a terminal prerequisite result
inside that window. Blocked attempts do not satisfy dependencies.

Blocked tasks are recorded in execution history and may send the task's configured
email profile. Use **Run anyway** only with a specific operational reason; the reason
is retained in the execution record and audit trail. Configuration database export
omits dependencies intentionally.

## Alerts

A watchdog checks every 30 seconds whether Supercronic is running and whether the audit log is writable. Each state change (firing, then resolved) is written to stderr as `ALERT …`, appended to the audit as an `alert` event (when the audit is writable) and, if `ALERT_WEBHOOK_URL` is set, sent as `{service, timestamp, condition, state, detail}` JSON with a 5 s timeout. Webhook failures are logged only. `/diagnostics` reports `audit.ok` and sets `status: degraded` for either condition. Native cron is not observable, so only the audit check applies there.

## Audit retention and export

The audit log is `<CRON_DB_PATH>/logs/operations.jsonl` (JSON lines; commands appear only as SHA-256 hashes, secrets are redacted). It rotates at `LOG_MAX_BYTES` (default 10 MiB) keeping `LOG_ROTATION_COUNT` files (`operations.jsonl.1` … `.N`, default 5), so retention is bounded by roughly `LOG_MAX_BYTES × (LOG_ROTATION_COUNT + 1)`; the oldest file is deleted on rotation.

- **Query:** administrators can use `GET /audit` (filters and a limit), which reads the active and rotated files.
- **Manual runs and failed operations:** administrators can select **View audit** in the run notification, or in an error notification that shows an audit operation ID, to see that operation's events, with timestamps in UTC, users, and results. For a failed request, the view also includes the dispatch or run records that request caused, with their error code (for example `STRUCTURED_EXECUTION_REJECTED`). The view shows up to 100 recent events and does not display raw metadata or error messages; use the error log for details. An operation may have no retained events after log rotation. Other roles continue to use the task's execution panel.
- **Export:** the files are plain JSON lines and can be shipped as is (copy the `logs` directory, or `docker compose cp crontab-ui:/crontab-ui/crontabs/logs ./audit-export`). Rotated files are immutable and safe to copy at any time; the active file may be appended to while copying.
- **Compliance retention:** if you need longer history than the bounded window, raise `LOG_ROTATION_COUNT`/`LOG_MAX_BYTES` or collect the files regularly with an external log shipper, since the application never keeps rotated logs beyond the configured count.
- **Failures:** an unwritable audit log never blocks tasks; it is reported as `audit.ok=false` in `/diagnostics` and triggers an alert (see Alerts).

## Disaster recovery (new server or container)

1. Deploy the same version (or newer) with the same secrets and roles; run `npm run predeploy`.
2. Start with an empty volume, then restore the latest backup from `BACKUP_EXTERNAL_DIR` via the
   admin restore page (backups are integrity-checked before restore).
3. A restore marks tasks as needing review: confirm them, then publish the schedule, because a
   backup does not prove the host's crontab contains the restored configuration.
4. Verify `/diagnostics`, run one task manually, and check the audit trail.

## Pre-release checklist

The full publication, operational drill and rollback procedure is in
[RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md). In short: lint, tests and audit pass; the
changelog, release notes, READMEs and `package.json` version are updated; CI is green for the
tagged commit; the drill passed; then tag `vX.Y.Z` (must equal the `package.json` version). The
`production` GitHub environment must exist and its reviewer must approve the deployment.
The release workflow waits up to 30 minutes for CI (including the Docker scheduler and
recovery jobs) to succeed for the tagged commit and fails at once if CI failed. If it fails,
fix the problem and re-run the failed workflow once CI is green, or delete and re-push the tag
(`git push --delete origin vX.Y.Z`) only if the tagged commit itself changes.

## Task resource isolation

Legacy command task limits (`ulimit` for CPU time, address space and processes) are a safety net,
not a sandbox: `ulimit -v` bounds virtual address space rather than resident memory, and
`ulimit -u` counts processes of the whole `node` user, not of one execution. CPU, memory and PID
limits set in Docker apply to the container as a whole, so legacy tasks share them. Structured
executions use separate cgroup v2 limits, but remain privileged scripts rather than a sandbox.
The host cgroup implementation is not production-approved until its Ubuntu drill passes.

## Manually validated scenarios

Automated: unwritable output directory, SQLite lock held by another process, mailer failing
to start, scheduler rejecting a publication (previous schedule kept, tasks stay unpublished),
service killed with SIGKILL during a manual run (recovered as `interrupted`), restore of a backup into a clean volume (`npm run test:docker-recovery`, run in CI),
container recreation and restart keeping the published schedule, and the read-only root
(`npm run test:docker-resilience`, run in CI), a lost scheduler reload acknowledgement (previous
schedule kept), a failing external backup copy and a backup failing with `ENOSPC` (no partial file),
and rollback of the data volume to the previous release image (set `RECOVERY_OLD_IMAGE` to a
built image of the previous tag), and delivery to a real SMTP server including a rejected
recipient (`tests/mail-smtp.js`). Not automated (run in a non-production instance before each
minor release): a genuinely full host disk (verify with a size-limited volume).

A new Docker volume is owned by root unless it is populated from the image: `chown node:node`
the volume root before copying a backup into it. The image tightens permissions of existing
volumes (`go-rwx`) at start-up, as production start-up refuses open permissions.

## Read-only root filesystem (optional)

Because the published schedule lives on the data volume, the root filesystem can be read-only:

```
docker compose -f docker-compose.yml -f docker-compose.readonly.yml up -d
```

The override mounts tmpfs on `/tmp`, `/var/log` and `/etc/crontabs` (owned by `node`, mode 0700);
Supervisor logs to `/tmp`. `npm run test:docker-resilience` (run in CI) checks recreation,
restart and the read-only mode. It is opt-in: the base Compose file is unchanged.

## Split web and scheduler (optional)

By default one container runs both processes under Supervisor. To isolate them, run the web UI and
the scheduler as separate containers sharing the data volume:

```
docker compose -f docker-compose.yml -f docker-compose.split.yml up -d
```

Both run as `node` without Supervisor and share the schedule directory
`/crontab-ui/crontabs/schedule-live` on the data volume. Publishing from the web container is
validated and acknowledged by the scheduler container exactly as before. Because `/proc` cannot see
across containers, the scheduler writes a heartbeat file every 5 s and the web service
(`SCHEDULER_MODE=external`) reports `scheduler.running=false` and `status: degraded` in
`/diagnostics` when it is older than 20 s, which also raises the scheduler-down alert. Scheduled
tasks run in the scheduler container, so it receives the task limits. The web
container sends their emails, so only that container needs `MAIL_PROFILES_JSON`.
`npm run test:docker-split` (run in CI) verifies publication across containers and detection of a
stopped scheduler. It is opt-in and the default deployment is unchanged.

## Structured execution and Ubuntu agent

Structured tasks are opt-in. The `command` mode continues to use the legacy executor. Container structured execution requires both reviewed executable and script-root allowlists; an empty configuration keeps it disabled.

For native Linux installations, `native-local` runs directly under the Crontab UI service account. Configure the executable/script roots, the cgroup wrapper, and memory/CPU/PID limits, and add the cgroup delegation drop-in to the application's systemd unit. `STRUCTURED_EXECUTION_TRUSTED_OWNER_UIDS` is a deliberate trust exception: code owned by those UIDs runs with the service account's file access and is not sandboxed. The UI displays this warning. In Docker, `native-local` is disabled; it never escapes the container to the host.

The host agent is a separate, non-root Ubuntu systemd service. Install it only after reviewing [`EXECUTION_ENVIRONMENTS.md`](EXECUTION_ENVIRONMENTS.md), creating a root-managed task allowlist, provisioning the HMAC key through a root-only systemd `EnvironmentFile`, and validating cgroup v2 `cpu`, `memory` and `pids` delegation. The Compose overlay mounts only `/run/crontab-ui-agent` read-only and grants the configured socket group; never mount all of `/run`, the Docker socket, `/`, or host PID namespace.

The agent is not part of `/healthz` availability and is not required for legacy tasks. `/diagnostics` reports it as an optional component. If its socket is unavailable, structured host dispatch is recorded as unavailable/unknown and is never rerun automatically. After an agent restart, check the local operation journal and business system before deciding whether an `unknown` task should be manually submitted again.

The agent and structured executor were validated operationally on Linux: UDS permissions, HMAC replay protection, wrapper compilation, systemd restart, cgroup limits, descendant cancellation, backup/restore and a non-destructive ETL scenario. Evidence is in [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md#6-drill-records).

Structured tasks can declare manual run parameters (see [EXECUTION_ENVIRONMENTS.md](EXECUTION_ENVIRONMENTS.md#parâmetros-de-execução-manual)). Migration `0004_execution_run_parameters` adds `executions.run_parameters`; it is additive and needs no manual step. Version 0.7.0 rejects tasks that declare run parameters, so before an application rollback to 0.7.0 remove the parameters from those tasks or restore a backup taken before they were added.

## Scheduling behaviour and examples

- Use **Pause** or **Enable** in the task list to change the schedule state. Editing the
  task's settings does not change whether its schedule is paused.
- Scheduled runs use Supercronic with default flags: a task is not started again while its
  previous run is still going. Manual runs follow `MANUAL_RUN_CONCURRENCY` (`allow` or `forbid`).
- Each run is bounded by `COMMAND_TIMEOUT_MS` (`0` disables the timeout) and ends as
  `completed`, `failed`, `timeout`, `cancelled`, `output_limit` or `interrupted`.
- The manual run result dialog shows the task name (or its ID if unnamed) and the
  audit operation ID.
- Cron does not pass the service environment to the runner. On every start the service writes the
  settings that the runner needs to `CRON_DB_PATH/runner-environment.json` (mode `0600`), so
  restart the service after changing them. The file contains `POSTGRES_PASSWORD` when that comes
  from the environment. It never contains `MAIL_PROFILES_JSON`.
- The service sends the emails of scheduled runs. The runner leaves each notification in
  `CRON_DB_PATH/mail-queue/` with a copy of the output, and the service sends it within seconds.
  Notifications queued while the service is stopped are sent when it starts; up to 100 are kept.
  A delivery that fails is audited (`mail`, `failed`) and not repeated. `/diagnostics` reports
  the number waiting in `mail.queued`.
- With PostgreSQL, the runner retries a failed connection for `DATABASE_CONNECT_RETRY_MS`
  (default 60000 for the runner, 0 for the service) before it gives up.
- With PostgreSQL, the scheduled runner waits for the database before looking up the task
  and for queued history writes before exiting, including when a task fails.
- A scheduled runner waits for the `after` dependency chain it starts, including downstream
  tasks. Each task records its own result; the runner's exit status still reflects the
  scheduled task, not the result of its dependents.
- The published schedule is mirrored to `<data>/schedule/` after each confirmed publication and
  restored (validated with `supercronic -test`) when the scheduler starts, so it survives
  `docker restart` and recreating the container. If the copy is invalid it is not installed
  and the start-up log says so. Verify with `GET /diagnostics`
  (`scheduler.running`). Manual runs left running are marked `interrupted`.

### A task stays in "Scheduled without a run today"

The text next to an overdue task tells where to look:

| Text | Meaning | Next step |
| --- | --- | --- |
| no scheduler trigger recorded today | The runner was never called | Check that cron is active, that the task is in `crontab -l` of the service user, and the time zone |
| … the task has unpublished changes | The same, and the schedule may not be installed | Publish the crontab |
| triggered at … but did not start | The runner was called and refused or failed to start the task | Search the audit log for `scheduled_run` or `execution_dispatch` |
| triggered at … (`SCRIPT_PATH_NOT_FOUND`, `WORKING_DIRECTORY_NOT_FOUND`, `…_NOT_ACCESSIBLE`) | The file or directory is missing, or the service account cannot reach it | Correct the path in the task. Arguments go in their own fields, not after the script |
| triggered at …; the result was not recorded | The task may have run | Check its effects before running it again |

```bash
systemctl status cron --no-pager
sudo journalctl -u cron --since today --no-pager | grep crontab-ui-runner
sudo -u <service-user> crontab -l
timedatectl
curl -s http://127.0.0.1:<port>/diagnostics
grep -E '"type":"(scheduled_run|execution_dispatch)"' <CRON_DB_PATH>/logs/operations.jsonl | tail
```

Trigger records start with the first run after the upgrade to the release that introduces them.

Examples (schedule / command):

| Purpose | Schedule | Command |
| --- | --- | --- |
| Nightly cleanup | `0 3 * * *` | `find /data/tmp -type f -mtime +7 -delete` |
| Health ping every 5 minutes | `*/5 * * * *` | `curl -fsS https://example.org/health` |
| Weekly report | `0 8 * * 1` | `node /opt/jobs/report.js` |

Use absolute paths and set `TASK_ENV_ALLOWLIST` for any variable a task needs.

## Standalone installation (without Docker)

1. Install Node.js 20 or 22 and a build toolchain for `better-sqlite3`.
2. Create an unprivileged user, clone the repository at a release tag and run `npm ci --omit=dev`.
3. Copy `.env.example` to `.env.production`; set authentication, roles, `CSRF_SECRET` and
   either TLS or `TRUSTED_PROXY`. Do not run as root.
4. Keep `CRON_DB_PATH` owner-only (`chmod 700`); start with `NODE_ENV=production node bootstrap.js`
   under a service manager (for example systemd with `Restart=on-failure`).
5. Run `npm run predeploy` and check `GET /healthz` and `GET /diagnostics` from loopback.
