# Release notes

## Unreleased

### Highlights

- Optional PostgreSQL support with controlled SQLite migration, dedicated
  schema, active/pending database configuration and Docker Compose profile.
- Optional PostgreSQL support with controlled migration, dedicated schema,
  active/pending configuration, connection test and fail-closed startup.
- Executor tasks can depend on the latest eligible result of other Executor tasks.
- Dependencies support `success`, `error`, and `any` conditions plus `start after` or
  `check before start` modes.
- Optional validity windows use a result from the last N minutes or require a result
  since the dependent task's previous execution.
- Unmet dependencies create blocked executions, propagate the blocked state and send
  the configured email alert.
- Operators can force a blocked manual execution only with a 1–500 character note.
- Execution history distinguishes dependency-triggered, blocked and forced executions.
- Configuration database export intentionally omits task dependencies.
- Tasks require a `process_code` when created or edited for cross-platform Automation Hub
  correlation. The code is shown in the task list, dashboard, calendar, execution
  history and notification emails while the internal task ID remains unchanged.
- Task-list run filters now show active manual and scheduled executions live, restore manual
  loading/cancel controls after a page reload, and distinguish dependency-blocked runs from
  other failures.
- Operators can run a task directly from "Scheduled without a run today" when they have
  execution permission, using the same confirmations and parameter/dependency safeguards.
- Tasks blocked by unmet dependencies remain visible with the exact blocking reason, so
  a scheduled attempt that never produced process logs is distinguishable from a missed
  scheduler occurrence.
- Started manual or dependency-triggered executions now clear the task from
  "Scheduled without a run today"; blocked attempts remain visible.

### Fixed

