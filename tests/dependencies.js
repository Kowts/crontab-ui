'use strict';

/* global describe, it, expect, afterAll */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normaliseDependencies,
  validateDependencyGraph,
  evaluateDependencies,
} = require('../config/dependencies');
const { readJobsFromFile } = require('../lib/database');

const testDbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-dependencies-'));
process.env.CRON_DB_PATH = testDbPath;
process.env.CRON_PATH = testDbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.NODE_ENV = 'test';

const crontab = require('../crontab');

function createJob(name, command, dependencies = []) {
  return new Promise((resolve, reject) => {
    crontab.create_new(name, command, '* * * * *', false, {}, { owner: 'admin', createdBy: 'admin' },
      (error, job) => error ? reject(error) : resolve(job), null, dependencies);
  });
}

function runScheduled(job) {
  return new Promise((resolve) => crontab.runjob(job._id, {}, (error, result) => resolve({ error, result })));
}

function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      let value;
      try { value = predicate(); } catch (error) { return reject(error); }
      if (value) return resolve(value);
      if (Date.now() - started >= timeoutMs) return reject(new Error('Timed out waiting for dependency state'));
      setTimeout(check, 25);
    };
    check();
  });
}

describe('process dependency configuration', () => {
  it('normalises dependencies and rejects duplicate, unknown and cyclic definitions', () => {
    expect(normaliseDependencies([
      { jobId: 'job-a', condition: 'success', mode: 'before', validityMinutes: 30 },
    ])).toEqual([
      { jobId: 'job-a', condition: 'success', mode: 'before', validityMinutes: 30 },
    ]);
    expect(() => normaliseDependencies([
      { jobId: 'job-a', condition: 'success', mode: 'before' },
      { jobId: 'job-a', condition: 'error', mode: 'after' },
    ])).toThrow();
    expect(() => validateDependencyGraph('job-a', [
      { jobId: 'job-b', condition: 'success', mode: 'before', validityMinutes: null },
    ], [
      { _id: 'job-b', dependencies: [{ jobId: 'job-a', condition: 'success', mode: 'before', validityMinutes: null }] },
    ])).toThrow();
  });

  it('evaluates success, error and validity windows from the latest eligible result', () => {
    const now = 10_000_000;
    const jobs = [
      { _id: 'source', name: 'Source', dependencies: [] },
      { _id: 'target', name: 'Target', dependencies: [] },
    ];
    const datastore = {
      getLatestExecution(jobId, options = {}) {
        if (jobId === 'source') {
          return options.since && options.since > 9_000_000
            ? { status: 'completed', startedAt: 9_000_500, completedAt: 9_001_000 }
            : { status: 'completed', startedAt: 9_000_500, completedAt: 9_001_000 };
        }
        return null;
      },
    };
    const success = evaluateDependencies({
      _id: 'target',
      dependencies: [{ jobId: 'source', condition: 'success', mode: 'before', validityMinutes: 30 }],
    }, jobs, datastore, now);
    expect(success.satisfied).toBe(true);

    jobs.push({ _id: 'target-error', name: 'Target error', dependencies: [] });
    datastore.getLatestExecution = (jobId) => jobId === 'source'
      ? { status: 'failed', startedAt: 9_500_000, completedAt: 9_500_500 }
      : null;
    const error = evaluateDependencies({
      _id: 'target-error',
      dependencies: [{ jobId: 'source', condition: 'error', mode: 'before', validityMinutes: null }],
    }, jobs, datastore, now);
    expect(error.satisfied).toBe(true);
  });

  it('requires EN and PT i18n dictionaries to have the same keys', () => {
    const dictionaries = require('../config/i18n').dictionaries;
    expect(Object.keys(dictionaries.en).sort()).toEqual(Object.keys(dictionaries.pt).sort());
  });
});

describe('process dependency execution', () => {
  it('blocks a dependent task and records a forced execution', async () => {
    const source = await createJob('dep-source-fail',
      `"${process.execPath}" -e "process.exit(1)"`);
    const target = await createJob('dep-target-blocked',
      `"${process.execPath}" -e "process.exit(0)"`,
      [{ jobId: source._id, condition: 'success', mode: 'before', validityMinutes: null }]);
    await runScheduled(source);

    const blocked = await new Promise((resolve) => {
      crontab.startManualRun(target._id, { actor: 'dependency-test' }, (error, run) => resolve({ error, run }));
    });
    expect(blocked.error).toBeNull();
    expect(blocked.run.status).toBe('blocked');

    const forced = await new Promise((resolve) => {
      crontab.startManualRun(target._id, { actor: 'dependency-test' }, (error, run) => resolve({ error, run }), {
        force: true,
        forcedNote: 'Fixture override validated by the test.',
      });
    });
    expect(forced.error).toBeNull();
    await waitFor(() => {
      const run = crontab.getManualRun(forced.run.operationId);
      return run && run.status !== 'running' ? run : null;
    });
    const forcedHistory = crontab.getExecutionPanel(target).history.find((run) => run.operationId === forced.run.operationId);
    expect(forcedHistory).toMatchObject({
      status: 'completed',
      dependencyOrigin: 'forced',
      forcedNote: 'Fixture override validated by the test.',
    });
  });

  it('starts an after-mode dependent after the source succeeds', async () => {
    const source = await createJob('dep-source-success',
      `"${process.execPath}" -e "process.exit(0)"`);
    const target = await createJob('dep-target-after',
      `"${process.execPath}" -e "process.exit(0)"`,
      [{ jobId: source._id, condition: 'success', mode: 'after', validityMinutes: null }]);
    await runScheduled(source);
    await waitFor(() => crontab.getExecutionPanel(target).history.length > 0);
    expect(crontab.getExecutionPanel(target).history[0]).toMatchObject({
      status: 'completed',
      trigger: 'dependency',
      dependencySourceJobId: source._id,
    });
  });

  it('exports a configuration without task dependencies', async () => {
    const source = await createJob('dep-export-source',
      `"${process.execPath}" -e "process.exit(0)"`);
    await createJob('dep-export-target',
      `"${process.execPath}" -e "process.exit(0)"`,
      [{ jobId: source._id, condition: 'success', mode: 'before', validityMinutes: null }]);
    const exported = path.join(testDbPath, 'dependencies-export.db');
    crontab.exportConfiguration(exported);
    const jobs = readJobsFromFile(exported);
    expect(jobs.find((job) => job.name === 'dep-export-target').dependencies).toBeUndefined();
    fs.rmSync(exported, { force: true });
  });
});

afterAll(() => {
  crontab.close_db();
  fs.rmSync(testDbPath, { recursive: true, force: true });
});
