# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/). Detailed notes per release are in
[docs/RELEASE_NOTES.md](docs/RELEASE_NOTES.md).

## [Unreleased]

### Added

- Optional PostgreSQL configuration, migration service, runtime adapter and Docker profile. SQLite remains the default and PostgreSQL activation requires restart.
- Optional PostgreSQL configuration, migration service and runtime adapter. SQLite remains the default; PostgreSQL uses a dedicated schema and fail-closed startup.
- PostgreSQL support specification and implementation plan, with SQLite fallback, controlled migration, dedicated schema, real-link testing and fail-closed startup.
- Mandatory `process_code` on scheduled-task creation and editing, with server-side validation, uniqueness and API exposure. Internal task IDs remain unchanged; existing imports/restores keep compatibility when the code is omitted.
- Process dependencies between Executor tasks, with success, error or any-result conditions, validity windows, start-after and pre-start check modes, propagated blocked state, email alerts and manual forced execution with a retained note.
- Migration `0005_process_dependencies` for dependency metadata in execution history.
- A task dependency editor, blocked/dependency badges, execution origin labels and configuration export sanitization.
- A bilingual SDD at `docs/CRONTAB_UI_V0.9.0_PROCESS_DEPENDENCIES_SDD.md`.

### Fixed

- Fixed a race in the Docker scheduler integration test that could report `running` before the 5-second timeout elapsed. Scheduler behaviour is unchanged ([#1](https://github.com/Kowts/crontab-ui/pull/1)).
- The task form warns when a script path seems to include arguments, and when a path or an argument starts or ends with a space. A structured task whose script, working directory or runtime is missing or not accessible now fails with a message and a code that say which one it is, for example `SCRIPT_PATH_NOT_FOUND`.
- With PostgreSQL, scheduled runs recorded by the runner now appear without restarting the service. The service kept the history it had read at start-up, so tasks that had run stayed in “Scheduled without a run today”.
- With PostgreSQL, history retention no longer deletes the runs recorded by other processes.
- With PostgreSQL, tasks that start after several prerequisites now start when those end in different runners, and only once.
- The scheduled runner now receives the database settings, allowlists and limits of the service (`runner-environment.json`). Settings that existed only in the service environment were lost, and the runner could open SQLite instead of PostgreSQL.
- Scheduled `native-local` tasks edited since the last restart are no longer rejected as changed when the database is PostgreSQL.
- The scheduled runner waits up to 60 s (`DATABASE_CONNECT_RETRY_MS`) for PostgreSQL instead of giving up on the first failed connection, and reports every history record it could not save.
- A PostgreSQL restart or a failed background write no longer ends the service process.
- Emails about scheduled runs are now sent, by the service. The runner started by cron never had `MAIL_PROFILES_JSON`, so those notifications failed.
- Notification emails and the user administration CLI wait for PostgreSQL before reading from it.
- “Scheduled without a run today” states whether the scheduler called an overdue task and why it did not start. `/diagnostics` reports `scheduler.lastTriggeredAt`.
- Docker Compose accepts `TZ`; schedules in the container always followed UTC.
- Dashboard tasks blocked by unmet dependencies now explain the scheduler did attempt the task and show the blocking reason instead of appearing silently stuck in “Scheduled without a run today”.
- PostgreSQL startup now validates required environment fields and quoted identifiers, and no longer falls back silently to SQLite when saved configuration is invalid.
- PostgreSQL user/session persistence now matches SQLite parity for the last-administrator protection, password changes and session revocation.
- Internal 500 error details are hidden in production, SQLite read failures are explicit during shutdown and database-predeploy validation now covers PostgreSQL.
- Published scheduled commands now pass the effective `COMMAND_MAX_BUFFER` to the runner, so scheduled runs use the configured output limit instead of the 1 MiB default.
- Manual run status polling backs off from 1.5 s to 15 s, pauses in hidden tabs and honours `Retry-After`, so a long run no longer exhausts the request quota and blocks the application with `429 Too Many Requests`.
- Task-list run filters now expose active manual and scheduled executions, restore each active manual run's loading/cancel controls after a reload, refresh while the page remains open, and distinguish blocked dependency runs from other errors.
- The dashboard's “Scheduled without a run today” list now provides a permission-aware Run action using the existing confirmation, dependency and run-parameter flow.
- A manual or dependency-triggered execution that actually starts now clears the task from “Scheduled without a run today”; dependency-blocked attempts still leave it listed.

### Changed

- Updated Vitest and coverage tooling to 4.1.12 and patched production/test dependency versions for known moderate and critical advisories.

## [0.8.0]

### Added

- An operational dashboard with scheduler health, 24-hour execution metrics, priority tasks, upcoming runs and recent activity; task management is on a separate page.
- A dashboard view for scheduled tasks without a run today, distinguishing overdue schedules from ones due later and excluding manual runs and `@reboot` tasks.
- Manual run parameters for structured tasks: the task defines typed parameters (flag, date, month, list, integer, text with a mandatory format) and **Run** opens a form that previews the argv and sends only values. The server validates the values again, composes them after the fixed arguments without a shell, enforces a minimum role per parameter and an explicit confirmation for destructive options.
- Execution history and audit events record the effective parameter values (migration `0004_execution_run_parameters`); a past run can be repeated with the same values.
- `docs/CRONTAB_UI_V0.8.0_RUN_PARAMETERS_SDD.md`: specification of the feature.
- `month` parameter type for values such as `--date=2025-12` (`YYYY-MM`, optional limits).
- `allow_month` option on date parameters, so one flag accepts both `2026-11` and `2026-11-15`.
- Date and month fields are typed as ISO text with an input mask and an English calendar, independent of the browser language.

### Changed

- `POST /runjob` accepts a JSON body with `parameters` and `confirmed`; URL-encoded requests for tasks without parameters are unchanged.
- The execution history table has a **Parameters** column.

### Not supported

- Run parameters on scheduled runs, on `command` tasks and on the Ubuntu agent target (`ubuntu-local`).

## [0.7.0]

### Release status

- Approved for production after validation of the operational drills, including the optional Ubuntu agent's execution, limits, cancellation, restart/unknown and identity-boundary checks. See the release checklist for evidence.

### Added

- `docs/RELEASE_CHECKLIST.md`: drill record template to keep manual validation evidence per release.
- Execution environment catalog, structured task payloads with argv arrays, and a no-shell structured executor path; legacy `command` tasks remain unchanged.
- `native-local` structured destination for native Linux installations, with explicit trusted-owner UIDs and per-run cgroup v2 resource limits; unavailable inside Docker.
- Optional Ubuntu local execution agent with UDS/HMAC, independent task allowlist, durable idempotency, cgroup v2 limits, bounded logs and `unknown` recovery state.
- `docs/EXECUTION_ENVIRONMENTS.md`: installation, policy, operations, backup/restore and Linux validation procedure.
- SQLite user and access management with fixed roles, scrypt migration, session revocation, last-admin protection and a local recovery CLI.
- `docs/USER_MANAGEMENT.md`: provider migration, administration, recovery and rollback procedure.

### Changed

- Backup previews now show task names, structured script details, enabled states and theme-aware styling.
- `docs/OPERATIONS.md`: the rollback procedure now separates application rollback (keep the volume) from backup restore, matching the release checklist.
- SQLite backups/imports now retain execution environments and structured-task references; legacy databases without a catalog remain importable.

### Fixed

- Await bounded execution-cgroup cleanup before reporting completion.
- Supply complete rendering context to the backup restore page.
- Initialise the Ubuntu agent's empty delegated parent with a separate supervisor subgroup.

## [0.6.3]

### Added

- `docs/RELEASE_CHECKLIST.md`: publication, operational drill (automated vs manual) and rollback procedure, linked from `docs/OPERATIONS.md`.

### Changed

- Repeated audit write failures are logged to stderr immediately the first time and then at most once every 5 minutes; the alert and the 30-second recovery probe are unchanged.

### Fixed

- The audit alert now resolves, and `/diagnostics` returns to `ok`, once the audit log is writable again; the watchdog retries a write while the audit is failing instead of waiting for unrelated audit activity.
- `docs/OPERATIONS.md` no longer lists real-SMTP rejection as a manual scenario (covered by `tests/mail-smtp.js`).

## [0.6.2]

### Added

- The published Docker schedule is persisted on the data volume and restored at scheduler start; it survives container recreation.
- Optional read-only root filesystem (`docker-compose.readonly.yml`) and `npm run test:docker-resilience` (run in CI).
- Automated tests for a lost scheduler reload acknowledgement, a failing external backup copy and a backup failing with `ENOSPC`.
- Documented the audit retention, rotation and export policy in `docs/OPERATIONS.md`.
- Optional split deployment (`docker-compose.split.yml`): web and scheduler in separate containers sharing the data volume, with a scheduler heartbeat for health and `npm run test:docker-split` (run in CI).
- Integration tests that deliver mail to a real SMTP server, covering a rejected recipient and a successful delivery.
- Operational alerts: a watchdog reports scheduler-down and audit-write failures (stderr, audit event, optional `ALERT_WEBHOOK_URL`); `/diagnostics` exposes `audit` health and reports `degraded`.

### Changed

- The release workflow now waits up to 30 minutes for CI (including the Docker scheduler and recovery tests) and refuses to publish unless it succeeded for the tagged commit; it fails immediately if CI failed.
- Operations guide documents the real level of per-task resource isolation and the release retry procedure.

### Fixed

- Documentation: CHANGELOG comparison links and the README statement that the remote had no published tags.
- An external backup copy failure is now always audited, even when removing the temporary file also fails.

## [0.6.1]

### Added

- Task list filters for last run (success, error, running, never run), schedule state (enabled, disabled) and publication (published, local changes), with a clear button. The filters sit on the same row as the search box and share its styling.

## [0.6.0]

### Added
- Execution state machine (`running`, `completed`, `failed`, `timeout`, `cancelled`,
  `interrupted`, `output_limit`) with final terminal states and idempotent completion.
- `MANUAL_RUN_CONCURRENCY` (`allow`|`forbid`) to control concurrent manual runs of one task.
- Integrity check of every backup before it is published.
- `BACKUP_EXTERNAL_DIR` for a second copy of each backup outside the data volume.
- `/diagnostics` reports the build commit and image version (`GIT_COMMIT`, `IMAGE_VERSION`).
- Tag-triggered release workflow publishing a versioned image with SBOM and provenance.
- Refusal to start as root or with open file permissions in production; per-task resource
  limits; process-tree termination on timeout and cancellation.
- `npm run predeploy` validates authentication, roles, CSRF secret and proxy/TLS settings.
- Compose restart policy, 20 s stop grace period and configurable container CPU, memory and
  PID limits (`CONTAINER_CPUS`, `CONTAINER_MEMORY_LIMIT`, `CONTAINER_PIDS_LIMIT`).
- `GET /audit` (administrators) with filters; audit records mask secrets and URL credentials.
- Operations guide: [docs/OPERATIONS.md](docs/OPERATIONS.md).

### Security
- GitHub Actions are pinned by commit SHA.

### Fixed
- Release workflow fixes found by the first run: lowercase GHCR repository, pre-release flag
  for `-` tags, detached descendants terminated on timeout, Alpine packages upgraded and
  lockfile updated for audit findings.
- Docker image no longer embeds local `crontabs/` data from the build context.
- SQLite database is created owner-only (`0600`) and the image restricts data permissions at
  start-up, so the production permission check no longer blocks the Docker deployment.
- `npm run test:docker-recovery`: restore into a clean volume and rollback verification.

### Changed
- Timeouts and output limits are now stored as `timeout` and `output_limit` instead of `failed`.

## [0.5.3]
### Security
- `proxy-addr` updated to 2.0.8 (GHSA-jqcg-44mw-7w3h).

## [0.5.2]
### Fixed
- Scheduled runners receive `COMMAND_TIMEOUT_MS` and `CRON_DB_PATH` explicitly.

## [0.5.1]
### Added
- `ALLOW_HTTP=true` explicit exception for HTTP in production.

[Unreleased]: https://github.com/Kowts/crontab-ui/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/Kowts/crontab-ui/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Kowts/crontab-ui/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/Kowts/crontab-ui/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/Kowts/crontab-ui/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/Kowts/crontab-ui/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Kowts/crontab-ui/compare/v0.5.2...v0.6.0
[0.5.3]: https://github.com/Kowts/crontab-ui/compare/v0.5.2...HEAD
[0.5.2]: https://github.com/Kowts/crontab-ui/releases/tag/v0.5.2
[0.5.1]: https://github.com/Kowts/crontab-ui/releases/tag/v0.5.1
