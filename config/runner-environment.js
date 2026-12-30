'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Cron starts the scheduled runner with a few variables of its own, not with the environment of
// the service. The service therefore leaves the settings the runner depends on in its private data
// directory, so that a scheduled run uses the same database, allowlists and limits as a manual one.
//
// MAIL_PROFILES_JSON is left out on purpose: tasks run under the same account and could read the
// SMTP credentials from the file. The service sends the emails of scheduled runs instead (see
// lib/mail-queue.js). POSTGRES_PASSWORD has to be here, because the runner cannot open
// the database without it; database.json already holds it under the same protection.
const RUNNER_VARIABLES = Object.freeze([
  'CRON_IN_DOCKER',
  'DATABASE_ENGINE', 'POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DATABASE', 'POSTGRES_USER',
  'POSTGRES_PASSWORD', 'POSTGRES_SSL_MODE', 'POSTGRES_SCHEMA', 'DATABASE_CONNECT_RETRY_MS',
  'TASK_ENV_ALLOWLIST',
  'STRUCTURED_EXECUTION_ROOTS', 'STRUCTURED_EXECUTION_EXECUTABLES', 'CRONTAB_UI_AGENT_SOCKET',
  'COMMAND_KILL_GRACE_MS', 'COMMAND_MEMORY_LIMIT_MB', 'COMMAND_CPU_SECONDS', 'COMMAND_MAX_PROCESSES',
  'LOG_MAX_BYTES', 'LOG_ROTATION_COUNT', 'LOG_RETENTION_DAYS', 'EXECUTION_HISTORY_PER_JOB',
  'BACKUP_RETENTION_COUNT', 'BACKUP_RETENTION_DAYS', 'MAIL_MAX_ATTACHMENT_BYTES',
]);

function runnerEnvironmentFile(dataDir) {
  return path.join(dataDir, 'runner-environment.json');
}

function writeRunnerEnvironment(dataDir, environment = process.env) {
  const settings = Object.fromEntries(RUNNER_VARIABLES
    .filter((name) => environment[name])
    .map((name) => [name, environment[name]]));
  const destination = runnerEnvironmentFile(dataDir);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, destination);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// What cron did define wins. A file that exists but cannot be used is an error: going on without
// it could open the wrong database.
function applyRunnerEnvironment(dataDir, environment = process.env) {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(runnerEnvironmentFile(dataDir), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw Object.assign(new Error(`Runner environment cannot be read: ${error.message}`), {
      code: 'RUNNER_ENVIRONMENT_INVALID',
    });
  }
  for (const name of RUNNER_VARIABLES) {
    if (typeof settings?.[name] === 'string' && environment[name] === undefined) environment[name] = settings[name];
  }
}

module.exports = { RUNNER_VARIABLES, applyRunnerEnvironment, runnerEnvironmentFile, writeRunnerEnvironment };
