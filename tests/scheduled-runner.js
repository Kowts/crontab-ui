'use strict';

/* global describe, it, expect, beforeEach, afterEach */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { createDatabaseFile } = require('../lib/database');
const { applyRunnerEnvironment, runnerEnvironmentFile, writeRunnerEnvironment } = require('../config/runner-environment');
const { SchedulerTriggerStore } = require('../lib/scheduler-trigger-store');

// Several cases start more than one process, which takes longer than the default on a busy machine.
describe('Scheduled runner', { timeout: 60000 }, () => {
  let dataDir;

  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-runner-')); });
  afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  function addTasks(...tasks) {
    createDatabaseFile(path.join(dataDir, 'crontab.db'), tasks.map((task) => ({
      name: task._id, schedule: '* * * * *', saved: true, stopped: false, ...task,
    })));
  }

  // Cron provides little more than PATH. The other names are what Windows needs to start a shell.
  function runAsCron(jobId) {
    const names = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'windir', 'SystemDrive'];
    const env = Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
    return spawnSync(process.execPath, [path.join(__dirname, '../bin/crontab-ui-runner.js'), jobId], {
      env: { ...env, CRON_DB_PATH: dataDir, COMMAND_TIMEOUT_MS: '10000' }, encoding: 'utf8', timeout: 20000,
    });
  }

  function executions() {
    const database = new Database(path.join(dataDir, 'crontab.db'), { readonly: true });
    try { return database.prepare('SELECT job_id, trigger, status FROM executions').all(); } finally { database.close(); }
  }

  it('leaves the service settings to the runner, without the mail credentials', () => {
    writeRunnerEnvironment(dataDir, {
      DATABASE_ENGINE: 'postgresql', POSTGRES_HOST: 'db', TASK_ENV_ALLOWLIST: '', CSRF_SECRET: 'no', MAIL_PROFILES_JSON: '{"no":1}',
    });
    expect(JSON.parse(fs.readFileSync(runnerEnvironmentFile(dataDir), 'utf8')))
      .toEqual({ DATABASE_ENGINE: 'postgresql', POSTGRES_HOST: 'db' });
    const environment = { POSTGRES_HOST: 'from-cron' };
    applyRunnerEnvironment(dataDir, environment);
    expect(environment).toEqual({ DATABASE_ENGINE: 'postgresql', POSTGRES_HOST: 'from-cron' });
  });

  it('passes to a scheduled command a variable that the service allows', () => {
    addTasks({ _id: 'allowed', command: `"${process.execPath}" -e "process.exit(process.env.REPORT_AREA === 'north' ? 0 : 9)"` });
    fs.writeFileSync(path.join(dataDir, 'env.db'), 'REPORT_AREA=north');
    expect(runAsCron('allowed').status).toBe(1);
    writeRunnerEnvironment(dataDir, { TASK_ENV_ALLOWLIST: 'PATH,REPORT_AREA' });
    expect(runAsCron('allowed').status).toBe(0);
    expect(executions().map((row) => row.status)).toEqual(['failed', 'completed']);
  });

  it('records how far each trigger got', () => {
    const triggers = new SchedulerTriggerStore(dataDir);
    addTasks(
      { _id: 'fails', command: 'exit 7' },
      { _id: 'invalid', execution_mode: 'structured', structured_execution: { environment_id: 'missing' } },
    );
    expect(triggers.lastTriggeredAt()).toBeNull();

    expect(runAsCron('fails').status).toBe(1);
    expect(triggers.read('fails')).toMatchObject({ status: 'finished', code: null });
    expect(runAsCron('invalid').status).toBe(1);
    expect(triggers.read('invalid')).toMatchObject({ status: 'rejected' });
    expect(runAsCron('unknown').status).toBe(1);
    expect(triggers.read('unknown')).toMatchObject({ status: 'rejected', code: 'JOB_NOT_FOUND' });

    expect(executions()).toEqual([{ job_id: 'fails', trigger: 'scheduled', status: 'failed' }]);
    expect(triggers.lastTriggeredAt()).toBe(triggers.read('unknown').triggeredAt);
    const audit = fs.readFileSync(path.join(dataDir, 'logs', 'operations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(audit.filter((event) => event.type === 'scheduled_run').map((event) => event.jobId)).toEqual(['invalid', 'unknown']);
  });

  it('refuses to guess the database when the settings file is damaged', () => {
    addTasks({ _id: 'task', command: 'echo task' });
    fs.writeFileSync(runnerEnvironmentFile(dataDir), '{');
    expect(runAsCron('task').status).toBe(1);
    expect(new SchedulerTriggerStore(dataDir).read('task')).toMatchObject({ status: 'rejected', code: 'RUNNER_ENVIRONMENT_INVALID' });
    expect(executions()).toEqual([]);
  });
});
