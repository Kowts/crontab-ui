# Crontab UI

[English](README.md) | [Português (Portugal)](README.pt-PT.md)

<p align="center"><img src="public/images/crontab-ui.svg" width="112" alt="Crontab UI icon"></p>

Web-based cron job management with access controls, backups, auditing, and execution limits.

> Running a task is equivalent to running its command with the service process's privileges. Deploy the application only in environments where authorized administrators may create and publish those commands.

## What's new in this fork

This fork extends the original visual crontab management interface with production-oriented operational controls:

- Role-based access control (RBAC), task ownership, and server-enforced permissions for administrative operations.
- An operational dashboard with scheduler health, 24-hour execution totals, success rate, priority tasks, upcoming runs, and recent activity, with detailed task management on a separate page.
- A weekly calendar of expected runs for visible, active tasks whose current configuration is published, grouped by task and day in the server time zone.
- A dedicated “Scheduled without a run today” view that distinguishes overdue tasks from schedules still due later. Any started run counts, including manual and dependency-triggered runs; blocked attempts and `@reboot` tasks are excluded.
- The “Scheduled without a run today” view includes a permission-aware Run action, so an overdue task can be executed immediately without leaving the dashboard.
- Overdue tasks state whether the scheduler called them today and, if they did not start, the error code.
- That list shows eight tasks per page and refreshes without reloading the dashboard: immediately on manual execution activity and every 15 seconds while the dashboard is visible.
- Typed parameters for manual runs of structured tasks, with server-side validation, argument previews, and recorded values in execution history.
- Mandatory `process_code` on task creation and editing for cross-platform automation-hub identification, without replacing the internal task ID.
- Strict validation for task payloads, cron expressions, environment variables, imports, and recovery requests.
- Optional PostgreSQL support with SQLite as default, an administrator settings page, repeatable SQLite migration and a dedicated Docker profile.
- Server-only SMTP profiles: task records store only a `profileId` and delivery policy, never mail credentials.
- Per-task failure alerting after N consecutive failures, with a cooldown and a clear-on-success reset, so one bad afternoon does not become a hundred emails and a transient failure does not become an alert.
- A per-task execution panel with retained run history: last run, duration, exit code, last successful run, next scheduled run, and consecutive failures, without opening one log per task.
- Process dependencies with success, error, or any-result conditions, automatic start-after chaining, pre-start checks, validity windows, propagated blocked state, and forced manual execution with an audit note.
- Task list filters by live last-run state (success, error, running, blocked, never run), schedule state, and publication state, combinable with search. Active manual and scheduled runs are refreshed while the page is open.
- Atomic, mutex-protected import, restore, and backup workflows with count- and age-based retention.
- Bounded command execution with timeouts, output limits, termination handling, structured audit events, correlation IDs, and log rotation.
- Persisted manual-run state, with one simultaneous manual execution per actor and clean interruption on service shutdown.
- Password storage as scrypt digests, with a generator, startup validation, and no user enumeration through response timing.
- Production deployment safeguards, including mandatory authentication outside loopback, CSRF protection, TLS or trusted-proxy enforcement, and hardened Docker guidance.

## Interface

### Operations dashboard and task overview

The landing page answers the operational questions first: whether the scheduler is healthy, what ran in the last 24 hours, which tasks need attention, and what will run next. The searchable and filterable task table has its own page in the Tasks navigation menu.

The Calendar menu shows a weekly forecast, not execution history. Paused tasks, configurations with unpublished changes or requiring publication review, and `@reboot` schedules are excluded. Because the database does not retain previous published task configurations, a changed or deleted task may still exist in the installed crontab even though it is absent from the calendar. The calendar warns if the calculation reaches its 20,000-occurrence limit. It uses the web service's local time zone; configure it consistently with the scheduler.

![Dark theme task overview with filters, showing task ownership, publication state, mandatory process codes, and operation controls](docs/images/task-list-dark.png)

### Create a task

![Dark theme new task dialog in Portuguese, with the mandatory process code, schedule presets, labelled cron fields, and the email notification policy](docs/images/new-task-dark.png)

### Execution panel

Every row has an execution panel that answers, for one task, when it last ran, how long it took, what it returned, when it last worked, how many failures have stacked up, and when it is next due. Recent executions are listed with their trigger, so a failure can be found without opening one log per task.

![Dark theme execution panel in Portuguese, showing the process code, last run, outcome, last successful run, next scheduled run, consecutive failures, last alert sent, and the recent execution list](docs/images/execution-panel-dark.png)

