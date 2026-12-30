'use strict';

/* global describe, it, expect, beforeAll, afterAll */
// The scheduler starts every task in a process of its own, so what matters here is what two or
// more real processes see through PostgreSQL. Each case uses the real service entry point and the
// real runner, with the short environment that cron provides, against a schema of its own.
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { schemaSql } = require('../lib/postgresql-migration');

const connectionUrl = process.env.POSTGRES_TEST_URL || '';
const available = process.env.POSTGRES_TEST_DOCKER === 'true' || Boolean(connectionUrl);
const root = path.join(__dirname, '..');
const node = `"${process.execPath}"`;

describe.skipIf(!available)('PostgreSQL scheduling across processes', () => {
  let pool;
  let connection;

  beforeAll(async () => {
    const { Pool } = require('pg');
    pool = new Pool(connectionUrl ? { connectionString: connectionUrl, ssl: false } : {
      host: process.env.POSTGRES_HOST || '127.0.0.1',
      port: Number(process.env.POSTGRES_PORT || 5432),
      database: process.env.POSTGRES_DATABASE || 'crontab_ui_test',
      user: process.env.POSTGRES_USER || 'postgres',
      password: process.env.POSTGRES_PASSWORD || 'postgres',
      ssl: false,
    });
    const client = await pool.connect();
    connection = client.connectionParameters;
    client.release();
  });

  afterAll(async () => { if (pool) await pool.end(); });

  function minimalEnvironment() {
    const names = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'windir', 'SystemDrive'];
    return Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  }

  function start(file, args, env) {
    const child = spawn(process.execPath, [path.join(root, file), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { child.output += chunk; });
    child.closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    return child;
  }

  // `settings` decides how the service learns about PostgreSQL: the saved file, or its environment.
  async function fixture(jobs, body, { settings = 'file', serviceEnvironment = {} } = {}) {
    const schema = `sched_${randomUUID().replace(/-/g, '')}`;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-pg-sched-'));
    const children = [];
    const databaseEnvironment = {
      DATABASE_ENGINE: 'postgresql',
      POSTGRES_HOST: connection.host,
      POSTGRES_PORT: String(connection.port),
      POSTGRES_DATABASE: connection.database,
      POSTGRES_USER: connection.user,
      POSTGRES_PASSWORD: connection.password || '',
      POSTGRES_SSL_MODE: 'disable',
      POSTGRES_SCHEMA: schema,
    };
    const cronEnvironment = { ...minimalEnvironment(), CRON_DB_PATH: dataDir, COMMAND_TIMEOUT_MS: '30000' };
    if (settings === 'file') {
      fs.writeFileSync(path.join(dataDir, 'database.json'), JSON.stringify({
        engine: 'postgresql', postgresHost: connection.host, postgresPort: connection.port,
        postgresDatabase: connection.database, postgresUser: connection.user,
        postgresPassword: connection.password || '', postgresSslMode: 'disable', postgresSchema: schema,
      }));
    }
    const context = {
      schema,
      dataDir,
      cronEnvironment,
      runner: (jobId) => {
        const child = start('bin/crontab-ui-runner.js', [jobId], cronEnvironment);
        children.push(child);
        return child;
      },
      rows: async (columns = 'job_id, trigger, status') =>
        (await pool.query(`SELECT ${columns} FROM "${schema}".executions ORDER BY id`)).rows,
      async service() {
        const child = start('bootstrap.js', [], {
          ...cronEnvironment, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
          CSRF_SECRET: 'scheduling-test-secret-with-32-characters',
          DATABASE_CONNECT_RETRY_MS: '20000',
          ...(settings === 'environment' && databaseEnvironment), ...serviceEnvironment,
        });
        children.push(child);
        const deadline = Date.now() + 30000;
        let url;
        while (!url) {
          url = child.output.match(/is running at (\S+)/)?.[1];
          if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Service did not start: ${child.output}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const cookies = await fetch(url).then((response) => response.headers.getSetCookie());
        const cookie = cookies.map((value) => value.split(';')[0]).join('; ');
        const token = decodeURIComponent(cookie.match(/crontab_ui_csrf=([^;]+)/)?.[1] || '');
        return {
          child,
          pending: async () => (await fetch(`${url}/dashboard/pending`)).json(),
          get: async (route) => (await fetch(`${url}${route}`)).json(),
          post: (route, payload) => fetch(`${url}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': token },
            body: JSON.stringify(payload),
          }),
        };
      },
    };
    try {
      await pool.query(schemaSql(schema));
      for (const [index, job] of jobs.entries()) {
        await pool.query(`INSERT INTO "${schema}".jobs (id, document, created_at) VALUES ($1, $2, $3)`,
          [job._id, { schedule: '* * * * *', saved: true, stopped: false, ...job }, index + 1]);
      }
      await body(context);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
      await Promise.all(children.map((child) => child.closed));
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  it.concurrent('shows a scheduled run on a dashboard that was already open', () => fixture([
    { _id: 'nightly', name: 'Nightly', command: 'echo nightly' },
  ], async ({ service, runner, rows }) => {
    const web = await service();
    expect((await web.pending()).html).toContain('Nightly');
    expect(await runner('nightly').closed).toBe(0);
    expect(await rows()).toEqual([{ job_id: 'nightly', trigger: 'scheduled', status: 'completed' }]);
    expect((await web.pending()).html).not.toContain('Nightly');
    expect((await web.get('/executions?id=nightly')).history).toMatchObject([{ trigger: 'scheduled', status: 'completed' }]);
  }), 60000);

  it.concurrent('keeps the history written by runners that overlap', () => fixture([
    { _id: 'slow', name: 'Slow', command: `${node} -e "setTimeout(() => {}, 4000)"` },
    { _id: 'fast', name: 'Fast', command: 'echo fast' },
  ], async ({ runner, rows }) => {
    const slow = runner('slow');
    // The slow runner has read the history before the fast one adds to it.
    while (!/Cron db path/.test(slow.output)) await new Promise((resolve) => setTimeout(resolve, 25));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await runner('fast').closed).toBe(0);
    expect(slow.exitCode).toBeNull();
    expect(await slow.closed).toBe(0);
    expect((await rows('job_id')).map((row) => row.job_id)).toEqual(['fast', 'slow']);
  }), 60000);

  it.concurrent('keeps scheduled history when the service applies retention', () => fixture([
    { _id: 'nightly', name: 'Nightly', command: 'echo nightly' },
    { _id: 'by-hand', name: 'By hand', command: 'echo by-hand' },
  ], async ({ service, runner, rows }) => {
    const web = await service();
    expect(await runner('nightly').closed).toBe(0);
    const response = await web.post('/runjob', { _id: 'by-hand' });
    expect(response.status, await response.text()).toBeLessThan(300);
    const deadline = Date.now() + 10000;
    while (!(await rows()).some((row) => row.job_id === 'by-hand') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await rows('job_id')).map((row) => row.job_id)).toEqual(['nightly', 'by-hand']);
  }), 60000);

  it.concurrent('starts a task that waits for two runners', () => fixture([
    { _id: 'first', name: 'First', command: `${node} -e "setTimeout(() => {}, 1500)"` },
    { _id: 'second', name: 'Second', command: `${node} -e "setTimeout(() => {}, 5000)"` },
    {
      _id: 'join', name: 'Join', command: 'echo join',
      dependencies: ['first', 'second'].map((jobId) => ({ jobId, condition: 'success', mode: 'after', validityMinutes: null })),
    },
  ], async ({ runner, rows }) => {
    expect(await Promise.all([runner('first').closed, runner('second').closed])).toEqual([0, 0]);
    expect((await rows()).filter((row) => row.job_id === 'join' && row.status === 'completed')).toHaveLength(1);
  }), 60000);

  // On its own, because it needs its four runners to end at the same moment.
  it('starts the dependent task once when its prerequisites end together', () => fixture([
    ...['first', 'second', 'third', 'fourth'].map((_id) => ({
      _id, name: _id, command: `${node} -e "setTimeout(() => {}, Math.max(0, ${Date.now() + 9000} - Date.now()))"`,
    })),
    {
      _id: 'join', name: 'Join', command: 'echo join',
      dependencies: ['first', 'second', 'third', 'fourth'].map((jobId) => ({ jobId, condition: 'success', mode: 'after', validityMinutes: 60 })),
    },
  ], async ({ runner, rows }) => {
    const runners = ['first', 'second', 'third', 'fourth'].map((jobId) => runner(jobId));
    const codes = await Promise.all(runners.map((child) => child.closed));
    expect(codes, runners.map((child) => child.output).join('\n')).toEqual([0, 0, 0, 0]);
    expect((await rows()).filter((row) => row.job_id === 'join' && row.status === 'completed')).toHaveLength(1);
  }), 60000);

  it.concurrent('records a trigger that found the database down', () => fixture([], async ({ cronEnvironment, dataDir, runner }) => {
    const file = path.join(dataDir, 'database.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), postgresPort: 1 }));
    cronEnvironment.DATABASE_CONNECT_RETRY_MS = '6000';
    const scheduled = runner('nightly');
    expect(await scheduled.closed).toBe(1);
    expect(scheduled.output).toContain('trying again in 500ms');
    const trigger = JSON.parse(fs.readFileSync(path.join(dataDir, 'scheduler-triggers', 'nightly.json'), 'utf8'));
    expect(trigger).toMatchObject({ status: 'rejected', code: 'ECONNREFUSED' });
    expect(fs.readFileSync(path.join(dataDir, 'logs', 'operations.jsonl'), 'utf8')).toContain('"errorCode":"ECONNREFUSED"');
  }), 60000);

  it.concurrent('runs the task once the database answers again', () => fixture([
    { _id: 'nightly', name: 'Nightly', command: 'echo nightly' },
  ], async ({ dataDir, runner, rows }) => {
    // A relay that opens late stands in for a server that is restarting.
    const relay = net.createServer((socket) => {
      const server = net.connect(connection.port, connection.host);
      socket.on('error', () => server.destroy()).pipe(server).on('error', () => socket.destroy()).pipe(socket);
    });
    await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const { port } = relay.address();
    await new Promise((resolve) => relay.close(resolve));
    const file = path.join(dataDir, 'database.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), postgresHost: '127.0.0.1', postgresPort: port }));
    const scheduled = runner('nightly');
    while (!scheduled.output.includes('trying again')) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => relay.listen(port, '127.0.0.1', resolve));
    try {
      expect(await scheduled.closed, scheduled.output).toBe(0);
      expect(await rows()).toEqual([{ job_id: 'nightly', trigger: 'scheduled', status: 'completed' }]);
    } finally {
      relay.close();
    }
  }), 60000);

  it.concurrent('gives the runner the database that only the service environment defines', () => fixture([
    { _id: 'nightly', name: 'Nightly', command: 'echo nightly' },
  ], async ({ service, runner, rows }) => {
    await service();
    const scheduled = runner('nightly');
    expect(await scheduled.closed, scheduled.output).toBe(0);
    expect(await rows()).toEqual([{ job_id: 'nightly', trigger: 'scheduled', status: 'completed' }]);
  }, { settings: 'environment' }), 60000);

  it.concurrent('explains on the dashboard why a triggered task did not start', () => fixture([
    { _id: 'broken', name: 'Broken', execution_mode: 'structured', structured_execution: { environment_id: 'missing' } },
  ], async ({ service, runner, dataDir }) => {
    const web = await service();
    expect((await web.pending()).html).toContain('no scheduler trigger recorded today');
    expect(await runner('broken').closed).toBe(1);
    const { html } = await web.pending();
    expect(html).toContain('Broken');
    expect(html).toMatch(/triggered at \d\d:\d\d but did not start/);
    const audit = fs.readFileSync(path.join(dataDir, 'logs', 'operations.jsonl'), 'utf8');
    expect(audit).toContain('"type":"scheduled_run"');
  }), 60000);
});
