#!/usr/bin/env node
'use strict';

const crontab = require('../crontab');

const jobId = process.argv[2];
if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId || '')) process.exit(2);

async function run() {
  await crontab.initialiseDatabase();
  const job = await crontab.getJobForNativeDispatch(jobId);
  const environment = job?.execution_mode === 'structured'
    ? crontab.getExecutionEnvironment(job.structured_execution?.environment_id) : null;
  if (environment?.targetId === 'native-local') {
    const { dispatchScheduledNative } = require('../lib/native-dispatch');
    await dispatchScheduledNative(job, crontab.db_folder);
    return;
  }
  await new Promise((resolve, reject) => crontab.runjob(jobId, (error) => error ? reject(error) : resolve()));
}

async function main() {
  let exitCode = 0;
  try {
    await run();
  } catch (error) {
    console.error('Scheduled execution failed:', error.message);
    exitCode = 1;
  }
  try {
    await crontab.waitForDependentRuns();
    await crontab.flushDatabaseWrites();
  } catch (error) {
    console.error('Unable to persist scheduled execution changes:', error.message);
    exitCode = 1;
  }
  process.exit(exitCode);
}

void main();
