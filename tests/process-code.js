'use strict';

/* global describe, it, expect, afterAll */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const supertest = require('supertest');
const { readJobsFromFile } = require('../lib/database');
const {
  normaliseProcessCode,
  assertProcessCodeUnique,
  PROCESS_CODE_PATTERN,
} = require('../config/process-code');

const testDbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-process-code-'));
process.env.CRON_DB_PATH = testDbPath;
process.env.CRON_PATH = testDbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.NODE_ENV = 'test';
process.env.AUTH_PROVIDER = 'env';
process.env.CSRF_SECRET = 'test-csrf-secret';
process.env.MAIL_PROFILES_JSON = '{}';
delete process.env.BASIC_AUTH_USERS_JSON;
delete process.env.BASIC_AUTH_USER;
delete process.env.BASIC_AUTH_PWD;

const testCsrfNonce = 'process-code-test-nonce';
const testCsrfToken = `${testCsrfNonce}.${crypto.createHmac('sha256', process.env.CSRF_SECRET)
  .update(testCsrfNonce).digest('base64url')}`;

function csrfPost(client, url) {
  return client.post(url)
    .set('Cookie', `crontab_ui_csrf=${encodeURIComponent(testCsrfToken)}`)
    .set('X-CSRF-Token', testCsrfToken);
}

const crontab = require('../crontab');
const { createApp } = require('../app');
const app = createApp();

function createJob(name, processCode = null) {
  return new Promise((resolve, reject) => {
    crontab.create_new(name, 'echo process-code', '* * * * *', false, {}, { owner: 'admin', createdBy: 'admin' },
      (error, job) => error ? reject(error) : resolve(job), null, [], processCode);
  });
}

describe('process_code', () => {
  it('normalises an optional code and rejects malformed values', () => {
    expect(normaliseProcessCode(undefined)).toBeNull();
    expect(normaliseProcessCode('')).toBeNull();
    expect(normaliseProcessCode('  ETL-DSI-063  ')).toBe('ETL-DSI-063');
    expect(PROCESS_CODE_PATTERN.test('ETL-DSI-063')).toBe(true);
    expect(() => normaliseProcessCode(' invalid code ')).toThrow();
  });

  it('rejects a code already assigned to another task and allows an omitted code', () => {
    const jobs = [{ _id: 'a', process_code: 'ETL-DSI-063' }];
    expect(() => assertProcessCodeUnique('etl-dsi-063', jobs)).toThrow();
    expect(() => assertProcessCodeUnique('etl-dsi-063', jobs, 'a')).not.toThrow();
    expect(() => assertProcessCodeUnique(null, jobs)).not.toThrow();
  });

  it('requires process_code when creating a task through the save API', async () => {
    const client = supertest(app);
    await csrfPost(client, '/save').send({
      _id: -1,
      name: 'missing-process-code',
      process_code: '',
      command: 'echo missing',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    }).expect(422)
      .expect(({ body }) => expect(body.code).toBe('PROCESS_CODE_REQUIRED'));
  });

  it('coexists with internal task ids and is available through the task API', async () => {
    const job = await createJob('process-code-api', 'ETL-DSI-063');
    expect(job).toMatchObject({ _id: expect.any(String), process_code: 'ETL-DSI-063' });

    const client = supertest(app);
    const listed = await client.get('/api/tasks').expect(200);
    expect(listed.body.items).toContainEqual(expect.objectContaining({
      id: job._id,
      process_code: 'ETL-DSI-063',
      name: 'process-code-api',
    }));

    const detail = await client.get(`/api/tasks/${job._id}`).expect(200);
    expect(detail.body).toMatchObject({
      id: job._id,
      process_code: 'ETL-DSI-063',
      name: 'process-code-api',
    });
  });

  it('rejects duplicate codes and clearing a required code on save', async () => {
    await createJob('process-code-first', 'ETL-DSI-064');
    const second = await createJob('process-code-second', null);
    const client = supertest(app);

    await csrfPost(client, '/save').send({
      _id: second._id,
      name: 'process-code-second',
      process_code: 'etl-dsi-064',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
      execution_mode: 'command',
      command: 'echo process-code',
    }).expect(409);

    await csrfPost(client, '/save').send({
      _id: second._id,
      name: 'process-code-second',
      process_code: 'RPA-DSI-010',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
      execution_mode: 'command',
      command: 'echo process-code',
    }).expect(200);

    await csrfPost(client, '/save').send({
      _id: second._id,
      name: 'process-code-second',
      process_code: '',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
      execution_mode: 'command',
      command: 'echo process-code',
    }).expect(422);

    const updated = await new Promise((resolve) => crontab.get_crontab(second._id, (_error, job) => resolve(job)));
    expect(updated.process_code).toBe('RPA-DSI-010');
  });

  it('snapshots process_code in execution history', async () => {
    const job = await createJob('process-code-history', 'ETL-DSI-066');
    const started = await new Promise((resolve, reject) => {
      crontab.startManualRun(job._id, { actor: 'process-code-test' }, (error, run) => (
        error ? reject(error) : resolve(run)
      ));
    });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = crontab.getManualRun(started.operationId);
      if (run && run.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const history = crontab.getExecutionPanel(job).history;
    expect(history[0]).toMatchObject({ processCode: 'ETL-DSI-066' });
  });

  it('exports and imports process_code while keeping legacy jobs without it valid', () => {
    const withCode = {
      _id: 'job-code-export',
      name: 'With code',
      process_code: 'ETL-DSI-065',
      command: 'echo export',
      schedule: '* * * * *',
      stopped: false,
      logging: false,
      mailing: {},
    };
    const legacy = {
      _id: 'job-legacy-export',
      name: 'Legacy',
      command: 'echo legacy',
      schedule: '* * * * *',
      stopped: false,
      logging: false,
      mailing: {},
    };
    const destination = path.join(testDbPath, `process-code-${crypto.randomUUID()}.db`);
    const { createDatabaseFile } = require('../lib/database');
    createDatabaseFile(destination, [withCode, legacy]);
    const jobs = readJobsFromFile(destination);
    expect(jobs.find((job) => job._id === 'job-code-export').process_code).toBe('ETL-DSI-065');
    expect(jobs.find((job) => job._id === 'job-legacy-export').process_code).toBeUndefined();
    fs.rmSync(destination, { force: true });
  });

  it('keeps EN and PT i18n keys aligned', () => {
    const dictionaries = require('../config/i18n').dictionaries;
    expect(Object.keys(dictionaries.en).sort()).toEqual(Object.keys(dictionaries.pt).sort());
  });
});

afterAll(() => {
  crontab.close_db();
  fs.rmSync(testDbPath, { recursive: true, force: true });
});
