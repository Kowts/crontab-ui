#!/usr/bin/env node
'use strict';

const path = require('path');
const { applyRunnerEnvironment } = require('../config/runner-environment');
const { SchedulerTriggerStore } = require('../lib/scheduler-trigger-store');

const jobId = process.argv[2];
if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId || '')) process.exit(2);

const dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs');
const triggers = new SchedulerTriggerStore(dataDir);
const triggeredAt = Date.now();

// Cron usually discards what the runner prints, so the progress of each call is also kept where
// the dashboard can show it. Failing to keep it must not stop the task.
function recordTrigger(status, code = null) {
  try {
    triggers.write(jobId, { triggeredAt, status, code });
  } catch (error) {
    console.error('Unable to record the scheduler trigger:', error.message);
  }
}

function errorCode(error, fallback) {
  return typeof error.code === 'string' ? error.code : fallback;
}

async function run(crontab) {
  await crontab.initialiseDatabase();
  const job = await crontab.getJobForNativeDispatch(jobId);
  const environment = job?.execution_mode === 'structured'
    ? crontab.getExecutionEnvironment(job.structured_execution?.environment_id) : null;
  if (environment?.targetId === 'native-local') {
    const { dispatchScheduledNative } = require('../lib/native-dispatch');
    await dispatchScheduledNative(job, crontab.db_folder);
    return;
  }
  await new Promise((resolve, reject) => crontab.runjob(jobId, (error, result) => {
    // A result without a dispatch status means that the task ran, whatever its outcome.
    if (error) reject(Object.assign(error, {
      started: Boolean(result) && !result.dispatchStatus,
      dispatchStatus: result?.dispatchStatus,
    }));
    else resolve();
  }));
}

async function main() {
  let exitCode = 0;
  let status = 'finished';
  let code = null;
  let crontab = null;
  recordTrigger('triggered');
  try {
    applyRunnerEnvironment(dataDir);
    // Nothing has run yet, so waiting for the database cannot repeat any work.
    process.env.DATABASE_CONNECT_RETRY_MS ??= '60000';
    crontab = require('../crontab');
    crontab.queueMailForService();
    await run(crontab);
  } catch (error) {
    console.error('Scheduled execution failed:', error.message);
    exitCode = 1;
    // Failed runs and runs blocked by a dependency are in the execution history.
    if (!error.started && !['NATIVE_EXECUTION_FAILED', 'DEPENDENCY_BLOCKED'].includes(error.code)) {
      status = error.dispatchStatus === 'unknown' || error.code === 'NATIVE_DISPATCH_UNKNOWN' ? 'unknown' : 'rejected';
      code = errorCode(error, 'START_FAILED');
      if (crontab) crontab.audit({ type: 'scheduled_run', jobId, trigger: 'scheduled', status, errorCode: code, error: error.message });
    }
  }
  if (crontab) {
    try {
      await crontab.waitForDependentRuns();
      await crontab.flushDatabaseWrites({ all: true });
    } catch (error) {
      console.error('Unable to persist scheduled execution changes:', error.message);
      exitCode = 1;
      if (status === 'finished') {
        status = 'unknown';
        code = errorCode(error, 'HISTORY_NOT_SAVED');
        crontab.audit({ type: 'scheduled_run', jobId, trigger: 'scheduled', status, errorCode: code, error: error.message });
      }
    }
  }
  recordTrigger(status, code);
  process.exit(exitCode);
}

void main();
