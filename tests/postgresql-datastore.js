'use strict';

/* global describe, it, expect */
const { PostgreSqlDatastore } = require('../lib/postgresql-datastore');

function fakeStore() {
  return new PostgreSqlDatastore({
    config: {
      postgresHost: 'localhost',
      postgresPort: 5432,
      postgresDatabase: 'test',
      postgresUser: 'test',
      postgresPassword: '',
      postgresSslMode: 'disable',
      postgresSchema: 'crontab_ui',
    },
  });
}

describe('PostgreSQL datastore interface', () => {
  it('loads PostgreSQL rows into the synchronous caches', async () => {
    const store = fakeStore();
    store.pool = {
      async query(sql) {
        if (sql.includes('"jobs"')) return { rows: [{ id: 'job-pg', document: { _id: 'job-pg', name: 'Loaded', process_code: 'PG-LOAD' }, created_at: '100' }] };
        if (sql.includes('"executions"')) return { rows: [{
          operation_id: 'operation-pg', job_id: 'job-pg', trigger: 'scheduled', actor: 'system',
          status: 'completed', exit_code: 0, signal: null, duration_ms: 25, termination_reason: null,
          output_exceeded: false, started_at: '90', completed_at: '100', runtime_metadata: null,
          run_parameters: null, dependency_origin: null, dependency_reason: null,
          dependency_source_job_id: null, forced_note: null, process_code: 'PG-LOAD',
        }] };
        if (sql.includes('"manual_runs"')) return { rows: [{
          operation_id: 'manual-pg', job_id: 'job-pg', actor: 'admin', status: 'running',
          started_at: '90', completed_at: null, result: null,
        }] };
        if (sql.includes('"users"')) return { rows: [{
          id: 'user-pg', username: 'admin', password_hash: 'scrypt:test', role: 'admin',
          is_active: true, revision: 1, created_by: 'test', updated_by: 'test',
          created_at: '100', updated_at: '100', last_login_at: null,
        }] };
        if (sql.includes('"sessions"')) return { rows: [{
          id: 'session-pg', user: 'admin', issued_at: '90', expires_at: '200', revoked_at: null,
        }] };
        if (sql.includes('"job_alerts"')) return { rows: [{
          job_id: 'job-pg', last_alert_at: '100', alerted_at_failures: '2',
        }] };
        if (sql.includes('"execution_targets"')) return { rows: [{
          id: 'native-local', code: 'native-local', name: 'Native', type: 'native_local',
          enabled: true, capabilities_json: {}, health_status: 'online', agent_version: '1',
          last_seen_at: '100',
        }] };
        if (sql.includes('"execution_environments"')) return { rows: [{
          id: 'env-pg', code: 'python-pg', name: 'Python', runtime_type: 'python',
          target_id: 'native-local', executable_path: '/usr/bin/python3', default_working_directory: '/tmp',
          description: null, enabled: true, validation_status: 'valid', runtime_version: '3.12',
          validated_at: '100', revision: 1, created_by: 'test', updated_by: 'test',
          created_at: '90', updated_at: '100',
        }] };
        if (sql.includes('"environment_validation_history"')) return { rows: [{
          id: 'validation-pg', environment_id: 'env-pg', actor: 'admin', status: 'valid',
          message: 'ok', runtime_version: '3.12', validated_at: '100',
        }] };
        return { rows: [] };
      },
      async end() {},
    };

    await store.loadCache();

    expect(store.getAllData()).toEqual([expect.objectContaining({ _id: 'job-pg', process_code: 'PG-LOAD' })]);
    expect(store.listExecutions('job-pg', 10)).toEqual([expect.objectContaining({ processCode: 'PG-LOAD', status: 'completed' })]);
    expect(store.getManualRun('manual-pg')).toMatchObject({ status: 'running', jobId: 'job-pg' });
    expect(store.getUserByUsername('admin')).toMatchObject({ username: 'admin', role: 'admin' });
    expect(store.getSession('session-pg')).toMatchObject({ user: 'admin' });
    expect(store.getAlertState('job-pg')).toMatchObject({ alertedAtFailures: 2 });
    expect(store.getExecutionEnvironment('env-pg')).toMatchObject({ validationStatus: 'valid', runtimeVersion: '3.12' });
  });

  it('updates and removes jobs through the asynchronous write queue', async () => {
    const store = fakeStore();
    const statements = [];
    store.pool = {
      async query(sql) {
        statements.push(sql);
        return { rows: [] };
      },
    };
    store.insert({ _id: 'job-pg', name: 'Before', created: 1 });

    await new Promise((resolve, reject) => {
      store.update({ _id: 'job-pg' }, { $set: { name: 'After' } }, {}, (error) => error ? reject(error) : resolve());
    });
    await new Promise((resolve, reject) => {
      store.remove({ _id: 'job-pg' }, {}, (error) => error ? reject(error) : resolve());
    });

    expect(store.getAllData()).toEqual([]);
    expect(statements.join('\n')).toContain('UPDATE');
    expect(statements.join('\n')).toContain('DELETE');
  });

  it('records manual-run state, executions and dashboard summaries', () => {
    const store = fakeStore();
    store.pool = { async query() { return { rows: [] }; } };
    store.createManualRun({
      operationId: 'manual-pg',
      jobId: 'job-pg',
      actor: 'admin',
      status: 'running',
      startedAt: 100,
    });
    expect(store.findActiveManualRun('job-pg')).toBe('manual-pg');
    expect(store.listActiveRuns(['job-pg'])).toEqual({
      'job-pg': expect.objectContaining({ operationId: 'manual-pg', status: 'running' }),
    });
    expect(store.completeManualRun('manual-pg', 'completed', 150, { exitCode: 0 })).toBe(true);
    expect(store.getManualRun('manual-pg')).toMatchObject({ status: 'completed', completedAt: 150 });

    store.createExecution({
      operationId: 'operation-pg',
      jobId: 'job-pg',
      trigger: 'scheduled',
      actor: 'system',
      status: 'completed',
      exitCode: 0,
      durationMs: 50,
      startedAt: 100,
      completedAt: 150,
      processCode: 'PG-001',
    });
    expect(store.summariseExecutions('job-pg')).toMatchObject({
      lastRun: expect.objectContaining({ operationId: 'operation-pg' }),
      lastSuccess: expect.objectContaining({ operationId: 'operation-pg' }),
      consecutiveFailures: 0,
    });
    expect(store.getExecutionDashboard(['job-pg'], 0, 8)).toMatchObject({
      total: 1,
      completed: 1,
      failed: 0,
    });
  });

  it('manages environments, validations and target health', () => {
    const store = fakeStore();
    store.pool = { async query() { return { rows: [] }; } };
    store.createExecutionEnvironment({
      id: 'env-pg',
      code: 'python-pg',
      name: 'Python',
      runtimeType: 'python',
      targetId: 'native-local',
      executablePath: '/usr/bin/python3',
      defaultWorkingDirectory: '/tmp',
      description: 'test',
      enabled: true,
      actor: 'admin',
    });
    expect(store.updateExecutionEnvironment('env-pg', 1, { name: 'Python updated' }, 'admin'))
      .toMatchObject({ name: 'Python updated', revision: 2 });
    expect(store.setExecutionEnvironmentEnabled('env-pg', false, 'admin', 2))
      .toMatchObject({ enabled: false, revision: 3 });
    store.addEnvironmentValidation('env-pg', {
      status: 'valid',
      runtimeVersion: '3.12',
      actor: 'admin',
      message: 'ok',
    });
    expect(store.listEnvironmentValidations('env-pg', 10)[0]).toMatchObject({ status: 'valid' });
    store.targets.set('native-local', {
      id: 'native-local',
      code: 'native-local',
      name: 'Native',
      type: 'native_local',
      enabled: true,
      capabilities: {},
      healthStatus: 'unknown',
    });
    expect(store.updateExecutionTargetHealth('native-local', 'online', '1', 100)).toBe(true);
    expect(store.deleteExecutionEnvironment('env-pg', 3)).toBe(true);
  });

  it('supports session revocation, pruning and recovery', async () => {
    const store = fakeStore();
    store.pool = { async query() { return { rows: [] }; } };
    store.createSession({
      id: 'session-pg',
      user: 'admin',
      issuedAt: 100,
      expiresAt: 200,
    });
    await store.flushWrites();
    store.revokeSession('session-pg', 150);
    expect(store.getSession('session-pg').revokedAt).toBe(150);
    expect(store.revokeUserSessions('admin', 160)).toBe(0);
    store.pruneSessions(300);
    expect(store.getSession('session-pg')).toBeNull();

    store.recoverAdministrator({
      id: 'recovered-pg',
      username: 'recovery',
      passwordHash: 'scrypt:recovery',
      actor: 'test',
      now: 300,
    });
    expect(store.getUserByUsername('recovery')).toMatchObject({ role: 'admin', active: true });
  });

  it('covers cache queries, retention and orphan cleanup', async () => {
    const store = fakeStore();
    const statements = [];
    store.pool = {
      async query(sql) {
        statements.push(sql);
        return { rows: [] };
      },
      async end() {},
    };
    store.jobs = [
      { _id: 'job-b', name: 'B', created: 20 },
      { _id: 'job-a', name: 'A', created: 10 },
    ];
    await new Promise((resolve, reject) => {
      store.find({ _id: { $in: ['job-a', 'job-b'] } }).sort({ created: -1 }).exec((error, jobs) => {
        error ? reject(error) : resolve(jobs);
      });
    }).then((jobs) => {
      expect(jobs).toEqual([
        expect.objectContaining({ _id: 'job-b' }),
        expect.objectContaining({ _id: 'job-a' }),
      ]);
    });

    store.executions = [
      {
        operationId: 'failed-pg', jobId: 'job-a', trigger: 'manual', status: 'failed',
        startedAt: 300, completedAt: 400, durationMs: 30,
      },
      {
        operationId: 'success-pg', jobId: 'job-a', trigger: 'scheduled', status: 'completed',
        startedAt: 100, completedAt: 200, durationMs: 25,
      },
      {
        operationId: 'other-pg', jobId: 'job-b', trigger: 'manual', status: 'blocked',
        startedAt: 50, completedAt: 60,
      },
    ];
    expect(store.getLatestExecution('job-a')).toMatchObject({ operationId: 'failed-pg' });
    expect(store.getLatestExecution('job-a', { excludeBlocked: true, since: 150 })).toMatchObject({
      operationId: 'failed-pg',
    });
    expect(store.countConsecutiveFailures('job-a')).toBe(1);
    expect(store.countConsecutiveFailuresByJob(['job-a', 'job-b'])).toEqual({
      'job-a': 1,
      'job-b': 1,
    });
    expect(store.listLatestStartedExecutionsAfter(['job-a', 'job-b'], 0)).toMatchObject({
      'job-a': expect.objectContaining({ operationId: 'failed-pg' }),
    });
    expect(store.listLatestExecutionAttemptsAfter(['job-b'], 0)).toMatchObject({
      'job-b': expect.objectContaining({ operationId: 'other-pg', status: 'blocked' }),
    });
    expect(store.listLatestScheduledExecutionsAfter(['job-a'], 0)).toMatchObject({
      'job-a': expect.objectContaining({ operationId: 'success-pg' }),
    });
    expect(store.getExecutionDashboard(['job-a'], 0, 8)).toMatchObject({ total: 2, completed: 1, failed: 1 });

    store.pruneExecutions(350, 1);
    store.dropOrphanedRunState();
    await store.flushWrites();
    expect(store.executions.every((execution) => execution.jobId !== 'job-b')).toBe(true);
    expect(statements.join('\n')).toContain('DELETE');
  });

  it('manages manual-run retention and catalog replacement', async () => {
    const store = fakeStore();
    const statements = [];
    store.pool = {
      async query(sql) {
        statements.push(sql);
        return { rows: [] };
      },
      async end() {},
    };
    store.manualRuns.set('manual-a', {
      operationId: 'manual-a', jobId: 'job-a', actor: 'admin', status: 'completed',
      startedAt: 100, completedAt: 200, result: { exitCode: 0 },
    });
    store.manualRuns.set('manual-b', {
      operationId: 'manual-b', jobId: 'job-a', actor: 'admin', status: 'completed',
      startedAt: 300, completedAt: 400, result: { exitCode: 0 },
    });
    store.pruneManualRuns(250, 1);
    expect(store.getManualRun('manual-a')).toBeNull();

    store.recoverManualRuns(500);
    store.replaceDocuments([
      { _id: 'job-a', name: 'Replaced', process_code: 'PG-A', created: 500 },
    ], {
      targets: [{
        id: 'native-local', code: 'native-local', name: 'Native', type: 'native_local',
        enabled: 1, capabilities_json: '{}', health_status: 'unknown',
        agent_version: null, last_seen_at: null, created_at: 500, updated_at: 500,
      }],
      environments: [],
      validations: [],
    }, [{
      id: 'user-pg', username: 'admin', password_hash: 'scrypt:test', role: 'admin',
      is_active: 1, revision: 1, created_by: 'test', updated_by: 'test',
      created_at: 500, updated_at: 500, last_login_at: null,
    }]);
    await store.flushWrites();

    expect(store.getAllData()).toEqual([expect.objectContaining({ _id: 'job-a', process_code: 'PG-A' })]);
    expect(store.getUserByUsername('admin')).toMatchObject({ role: 'admin', active: true });
    expect(store.listExecutionTargets().some((target) => target.id === 'native-local')).toBe(true);
    expect(statements.join('\n')).toContain('DELETE');
  });

  it('reports a lost write only to those who ask for every failure', async () => {
    const store = fakeStore();
    store.pool = { async query(sql) { if (sql.includes('INSERT INTO "crontab_ui"."executions"')) throw new Error('lost'); return { rows: [] }; } };
    const record = (operationId) => store.createExecution({
      operationId, jobId: 'job-pg', trigger: 'scheduled', status: 'completed', startedAt: 1, completedAt: 2,
    });
    record('first');
    await expect(store.flushWrites()).rejects.toThrow('lost');
    record('second');
    store.clearAlert('job-pg');
    await expect(store.flushWrites()).resolves.toBeUndefined();
    await expect(store.flushWrites({ all: true })).rejects.toThrow('lost');
    await expect(store.flushWrites({ all: true })).resolves.toBeUndefined();
    // What could not be stored stays visible after the history is read again.
    await store.refreshRuntimeState();
    expect(store.listExecutions('job-pg', 10).map((item) => item.operationId).sort()).toEqual(['first', 'second']);
  });

  it('keeps a task changed while the state was being read', async () => {
    const store = fakeStore();
    let answer;
    const waiting = new Promise((resolve) => { answer = resolve; });
    store.pool = {
      async query(sql) {
        if (sql.startsWith('SELECT id, document')) {
          await waiting;
          return { rows: [{ id: 'job-pg', document: { name: 'Old' }, created_at: '1' }] };
        }
        return { rows: sql.includes('COUNT(*)') ? [{ total: '0', last_id: null }] : [] };
      },
    };
    store.jobs = [{ _id: 'job-pg', name: 'Old', created: 1 }];
    const refresh = store.refreshRuntimeState();
    await new Promise((resolve) => setImmediate(resolve));
    store.update({ _id: 'job-pg' }, { $set: { name: 'New' } });
    answer();
    await refresh;
    expect(store.getAllData()[0].name).toBe('New');
  });

  it('protects the last active administrator and revokes changed sessions', () => {
    const store = fakeStore();
    store.createUser({
      id: 'admin-pg',
      username: 'admin',
      role: 'admin',
      passwordHash: 'scrypt:admin',
      actor: 'test',
      now: 100,
    });
    store.createSession({
      id: 'admin-session-pg',
      user: 'admin',
      issuedAt: 100,
      expiresAt: 200,
    });

    expect(() => store.updateUser('admin-pg', 1, { active: false }, 'test'))
      .toThrow(expect.objectContaining({ code: 'LAST_ADMIN_REQUIRED' }));
    expect(() => store.updateUser('admin-pg', 1, { role: 'viewer' }, 'test'))
      .toThrow(expect.objectContaining({ code: 'LAST_ADMIN_REQUIRED' }));

    store.createUser({
      id: 'operator-pg',
      username: 'operator',
      role: 'operator',
      passwordHash: 'scrypt:operator',
      actor: 'test',
      now: 100,
    });
    expect(store.updateUser('admin-pg', 1, { passwordHash: 'scrypt:changed' }, 'test'))
      .toMatchObject({ revision: 2, passwordHash: 'scrypt:changed' });
    expect(store.getSession('admin-session-pg').revokedAt).not.toBeNull();
  });

  it('quotes schema and table names with closing SQL identifiers', async () => {
    const store = fakeStore();
    const statements = [];
    store.pool = {
      query(sql) {
        statements.push(sql);
        return Promise.resolve({ rows: [] });
      },
    };

    store.createSession({
      id: 'session-pg',
      user: 'admin',
      issuedAt: 100,
      expiresAt: 200,
    });
    await store.flushWrites();

    expect(statements.join('\n')).toContain('INSERT INTO "crontab_ui"."sessions"');
  });

  it('keeps the synchronous cache contract for jobs', () => {
    const store = fakeStore();
    store.insert({
      _id: 'job-pg',
      name: 'PostgreSQL job',
      process_code: 'PG-001',
      command: 'echo pg',
      schedule: '* * * * *',
      created: 1,
    });
    expect(store.getAllData()).toEqual([
      expect.objectContaining({ _id: 'job-pg', process_code: 'PG-001' }),
    ]);
  });

  it('records executions and exposes the process_code snapshot', () => {
    const store = fakeStore();
    store.createExecution({
      operationId: 'operation-pg',
      jobId: 'job-pg',
      trigger: 'manual',
      status: 'completed',
      exitCode: 0,
      startedAt: 10,
      completedAt: 20,
      processCode: 'PG-001',
    });
    expect(store.listExecutions('job-pg', 10)[0]).toMatchObject({
      operationId: 'operation-pg',
      processCode: 'PG-001',
      status: 'completed',
    });
  });

  it('manages sessions and users in the shared cache', () => {
    const store = fakeStore();
    store.createUser({
      id: 'user-pg',
      username: 'admin',
      role: 'admin',
      passwordHash: 'scrypt:test',
      actor: 'test',
      now: 100,
    });
    expect(store.countActiveAdministrators()).toBe(1);
    store.createSession({
      id: 'session-pg',
      user: 'admin',
      issuedAt: 100,
      expiresAt: 200,
    });
    expect(store.getSession('session-pg')).toMatchObject({ id: 'session-pg', user: 'admin' });
  });

  it('records alerts and environment validation in memory', () => {
    const store = fakeStore();
    store.recordAlert('job-pg', 100, 3);
    expect(store.getAlertState('job-pg')).toMatchObject({
      jobId: 'job-pg',
      lastAlertAt: 100,
      alertedAtFailures: 3,
    });
    store.createExecutionEnvironment({
      id: 'env-pg',
      code: 'python-pg',
      name: 'Python PostgreSQL',
      runtimeType: 'python',
      targetId: 'native-local',
      executablePath: '/usr/bin/python3',
      actor: 'test',
      enabled: true,
    });
    expect(store.getExecutionEnvironment('env-pg')).toMatchObject({
      id: 'env-pg',
      validationStatus: 'pending',
    });
  });
});