- Fixed a race in the Docker scheduler integration test that could report `running` before the 5-second timeout elapsed. Scheduler behaviour is unchanged ([#1](https://github.com/Kowts/crontab-ui/pull/1)).

### Upgrade notes

This adds migrations `0005_process_dependencies` and `0006_execution_process_code`.
Existing task documents remain readable and import/restore remains compatible,
but the UI/API requires a code when creating or editing a task. Assign codes to
all existing tasks before enforcing the new operating policy. Back up the SQLite
database before upgrading, as for any release.

### Validation

The feature is covered by focused dependency, process-code and PostgreSQL datastore tests.
ESLint has no errors, the complete 496-test suite passes serially and coverage thresholds
pass: 71.05% statements, 65.31% branches, 74.23% functions and 73.54% lines.
The production dependency audit reports zero vulnerabilities. Docker/PostgreSQL integration
and visual browser validation remain environment-dependent and require Linux/Docker or a
configured Chromium instance.

## 0.8.0

### Highlights

- Add an operational dashboard with scheduler health, 24-hour execution metrics,
  priority tasks, upcoming runs and recent activity; task management has a separate page.
- Show scheduled tasks that have not run today, distinguishing overdue schedules from
  those due later and excluding manual runs and `@reboot` tasks.
- Define typed parameters for manual runs of structured tasks, with server-side validation
  and a preview of the final argument list.
- Record effective parameter values in execution history and audit events, and repeat a
  past run with the same values.
- Support date, month, list, integer, text and flag parameters, including role restrictions
  and explicit confirmation for destructive options.

### Scope and upgrade notes

Run parameters apply only to manual structured-task executions. Scheduled runs, legacy
`command` tasks and the `ubuntu-local` target do not support them. The feature adds
migration `0004_execution_run_parameters`; back up the database before upgrading.

### Validation

CI must pass for the exact tagged commit, and the operational drill and production approval
must be recorded before tagging. See [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) for the
automated and operational gates.

## 0.7.0

### Production approval

Approved for production on 2026-11-17 after validation of the operational drills.
The optional Ubuntu agent was validated for startup, socket permissions,
authenticated health, policy rejection, real execution, resource enforcement,
cancellation, restart/unknown, replay and identity-boundary checks.
See [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) for the evidence.

### Highlights

- Execution environment catalog and structured, no-shell tasks with argument arrays.
- Native Linux cron dispatch into a delegated service with per-execution cgroup limits,
  durable idempotency and explicit unknown results after interrupted dispatch.
- Optional Ubuntu UDS/HMAC agent with an independent, root-managed task policy.
- Optional SQLite user management, migration from environment credentials, session
  revocation, last-admin protection and administrative recovery CLI.
- Improved backup preview with structured task details and theme-aware states.
- Fixes for bounded cgroup cleanup, backup-page rendering and agent delegation.

### Validation and limitations

- Isolated Ubuntu Native manual/scheduled drills and SQLite migration, access,
  recovery and provider rollback were exercised; evidence is in the checklist.
- The prior validated checkout passed 384 tests and coverage thresholds on Ubuntu.
  CI ([run 44000235544](https://github.com/Kowts/crontab-ui/actions/runs/44000235544)) and the
  Release workflow ([run 44000513586](https://github.com/Kowts/crontab-ui/actions/runs/44000513586))
  passed for the tagged commit `9170e0c`.
- Synthetic legacy-data Docker recovery and v0.6.3 rollback passed. This does not
  establish downgrade compatibility for structured tasks or SQLite user data.
- The forced-stop drill's systemctl command returned an auxiliary-process EINVAL;
  process death and interrupted/unknown recovery were verified separately.

### Upgrade and rollback

Take and verify an external pre-upgrade backup. Keep `AUTH_PROVIDER=env` unless
explicitly migrating users; retain protected legacy credentials for provider rollback.
Structured execution requires explicit allowlists and Linux delegation; the Ubuntu
agent requires systemd 254+ and the updated supervisor-subgroup unit.
Native tasks execute as the service account, not in an identity sandbox.
Preserve separate dispatcher/agent journals during recovery; never automatically
resubmit unknown operations. Restored tasks require review and explicit publication.
Use a compatible pre-upgrade backup with the previous image when downgrading an
incompatible schema or feature set; changing images does not undo data migrations.

## 0.6.3

### Observabilidade
- O alerta da auditoria passa a ser resolvido, e `/diagnostics` volta a `ok`, quando o registo volta a ser gravável, mesmo sem outra actividade de auditoria.
- Falhas repetidas de escrita da auditoria são registadas no `stderr` de imediato na primeira vez e depois no máximo de 5 em 5 minutos.

### Documentação
- Novo [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md): publicação, ensaio operacional (automatizado vs manual) e rollback.
- `OPERATIONS.md` deixa de listar a rejeição por SMTP real como cenário manual.

### Atualização
- Sem alterações de dados ou dependências; basta atualizar a imagem.

## 0.6.2

### Resiliência
- A agenda publicada em Docker é persistida no volume de dados e restaurada no arranque do scheduler; sobrevive à recriação do contentor.
- Sistema de ficheiros raiz só de leitura opcional (`docker-compose.readonly.yml`) e deployment opcional com web e scheduler separados (`docker-compose.split.yml`), com heartbeat do scheduler.
- Uma falha na cópia externa de backup é sempre auditada.

### Observabilidade
- Alertas para scheduler parado e falhas de escrita da auditoria (stderr, evento de auditoria e `ALERT_WEBHOOK_URL` opcional); `/diagnostics` expõe `audit` e passa a `degraded`.
- Política de retenção, rotação e exportação da auditoria documentada em `docs/OPERATIONS.md`.

### Testes e releases
- Testes de integração com servidor SMTP real, de falha de recarga, de backup externo e de `ENOSPC`; novos passos de CI para resiliência e deployment separado.
- A release aguarda o CI e só publica se tiver sucesso no commit etiquetado.

### Atualização
- Sem alterações de dados ou dependências; basta atualizar a imagem.

## 0.6.1

### Interface
- Filtros na lista de tarefas: última execução (sucesso, erro, em execução, nunca executada), agendamento (ativadas, desativadas) e publicação (publicadas, alterações locais), com botão para limpar.
- Os filtros ficam na mesma linha da pesquisa e usam o mesmo estilo visual.

### Atualização
- Sem alterações de configuração, dados ou dependências; basta atualizar a imagem.

## 0.6.0

### Execução e estados

- Estados finais explícitos: `completed`, `failed`, `timeout`, `cancelled`, `interrupted` e
  `output_limit`. Timeouts e limites de output deixam de ser gravados como `failed`;
  relatórios externos que filtram por estado devem ser ajustados.
- A conclusão de uma execução manual é idempotente e só transita a partir de `running`.
- `MANUAL_RUN_CONCURRENCY=forbid` rejeita com 409 uma segunda execução manual da mesma tarefa.
- Recusa de arranque como root ou com permissões abertas em produção; limites de recursos
  por tarefa e terminação da árvore de processos.

### Backups e auditoria

- Cada backup é verificado com `PRAGMA integrity_check` antes de ser publicado.
- `BACKUP_EXTERNAL_DIR` guarda uma segunda cópia fora do volume de dados.
- Auditoria com máscara de segredos e credenciais em URLs e `GET /audit` (administradores).

### Deployment e releases

- Workflow de release por tag `vX.Y.Z` com imagem versionada, SBOM, proveniência e Trivy;
  requer o ambiente GitHub `production`. Actions fixadas por SHA.
- `/diagnostics` expõe `commit` e `image`. `npm run predeploy` valida a configuração.
- Compose com política de reinício, período de paragem e limites de CPU, memória e PIDs.
- Novo guia [OPERATIONS.md](OPERATIONS.md): actualização, rollback, recuperação, diagnóstico.

### Migração

Sem migração manual de dados. Executar como utilizador não-root e com directórios `700` e
ficheiros `600`. Após actualizar, republicar a agenda.

### Por validar

O workflow de release foi exercitado com `v0.6.0-rc.1` (imagem GHCR, SBOM e scan). Disco
cheio, reinício com tarefas activas e SMTP a rejeitar envio permanecem como validação manual.
Rollback (0.5.2) e restauro numa instalação limpa foram validados com imagens Docker reais.

### Correcções encontradas na validação Docker

- A imagem incluía dados locais de `crontabs/` do contexto de build; `.dockerignore` exclui-os.
- Em Docker, o directório de dados e a base SQLite ficavam com permissões abertas e a
  validação de produção impedia o arranque. A base é criada com modo `0600` e a imagem
  restringe volumes existentes no arranque.

## 0.5.3

### Correcção de segurança

- Actualizado `proxy-addr` para `2.0.8` via `overrides` no `package.json`,
  corrigindo a vulnerabilidade crítica de IP spoofing via sub-rede de confiança
  IPv4-mapped IPv6 (GHSA-jqcg-44mw-7w3h) presente em `proxy-addr@2.0.7` via
  `express@5.2.1`.
- `npm audit --omit=dev --audit-level=high` sem vulnerabilidades.

## 0.5.2

### Correcção do timeout agendado

- Cada comando agendado publicado inclui agora `COMMAND_TIMEOUT_MS` com o valor
  efectivo do serviço. O runner deixa de depender da herança do ambiente do cron
  para receber o timeout configurado.
- Docker Compose transmite `COMMAND_TIMEOUT_MS`; a allowlist predefinida também
  inclui esta variável no ambiente restrito do scheduler.
- `COMMAND_TIMEOUT_MS=0` desactiva o timeout das tarefas, mantendo o cancelamento
  e o limite de output. A publicação mantém um timeout limitado.
- A tag `v0.5.1` não inclui estas correcções. A versão `0.5.2` distingue o código
  corrigido, incluindo o commit `7546a82`, da release anterior.

### Base de dados dos runners agendados

- Cada comando publicado transmite `CRON_DB_PATH` como caminho absoluto, evitando
  que o runner abra a base predefinida da instalação em vez da base do serviço.
- Caminhos com espaços, apóstrofos e caracteres especiais mantêm o quoting da
  shell; o escape de percentagens respeita a diferença entre cron nativo e Docker.
- Caminhos com quebras de linha ou bytes nulos são rejeitados no arranque.
- A alteração aplica-se após reiniciar o serviço actualizado e publicar novamente
  a agenda. Não move nem combina bases de dados anteriormente separadas.

### Actualização obrigatória

- A recuperação de execuções manuais fica limitada ao arranque de `bootstrap.js`.
  O arranque de um runner agendado deixa de marcar execuções manuais activas como
  interrompidas, preservando também o limite de concorrência por utilizador.
- O diálogo de execução distingue interrupção por recuperação de uma conclusão
  normal, com título de erro e mensagem específica em PT/EN.

- O diagnóstico distingue a agenda pretendida da instalada e abre na instalada.
  A confirmação Docker exige o hash reconhecido pelo Supercronic; falhas de leitura
  não são ocultadas por um preview regenerado.
- Histórico e auditoria registam timeout efectivo, versão, host, PID e hash do
  executor. Os testes verificam processos novos, timeout zero e integração Docker
  com base personalizada, sucesso e terminação real por timeout.

- Instale a versão corrigida e reinicie o serviço com a configuração de produção.
  No Docker Compose, recrie o contentor com a imagem reconstruída e o ficheiro de
  ambiente correcto; reiniciar apenas o contentor não actualiza o seu ambiente.
- Publique novamente o crontab pela aplicação. Agendas existentes não são
  actualizadas automaticamente quando o código ou a configuração mudam.
- Confirme na agenda efectivamente instalada que os comandos contêm o valor
  pretendido, por exemplo `COMMAND_TIMEOUT_MS=7200000` para duas horas. O preview
  da aplicação não comprova o conteúdo da agenda instalada.
- A SQLite recebe uma migração aditiva e transaccional para metadados opcionais.
  Os registos históricos permanecem inalterados e sem metadados presumidos; valide
  o resultado numa nova execução.

### Estado da release

- Validação local final: 245 testes aprovados, cobertura de linhas de 84,93% com
  todos os limiares cumpridos, lint e diagnósticos do editor sem erros.
- Regressão adicional confirma que um runner agendado não interrompe uma execução
  manual activa nem remove o bloqueio por utilizador; recuperação no bootstrap e
  mensagem de interrupção cobertas em PT/EN, com confirmação em browser PT.
- Integração Docker real aprovada: build, publicação, hash de recarga confirmado,
  tarefas como UID 1000, base personalizada e timeout efectivo de 5000 ms, com
  sucesso e terminação por timeout registados no histórico.
- Runners novos testados com caminhos especiais e timeout zero; histórico antigo
  preservado pela migração. A variante nativa POSIX dos testes fica para o CI Linux.
- Interface verificada em browser em desktop/mobile, com agenda instalada distinta
  da pretendida e metadados no histórico; selector de agenda confirmado em PT/EN.
- Versão validada localmente; tag `v0.5.2` criada a partir de `main` e validada
  pelo CI remoto antes da publicação da release. A tag `v0.5.1` permanece
  inalterada.

## 0.5.1

### Destaques

- Excepção explícita de HTTP em produção através de `ALLOW_HTTP=true`, sem mudar
  `NODE_ENV` nem simular um proxy HTTPS. Apenas o valor exacto `true` activa a opção;
  HTTPS continua obrigatório por omissão.
- A opção é aplicada na validação de arranque e em cada pedido. Os cookies de sessão
  e CSRF deixam de exigir Secure, e HSTS e a promoção para HTTPS pela CSP são
  desactivados, permitindo o login e a operação por HTTP.
- Autenticação, RBAC, validação CSRF e a obrigatoriedade de `CSRF_SECRET` em produção
  permanecem inalterados. Configurações de proxy inválidas e o bypass de autenticação
  em produção continuam a ser rejeitados.
- Docker Compose transmite `ALLOW_HTTP` com predefinição `false`. Os exemplos e os
  READMEs bilingues documentam a configuração, os limites de acesso e o risco.

### Segurança e actualização

- **HTTP não cifra o tráfego.** Credenciais, cookies de sessão e dados das tarefas
  podem ser interceptados ou alterados. Esta opção destina-se exclusivamente a
  instalações internas isoladas e aprovadas, nunca a redes públicas ou não confiáveis.
- Para HTTP directo, deixe `TRUSTED_PROXY`, `SSL_CERT` e `SSL_KEY` por definir.
  Remova `ALLOW_HTTP=true` e reinicie quando TLS estiver disponível.
- Não existem migrações de dados nem alterações de comportamento para instalações
  que não activem esta opção. HSTS anteriormente guardado pelo browser pode continuar
  a exigir HTTPS até expirar ou ser limpo.

### Verificação

- 209 testes aprovados, incluindo regressões de transporte por omissão, login HTTP,
  cookies e protecção CSRF; lint sem erros.
- Cobertura de linhas de 85,81%, acima dos limiares do projecto; auditoria de
  dependências de produção sem vulnerabilidades.
- Configuração Compose validada com valores de exemplo, sem usar segredos de produção.
- Integração Docker e verificações Linux/Node 20 e 22 sujeitas ao CI remoto antes da
  publicação; o Docker Desktop local não esteve disponível para executar a integração.

## 0.5.0

The first published release of this fork. Nothing had been tagged on the remote before this
version, so the local `v0.4.3` tag, which was never published, is superseded rather than
released.

### Highlights

- **Per-task failure alerting.** A task can set how many consecutive failures are tolerated before
  alerting, and how long to wait before repeating. A successful run clears the alert, so a new
  failure alerts immediately instead of waiting out a cooldown that belonged to an incident already
  over. Suppressed notifications are audited with a reason.
- **Per-task execution panel.** Last run, duration, exit code, last successful run, next scheduled
  run, consecutive failures, last alert sent, and recent executions with their trigger, without
  opening one log per task.
- **Passwords stored as scrypt digests.** `npx crontab-ui-hash` generates one. A digest from
  another tool is rejected at startup, and sign-in does the same work for an unknown user as for a
  wrong password, so response time does not disclose which accounts exist.
- **Revocable sessions.** Signing out withdraws the session record, so a copy of the cookie taken
  beforehand stops working immediately. Sign-in and sign-out are audited.
- **Mail profiles validated at startup**, with an administrator action to send a real test message
  to the recipients a profile already defines. Transport failures are reported as a category
  instead of the raw SMTP error, which can quote the username.
- **Oversized output no longer loses the alert.** A file above `MAIL_MAX_ATTACHMENT_BYTES` is
  attached truncated with an explicit notice rather than failing delivery.
- **A single owner for mail delivery failures.** The mailer records its own outcome; the parent
  records only a failure to start it.

### Breaking changes

These affect operators and any programmatic consumer.

- **`MAIL_PROFILES_JSON` must be valid when the service starts.** An invalid profile, or a digest
  that is well formed only by accident, stops the service from starting and names the profile.
  Previously a bad profile was only detected when a task selected it, or never.
- **`crontab.get_crontab` is error first.** It calls back with `(error, job)`. It also no longer
  reports a failed read as a task that does not exist; a read failure is now distinguishable from a
  missing task, and callers that relied on the old single argument must be updated.
- **Import and restore preserve local execution history.** Both replace the task set inside a
  transaction on every platform. Previously, on systems other than Windows, the database file was
  replaced, which also discarded the execution history and the alert state of the replaced tasks.
  Run history for tasks that remain is now kept; alert cooldowns and run records for tasks that
  no longer exist are dropped.
- **Numeric settings are range checked.** Execution, log, and retention limits fall back to their
  default when a value is unusable. A security limit such as `LOGIN_RATE_LIMIT_MAX` stops the
  service instead, because silently replacing it with a weaker value is the wrong direction to
  fail. Ranges are defined in `config/limits.js`.
- **`setupAuth` requires a session store** and refuses to start without one, because a session
  whose record is missing could never be revoked.

### Fixes worth calling out

- Every per-task log and execution route returned HTTP 500 whenever authentication was enabled.
  The body parser leaves `req.body` undefined for a request with no body, and the access middleware
  read the task id from it. This affected `/logger`, `/stdout` and `/executions` in any real
  deployment.
- `EXECUTION_HISTORY_PER_JOB` set to a value that is not a number deleted the entire execution
  history on the first run.
- A successful run did not clear the alert cooldown under a failure-only policy, so a finished
  incident could silence the next real alert for the full cooldown.

### Verification

- 206 tests, lint clean, production dependency audit with no vulnerabilities.
- Coverage 85.77% against thresholds of 70% lines, statements, and functions, and 65% branches.
- Continuous integration green on Node 20 and 22, including the Docker scheduler integration that
  publishes a task through the application, confirms the scheduler reload, and asserts the
  scheduled task runs as an unprivileged user.
- Restore rehearsed in an isolated instance: explicit backup, observable change, restore, task
  returned to the backed up command, publication review required, and execution history preserved.