### Process dependencies

A task can require one or more Executor tasks. Each dependency defines a result condition (`success`, `error`, or `any`), a mode (`start after` or `check before start`), and an optional validity window in minutes. Empty validity means the prerequisite result must have completed after the dependent task's last actual execution.

An unmet dependency creates a `blocked` execution, sends the configured task email alert, and propagates to tasks that depend on it. Operators may choose **Run anyway** and must add a note that is retained in the execution history. A forced run can satisfy downstream dependencies. Cycles are rejected when saving, and dependencies are intentionally omitted from configuration exports.

### Technical documentation

The bilingual technical and operational documentation is complemented by
[`docs/Documentacao_Aplicacao_Web_CrontabUI.docx`](docs/Documentacao_Aplicacao_Web_CrontabUI.docx),
covering architecture, task lifecycle, execution, dependencies, security and operations.

To refresh the documentation screenshots with representative `process_code` values:

```bash
python docs/update_process_code_screenshots.py
python docs/build_crontabui_docx.py
```

## Operational flow

```mermaid
flowchart TD
    U[Authorized operator] --> A[Authentication and RBAC]
    A -->|Allowed operation| UI[Crontab UI]
    UI --> V[Server validation<br/>payload, cron, ownership and CSRF]
    V -->|Save locally| DB[(SQLite database<br/>CRON_DB_PATH)]
    DB -->|Review and publish| P[Crontab staging]
    P --> C[System crontab]
    C --> X[Scheduled command execution]
    UI -->|Run now| X
    X --> O[Bounded stdout and stderr]
    O --> L[(Logs and audit trail<br/>operation ID)]
    DB --> B[Atomic backup or restore]
    B --> R[(Retained backups)]
```

Tasks are saved locally first. They affect the system scheduler only after an authorized operator explicitly reviews and publishes them.

## Canonical source and releases

