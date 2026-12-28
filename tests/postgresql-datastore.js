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