The canonical source for this fork is [Kowts/crontab-ui](https://github.com/Kowts/crontab-ui). Stable versions are published as annotated tags and [GitHub releases](https://github.com/Kowts/crontab-ui/releases), each with an immutable image at `ghcr.io/kowts/crontab-ui:<release-tag>`. Replace `<release-tag>` with a published tag, never a version inferred from `package.json`, and never deploy `main` or `latest` in production; `main` is for ongoing development and validation.

Do not use `npm install -g crontab-ui` to install this fork: that name may resolve to a different package and does not guarantee the security controls documented here.

### Upstream reference

[The original upstream README](README/README.ORIGINAL.md) is retained for historical comparison only. It contains outdated setup and deployment instructions that do not provide this fork's security controls; use this README and the operational guides in this repository instead.

## Platform requirements and limitations

- Node.js 20 or later;
- Linux/Unix with the `crontab` executable available to import from or publish to the system crontab;
- write permissions only for the data directory and the scheduling mechanism managed by the service;
- native TLS or a trusted HTTPS reverse proxy for production.

The interface and tests can run on Windows, but **Get from crontab** and **Publish to crontab** require `crontab` and are not natively supported by that operating system.

## Installation from the repository

For development or to prepare a release candidate:

```bash
git clone https://github.com/Kowts/crontab-ui.git
cd crontab-ui
git checkout <approved-commit-or-published-tag>
npm ci
npm run lint
npm test
```

Before starting, configure variables in the secret manager or process environment. Always set a persistent `CRON_DB_PATH` that only the service user can access.

### Loading local environment files

`npm start` deliberately does not load an environment file, preventing local development from accidentally using production credentials or transport settings.

Use `npm run start:env` for `.env`, or `npm run start:production` for `.env.production`. `start:env` requires `.env` to exist.

```bash
export NODE_ENV=production
export HOST=127.0.0.1
export PORT=8000
export CRON_DB_PATH=/var/lib/crontab-ui
export BASIC_AUTH_USERS_JSON='{"admin":"replace-with-a-secret"}'
export AUTHZ_ROLE_MAP_JSON='{"admin":"admin"}'
export CSRF_SECRET='replace-with-a-long-random-secret'
export TRUSTED_PROXY='127.0.0.1'
npm start
```

This example assumes that a local HTTPS proxy terminates TLS and is the only source that connects to the service. See the [Nginx configuration](README/nginx.md) for the `X-Forwarded-Proto` header and `TRUSTED_PROXY` value.

### Explicit HTTP exception in production

For an approved, isolated internal deployment, keep production mode and explicitly opt in to HTTP in `.env.production`:

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=8509
ALLOW_HTTP=true
```

Leave `TRUSTED_PROXY`, `SSL_CERT`, and `SSL_KEY` unset for direct HTTP; do not claim that an HTTPS proxy exists. Start with `npm run start:production`. With this host, the service is reachable only from the same computer at `http://127.0.0.1:8509`.

Only the exact value `true` enables this exception. It permits HTTP at startup and per request, removes the `Secure` requirement from session and CSRF cookies, and disables HSTS and CSP HTTPS upgrades. Authentication, RBAC, CSRF validation, and the required production `CSRF_SECRET` remain unchanged. **HTTP provides no encryption: credentials, session cookies, and task data can be intercepted or modified in transit.** Do not expose this mode to public or untrusted networks. Previously cached HSTS may still force HTTPS in a browser until it expires or is cleared. Remove the exception and restart when TLS becomes available.

## Docker Compose deployment

`docker-compose.yml` does not expose the application port and passes `NODE_ENV=production`, `HOST=0.0.0.0`, `BASIC_AUTH_USERS_JSON`, `AUTHZ_ROLE_MAP_JSON`, `CSRF_SECRET`, and `TRUSTED_PROXY` to the container. The image is locally tagged as `kowts/crontab-ui`. It declares the shared `crontab-ui-internal` network, whose name can be changed with `CRONTAB_UI_NETWORK`; the proxy Compose project must reference it as an external network. The repository does not include an Nginx service, so the proxy remains separately managed. Copy the following values into a secret file, such as `.env.production`, which **must not** be committed:

```dotenv
# Use this scheme only when configuring multiple users.
BASIC_AUTH_USERS_JSON={"admin":"replace-with-a-secret","operator":"replace-with-another-secret"}
AUTHZ_ROLE_MAP_JSON={"admin":"admin","operator":"operator"}
CSRF_SECRET=replace-with-a-long-random-secret
CRONTAB_UI_NETWORK=crontab-ui-internal
# Illustrative example: confirm the effective network before using this value.
# It must identify the direct proxy source that forwards traffic to the container.
TRUSTED_PROXY=172.20.0.0/16
```

Validate values without exposing them in the terminal, then start the service:

```bash
docker compose --env-file .env.production up -d --build
docker compose ps
```

For local development, the overlay exposes the port on loopback only. This mode does not replace an integration test with the production proxy:

```bash
docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Do not mount the host crontab directory into the container. Use only the managed `crontab-data` volume; mounting the host crontab grants the application control over host scheduling and removes container isolation.

The image runs the web process, the container scheduler, and scheduled tasks as the unprivileged `node` user. The container-specific scheduler is Supercronic, which watches the staged crontab file and reloads it after publication. Supervisor remains PID 1 solely to manage those processes. After an image upgrade, verify the effective identity with a disposable task such as `id > /crontab-ui/crontabs/logs/scheduled-identity.txt`, publish it, wait for the schedule, then run:

```bash
docker compose --env-file .env.production exec crontab-ui sh -c 'ps -o user,pid,ppid,args; cat /crontab-ui/crontabs/logs/scheduled-identity.txt'
```

The output for the scheduled task must contain `uid=1000(node)` (or the UID assigned to `node` in the image). Do not treat a healthy HTTP endpoint as evidence of scheduler privilege isolation.

Compose drops every Linux capability, then adds only `SETUID` and `SETGID` so Supervisor can start its fixed web and scheduler commands as `node`. Those capabilities are not retained by the child processes or made available to scheduled tasks.

## Authentication and authorization

User administration is available through the SQLite provider (`AUTH_PROVIDER=sqlite`) with fixed `viewer`, `executor`, `operator`, and `admin` roles. Keep `AUTH_PROVIDER=env` until the accounts have been imported with `node --env-file=.env.production bin/crontab-ui-users.js migrate`, an active administrator has been verified, and the service has been restarted. The panel supports account creation, role/state changes and password reset; each access change revokes the user's sessions, and the last active administrator cannot be disabled or demoted. See [`docs/USER_MANAGEMENT.md`](docs/USER_MANAGEMENT.md) for migration, recovery CLI and rollback.

When `HOST` is not loopback, authentication is mandatory. The web interface uses a secure, signed `HttpOnly` session cookie, so users can sign out from the navigation bar. Two credential configuration alternatives are available:

- `BASIC_AUTH_USER` and `BASIC_AUTH_PWD` for a single user;
- `BASIC_AUTH_USERS_JSON` for a map of multiple users.

When both are defined, `BASIC_AUTH_USERS_JSON` takes precedence and the single-user pair is ignored. In deployments with authentication, every user must be present in `AUTHZ_ROLE_MAP_JSON`. `AUTH_SESSION_SECRET` is optional; when omitted, `CSRF_SECRET` signs the session cookie. Set a dedicated `AUTH_SESSION_SECRET` to rotate session signing independently.

The session cookie is signed and backed by a server-side record, so it can be withdrawn. Signing out removes the record: a copy of the cookie taken beforehand stops being accepted immediately rather than working until it expires. A request whose session record cannot be read is refused rather than falling back to trusting the signature alone. Because the record is the authority, a service restarted with a fresh `AUTH_SESSION_SECRET` also invalidates everything outstanding, and changing an account's password should be accompanied by revoking that account's sessions. Sign-in and sign-out are recorded in the operation log.

### Storing passwords

A password value in `BASIC_AUTH_USERS_JSON` is compared as written, so a literal password is readable by anything that can read the process environment, including `docker inspect` and a committed `.env`. For a real deployment, store a digest instead:

```bash
npx crontab-ui-hash
BASIC_AUTH_USERS_JSON={"admin":"scrypt:5dcf990b...:d3012ee7..."}
```

The digest is `scrypt:<salt>:<hash>`, with a per-user random salt. Literal passwords remain supported and are still compared in constant time, which is acceptable only for loopback development. A value beginning with `scrypt:` that is not a well formed digest stops the service from starting, naming the user, rather than silently leaving the account unable to sign in. A digest from another tool, such as bcrypt or Argon2, is rejected at startup for the same reason. Sign-in performs the same work for an unknown user as for a wrong password, so response time does not disclose which accounts exist. Changing a user password means storing a new digest; there is no way to recover the password from the stored value. See [`docs/passwords.md`](docs/passwords.md) for the full procedure, deployment notes, and troubleshooting.

| Role | Capabilities |
| --- | --- |
| `viewer` | Read own tasks and their logs. Global crontab preview, database export, backups, restore, and environment access are admin-only. |
| `executor` | Viewer capabilities and execution of own tasks. |
| `operator` | Viewer capabilities by default. Creation, editing, pausing, activation, removal, and execution of own tasks require explicit `ALLOW_OPERATOR_TASK_EXECUTION=true`. |
| `admin` | Global access, environment management, import/export, backups, restore, and system crontab import. |

Each created task receives `owner` and `createdBy`. Legacy tasks and tasks imported from the system do not have an owner and remain restricted to administrators until they are recreated or assigned through an administrative process. The interface displays the owner, effective capabilities, and whether a task is only local or published; the server continues to enforce permissions on every endpoint.

## Configuration reference

`.env.example` is a template for names and formats, not a file loaded by the application. Keep secrets in the secret manager or deployment environment.

| Variable | Purpose and default value |
| --- | --- |
| `NODE_ENV` | Use `production` for deployment; enables secure cookies and requires TLS or a trusted proxy. |
| `HOST`, `PORT`, `BASE_URL` | HTTP listener and public prefix. Defaults: `127.0.0.1`, `8000`, no prefix. |
| `CRON_DB_PATH` | Persistent directory for the SQLite database (`crontab.db`), backups, environment, audit log, and execution output. Default: `./crontabs`. Published commands include the absolute directory so scheduled runners use the same database as the service. Restart the service and republish the crontab after changing it. |
| `CRON_PATH` | Crontab staging directory. It must be accessible only to the application process and the isolated scheduler. Default: `$CRON_DB_PATH/crontab-staging`. |
| `CRON_USER` | Scheduler account when `CRON_IN_DOCKER` is enabled. The image fixes this to `node`; do not set it to `root`. |
| `SCHEDULER_RELOAD_TIMEOUT_MS` | Maximum wait for Supercronic to validate and acknowledge a published Docker schedule. Default: `10000`. |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PWD` | Single-user authentication; an alternative to the JSON map. |
| `BASIC_AUTH_USERS_JSON` | JSON map of users and passwords; takes precedence over the single-user pair. A value may be a scrypt digest, see below. |
| `AUTH_PROVIDER` | `env` (default) or `sqlite`. Switch to `sqlite` only after `npm run users -- migrate` and verifying an active admin. |
| `AUTHZ_ROLE_MAP_JSON` | JSON map from user to `viewer`, `executor`, `operator`, or `admin`. |
| `CSRF_SECRET` | Persistent secret required in production. |
| `AUTH_SESSION_SECRET` | Optional persistent session-signing secret with at least 32 characters; defaults to `CSRF_SECRET`. |
| `AUTH_SESSION_TTL_MS` | Session lifetime in milliseconds; defaults to 8 hours (minimum 1 minute, maximum 7 days). |
| `LOGIN_RATE_LIMIT_MAX` | Failed `POST /login` attempts allowed per source IP in the configured window; defaults to 10. Successful sign-ins do not count. |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | Login attempt window in milliseconds; defaults to 15 minutes (minimum 1 minute, maximum 24 hours). |
| `SSL_CERT`, `SSL_KEY` | Native TLS; both must be defined together. |
| `TRUSTED_PROXY` | Address, CIDR, or Express proxy alias for the trusted HTTPS proxy. |
| `ALLOW_HTTP` | Explicit production HTTP exception; only `true` enables it. Default: disabled. Also disables Secure cookies, HSTS, and CSP HTTPS upgrades; use only on an approved isolated network. Compose passes it through with default `false`. |
| `CRONTAB_UI_NETWORK` | Name of the Docker network shared with the proxy. Compose default: `crontab-ui-internal`. |
| `MAIL_PROFILES_JSON` | Server-only SMTP/SMTPS profiles. Tasks retain only `profileId` and delivery policy. |
| `MAIL_MAX_ATTACHMENT_BYTES` | Maximum output attachment size for email. Default: `524288`. |
| `COMMAND_TIMEOUT_MS`, `COMMAND_MAX_BUFFER`, `COMMAND_KILL_GRACE_MS` | Global per-run execution and publishing limits. Defaults: `300000`, `1048576`, `5000`. In Docker Compose, set `COMMAND_TIMEOUT_MS` in the Compose environment file, recreate the container, and republish the crontab; each published scheduled command includes the effective timeout and output limit. |
| `MANUAL_RUN_CONCURRENCY` | `allow` (default) or `forbid`: whether a task may have more than one active manual run. Execution states are `running`, `completed`, `failed`, `timeout`, `cancelled`, `interrupted` and `output_limit`; terminal states are final. |
| `COMMAND_MEMORY_LIMIT_MB`, `COMMAND_CPU_SECONDS`, `COMMAND_MAX_PROCESSES` | Optional resource limits for task processes. Defaults: `0` (disabled). Memory limit in MB (virtual address space via `ulimit -v`), CPU time in seconds (`ulimit -t`), and maximum user processes (`ulimit -u`). Applied on Linux only; not enforced on Windows. A value of `0` disables the corresponding limit. |
| `COMMAND_TIMEOUT_MS=0` | Disables the task time limit for manual and scheduled runs. Cancellation and output limits remain active; publishing retains a 300000 ms timeout. Positive values must be between 1000 and 86400000 ms. A stuck task can run indefinitely and scheduled runs may overlap. Restart the service and republish the crontab after changing this setting so existing scheduled commands use the new limit. |
| `LOG_MAX_BYTES`, `LOG_ROTATION_COUNT`, `LOG_RETENTION_DAYS` | Log size, rotation, and retention. Defaults: `10485760`, `5`, `30`. |
| `EXECUTION_HISTORY_PER_JOB` | Execution records kept per task, on top of `LOG_RETENTION_DAYS`. Default: `200`. |
| `BACKUP_RETENTION_COUNT`, `BACKUP_RETENTION_DAYS` | Maximum backup count and age. Defaults: `30`, `90`. |
| `BACKUP_EXTERNAL_DIR` | Optional directory (ideally another volume) that receives a copy of every backup, pruned to `BACKUP_RETENTION_COUNT`. Each backup is integrity-checked before publication; an external copy failure is audited and does not fail the backup. |
| `SYSTEM_CRONTAB_IMPORT_TIMEOUT_MS`, `SYSTEM_CRONTAB_IMPORT_MAX_BUFFER` | Limits for `crontab -l` reads. Defaults: `30000`, `262144`. |
| `TASK_ENV_ALLOWLIST` | Comma-separated, reviewed UI-managed variables passed to task processes. Default: `PATH,LANG,LC_ALL,TZ,MAILTO`. Service secrets and unsafe loader variables are always denied. |
| `STRUCTURED_EXECUTION_ROOTS` | Reviewed absolute POSIX roots for `container-local` structured tasks; empty by default, so structured execution stays disabled until validated in a Linux container. |
| `STRUCTURED_EXECUTION_EXECUTABLES` | Comma-separated list of exact canonical paths for approved container runtimes; empty by default. |
| `STRUCTURED_EXECUTION_TRUSTED_OWNER_UIDS` | `native-local` only: explicitly trusted numeric file-owner UIDs. Adding the service UID trusts its scripts as code and is not sandboxing. |
| `STRUCTURED_EXECUTION_TRUSTED_GROUP_GIDS`, `STRUCTURED_EXECUTION_GROUP_WRITABLE_ROOTS` | `native-local` only, opt-in together: trusted numeric GIDs and canonical directory roots where their group-write permission is accepted. Writers are trusted to run code with service-account access. World-write, other groups and paths outside these roots remain rejected; script/runtime allowlists and owner-UID checks still apply. |
| `STRUCTURED_EXECUTION_CGROUP_WRAPPER` | `native-local` only: root-owned compiled cgroup launcher. Native structured execution also requires a systemd cgroup v2 delegation. |
| `ENABLE_NATIVE_DISPATCH` | Default `false`. Enables the signed local cron dispatcher under the delegated service. Requires a private service-owned database directory and a provisioned `native-dispatch.key`; see [execution-environment setup](docs/EXECUTION_ENVIRONMENTS.md). |
| `STRUCTURED_EXECUTION_MEMORY_MAX_BYTES`, `STRUCTURED_EXECUTION_CPU_QUOTA_PERCENT`, `STRUCTURED_EXECUTION_PIDS_MAX` | Per-execution native cgroup v2 resource limits. Defaults: `536870912`, `100`, `64`. |
| `CRONTAB_UI_AGENT_HMAC_SECRET` | Hexadecimal key of at least 256 bits for the optional Ubuntu agent overlay. It must match the root-only key read by the systemd service; never commit it. |
| `CRONTAB_UI_AGENT_GID`, `CRONTAB_UI_AGENT_RUNTIME_DIR` | Numeric group allowed to open the UDS and the host socket directory; used only by the opt-in agent overlays. |
| `ALLOW_OPERATOR_TASK_EXECUTION` | Enables operators to create, modify, and execute arbitrary commands. Default: `false`. Set only after accepting that an operator is a highly privileged role without process/filesystem isolation. |
| `ENABLE_AUTOSAVE` | Enables automatic publishing after changes; use only after accepting the operational risk. |

`CRON_IN_DOCKER` is an internal Docker-image variable, not a public deployment setting. `ALLOW_INSECURE_NO_AUTH` is not supported in production.

Every numeric setting above is range checked. A value outside the accepted range is handled in one of two ways, and the distinction is deliberate: a limit on execution, logging, or retention falls back to its default, because refusing to start over a mistyped retention setting would be the worse outcome, while a security limit such as `LOGIN_RATE_LIMIT_MAX` stops the service, because silently replacing it with a weaker value is the wrong direction to fail. The accepted ranges are defined in `config/limits.js`.

## Email, environment, and command security

Email profiles are defined in `MAIL_PROFILES_JSON` and accept only SMTP/SMTPS `transporter`, `from`, and one to twenty `to` recipients. The task form lists only validated profile IDs and stores only the selected `profileId` and delivery policy; credentials, senders and recipients never enter the database, tasks, or browser. Notifications default to `onFailure`; `onSuccess` and `always` are available when needed. A task with a failure notification also sets how many consecutive failures are tolerated before alerting (`alertAfterFailures`, 1 to 100, default 1) and how long to wait before repeating the alert (`alertCooldownMinutes`, 0 to 10080, default 60). A successful run clears the alert, so a new failure alerts immediately rather than waiting out a cooldown that belonged to an incident already over. Suppressed notifications are audited with the reason, either `below_failure_threshold` or `alert_cooldown_active`, and the execution panel shows when the last alert was sent so a deliberate silence is legible. Only the values an operator actually chose are stored: a task that never sets them serialises exactly as it did before. The subject identifies the outcome, duration, and exit code. Oversized output never fails the alert: a file above `MAIL_MAX_ATTACHMENT_BYTES` is attached truncated to its first bytes with an explicit notice, an unreadable or missing file is omitted, and the body points the recipient to the complete execution logs in the application. Transport failures, policy skips, and degraded attachments are audited; monitor the operation log. Each delivery outcome has a single audit record: the mailer process records its own outcome, including an unexpected crash, and the parent records only the failure it can observe on its own, the process not starting.

Every profile is validated when the service starts, so a configuration that cannot deliver blocks the deployment instead of failing later, on the first task that selects it. All invalid profiles are reported at once, each named. Administrators can also run **Actions → Test mail profile**, which sends a real message to the recipients already defined by the profile. The request accepts only a profile identifier: recipients, sender, and credentials stay server-side, the browser never receives them, and transport failures are reported as a category (credentials rejected, TLS, DNS, refused, timeout, rejected) rather than the raw SMTP error, which can quote the username or the advertised hostname. The full server detail stays in the operation log. The test is rate limited per profile to prevent it being used to flood the configured recipients.

Environment variables entered through the interface accept only `NAME=value` lines, where names match `^[A-Z_][A-Z0-9_]*$`. Shell syntax (`export`, `$()`, backticks, pipes, redirections, and `;`) is rejected. Task processes receive a fresh environment, not `process.env`: only reviewed names in `TASK_ENV_ALLOWLIST` are passed through. Authentication, CSRF, SMTP, Node loader, and dynamic-loader variables are never passed to commands. This does not make task commands safe: those commands remain a privileged capability and must be reviewed before creation.

Every manual or scheduled execution has a timeout, a combined output limit, and SIGTERM/SIGKILL shutdown. Crontab import and publishing use execution without a shell; importing is bounded, deduplicated, mutex-protected, and responds only after completion. On Linux, the executor terminates the process group and falls back to killing individual descendants; on Windows, it uses taskkill /T to terminate the entire process tree. SIGTERM is followed by SIGKILL after a configurable grace period.

Every completed execution, manual or scheduled, is recorded in the database with its trigger, outcome, exit code, signal, duration, and termination reason. A run that timed out, was cancelled, or was stopped by the output limit counts as a failure, because the command did not do its job. The history is diagnostic only: a failure to store a record is audited and never turns a completed run into a failed one, and reading the panel requires the same task access as reading that task's logs. The panel never returns the command or its output.

## Execution environments and structured tasks

The administrative catalog registers runtimes and destinations. **Structured** tasks store the script and each argument separately and never turn arguments into a shell command. Existing `command` tasks remain on the legacy executor.

The container executor requires `STRUCTURED_EXECUTION_ROOTS` and `STRUCTURED_EXECUTION_EXECUTABLES`. On a native Linux installation, `native-local` runs directly without a shell and requires the cgroup v2 wrapper, systemd delegation, and explicit memory/CPU/PID limits. `STRUCTURED_EXECUTION_TRUSTED_OWNER_UIDS` should include only UIDs whose scripts are accepted as trusted code; those processes share the Crontab UI service identity and its file access. In Docker, `native-local` is unavailable. The Ubuntu agent is optional and is connected only through `docker-compose.agent.yml` or `docker-compose.split-agent.yml`; without the socket, matching key, and explicit host policy, Ubuntu tasks are rejected without fallback. The agent enforces an independent allowlist by task ID, revision, script, arguments, timeout, and file ownership; it uses UDS/HMAC, its own SQLite state, cgroup v2, and an `unknown` outcome with no automatic retry after restart.

The agent and structured executor were validated operationally on an Ubuntu VM. See [`docs/EXECUTION_ENVIRONMENTS.md`](docs/EXECUTION_ENVIRONMENTS.md) for configuration, permissions, systemd installation, logs, and recovery.

### Manual run parameters

A structured task can declare **run parameters**: the values an operator fills in when running the task manually. The administrator defines each parameter in the task editor (argument, label, type, default value, whether it is required, whether it needs confirmation and the minimum role). When the task has parameters, **Run** opens a form, previews the resulting argument list, and sends only values; the server validates them again and appends them after the fixed arguments, without a shell.

- Field types: checkbox (flag), date (`YYYY-MM-DD`, optionally also accepting `YYYY-MM`), month (`YYYY-MM`), list of options, integer and text with a mandatory format. Text and option values cannot start with `-`, so a value can never become another flag.
- Scheduled runs use only the fixed arguments. "Required" applies to manual runs only.
- Parameters marked as destructive require an explicit confirmation, checked by the server. A parameter can require the `operator` or `admin` role.
- The effective values are stored in the execution history and the audit log, and a past run can be repeated with the same values. Do not use parameters for secrets.
- The Ubuntu agent does not support run parameters: its host policy validates arguments by position.

## Backups, recovery, and audit

Administrators can use **Inspect crontab** to compare **Intended** local configuration
with **Installed** scheduler contents. Inspection defaults to Installed. Native cron
is read with bounded `crontab -l`; Docker reads the Supercronic file and only confirms
reload when its digest matches the scheduler acknowledgement. A failed read does not
fall back to the intended configuration.

New execution records and audit events include the effective timeout, package
version, host, process ID and SHA-256 of the executor source. The execution panel
shows timeout and runner identity; a timeout of zero is shown as Unlimited. SQLite
adds an optional metadata column transactionally on opening an existing database.
Legacy records remain intact and show unavailable rather than inferred values.

Unfinished manual runs are recovered only when the web service starts through
`bootstrap.js`. Scheduled runners do not perform service recovery and cannot mark
an active manual run as interrupted merely by opening the shared database.

Before importing a database or restoring a backup, the application creates a backup and validates the candidate. Database imports default to **Merge**: existing tasks remain, exact duplicates are skipped, and same-name/different-content tasks are reported as conflicts without being overwritten. The review dialog shows the resulting counts before any write. **Replace all existing tasks** is available only as an explicit import mode and is destructive after the automatic backup. Recognized backups follow count- and age-based retention; retention failures are audited.

On first start, a legacy NeDB `crontab.db` is migrated automatically to SQLite. The original file is retained alongside it as `crontab.db.legacy-nedb-<timestamp>`; preserve it until the migrated tasks and a recovery restore have been verified, then remove it using the normal change-management process.

Import and restore replace the task set inside a transaction on every platform, and behave identically everywhere. Run history for tasks that remain in the new set is preserved, which is useful after an accidental deletion. State that only makes sense while a task exists is discarded: alert cooldowns and run records belonging to tasks the new set does not contain are dropped, so a restored or recreated task is not silenced by a cooldown from a previous life.

Recovery procedure:

1. Suspend public access at the proxy while preserving the `crontab-data` volume and `crontabs/logs/operations.jsonl`.
2. Identify the `operationId` displayed in the interface or the `X-Request-ID` header and preserve the failure context.
3. Validate the exported copy or candidate backup in an isolated instance.
4. Use only the administrative **Backups** area to restore a recognized backup.
5. Confirm tasks, environment, and preview before publishing to crontab again.

Do not run the service as `root` to bypass permissions and do not use `--reset` as routine recovery: both can invalidate privilege separation or erase the active configuration. Correct volume permissions and restore a validated backup.

`operations.jsonl` contains structured events with actor, role, outcome, duration, and correlation IDs. Commands are recorded as SHA-256 hashes, and values under sensitive keys (password, token, secret, API key, authorization, cookie) and credentials inside URLs are masked before writing. Administrators can search the log, including rotated files, with `GET /audit?jobId=&type=&status=&trigger=&operationId=&from=&to=&limit=` (newest first, up to 500 records). Export the log to centrally retained storage with restricted access and regularly test restores in a non-production instance.

Administrators can also select **View audit** in the manual run notification, or in an error notification with an audit operation ID, to see the retained events for that operation, including the error code of a rejected run.

Arbitrary hooks are not supported. For post-processing, use an explicit, reviewed, and auditable task.

## Release checklist

1. Pin a `Kowts/crontab-ui` release/tag and run `npm ci`.
2. Configure authentication, RBAC, `CSRF_SECRET`, persistent `CRON_DB_PATH`, and native TLS or `TRUSTED_PROXY`; use `ALLOW_HTTP=true` only for the approved internal exception described above.
3. Run `npm run lint`, `npm test`, `npm run test:coverage`, and `npm audit --omit=dev --audit-level=high`.
4. Perform a restore test in an isolated instance and confirm backup and log retention.
5. Build and run the Docker image on the target platform, verifying scheduler execution as `node` and the persistent volume.
6. Run `npm run test:docker-scheduler` on a Docker-capable runner; it publishes a task through the application, verifies Supercronic reload acknowledgement, and asserts the scheduled task runs as `node`.

## Resources

- [Operations guide: upgrade, rollback, recovery, diagnostics](docs/OPERATIONS.md)
- [Nginx and TLS configuration](README/nginx.md)
- [Troubleshooting and recovery](README/issues.md)
- [MIT License](LICENSE.md)
