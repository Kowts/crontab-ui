'use strict';

/* global describe, it, expect, beforeAll, afterAll */
const { execFileSync, spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const { schemaSql } = require('../lib/postgresql-migration');

const connectionUrl = process.env.POSTGRES_TEST_URL || '';
const dockerAvailable = process.env.POSTGRES_TEST_DOCKER === 'true';

function postgresAvailable() {
  if (dockerAvailable) return true;
  if (!connectionUrl) return false;
  try {
    execFileSync(process.platform === 'win32' ? 'psql.exe' : 'psql', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (_error) {
    return false;
  }
}

const available = postgresAvailable();

describe.skipIf(!available)('PostgreSQL integration', () => {
  let pool;

  beforeAll(async () => {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: connectionUrl || undefined,
      host: connectionUrl ? undefined : (process.env.POSTGRES_HOST || '127.0.0.1'),
      port: connectionUrl ? undefined : Number(process.env.POSTGRES_PORT || 5432),
      database: connectionUrl ? undefined : (process.env.POSTGRES_DATABASE || 'crontab_ui_test'),
      user: connectionUrl ? undefined : (process.env.POSTGRES_USER || 'postgres'),
      password: connectionUrl ? undefined : (process.env.POSTGRES_PASSWORD || 'postgres'),
      ssl: false,
    });
    await pool.query('SELECT 1');
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it('creates and queries the dedicated schema', async () => {
    const schema = 'crontab_ui_test';
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ${schema}.adapter_probe (id text primary key, value jsonb not null)`);
    await pool.query(`INSERT INTO ${schema}.adapter_probe (id, value) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET value=EXCLUDED.value`,
      ['probe', JSON.stringify({ process_code: 'PG-TEST-001' })]);
    const result = await pool.query(`SELECT value FROM ${schema}.adapter_probe WHERE id=$1`, ['probe']);
    expect(result.rows[0].value).toMatchObject({ process_code: 'PG-TEST-001' });
  });

  it('supports transactions and sequence adjustment', async () => {
    const schema = 'crontab_ui_test';
    await pool.query(`CREATE TABLE IF NOT EXISTS ${schema}.sequence_probe (id bigserial primary key, value text)`);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${schema}.sequence_probe (value) VALUES ($1)`, ['transaction']);
      await client.query('ROLLBACK');
      await client.query(`INSERT INTO ${schema}.sequence_probe (value) VALUES ($1)`, ['committed']);
      const result = await client.query(`SELECT COUNT(*)::int AS count FROM ${schema}.sequence_probe`);
      expect(result.rows[0].count).toBeGreaterThanOrEqual(1);
    } finally {
      client.release();
    }
  });

  it.each([
    ['completed', 'echo scheduled-postgresql', 0],
    ['failed', 'exit 7', 7],
  ])('persists a %s scheduled PostgreSQL task and its dependent in a fresh runner', async (status, command, exitCode) => {
    const schema = `runner_${randomUUID().replace(/-/g, '')}`;
    const dataDir = mkdtempSync(path.join(tmpdir(), 'cron-pg-runner-'));
    const client = await pool.connect();
    const { host, port, database, user, password } = client.connectionParameters;
    client.release();
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(schemaSql(schema));
      const job = { _id: 'postgres-scheduled', name: 'Scheduled PostgreSQL', command, schedule: '* * * * *' };
      const dependent = {
        _id: 'postgres-dependent',
        name: 'PostgreSQL dependent',
        command: `"${process.execPath}" -e "setTimeout(() => {}, 400)"`,
        schedule: '* * * * *',
        dependencies: [{ jobId: job._id, condition: exitCode === 0 ? 'success' : 'error', mode: 'after', validityMinutes: null }],
      };
      await pool.query(`INSERT INTO "${schema}".jobs (id, document, created_at) VALUES ($1, $2, $3), ($4, $5, $3)`,
        [job._id, job, Date.now(), dependent._id, dependent]);

      const runner = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'crontab-ui-runner.js'), job._id], {
        cwd: dataDir,
        env: {
          ...process.env,
          CRON_DB_PATH: dataDir,
          DATABASE_ENGINE: 'postgresql',
          POSTGRES_HOST: host,
          POSTGRES_PORT: String(port),
          POSTGRES_DATABASE: database,
          POSTGRES_USER: user,
          POSTGRES_PASSWORD: password ?? '',
          POSTGRES_SSL_MODE: 'disable',
          POSTGRES_SCHEMA: schema,
        },
        encoding: 'utf8',
        timeout: 8000,
      });
      expect(runner.error).toBeUndefined();
      expect(runner.status, runner.stderr).toBe(exitCode === 0 ? 0 : 1);
      const result = await pool.query(`
        SELECT job_id, trigger, status, exit_code, dependency_source_job_id
        FROM "${schema}".executions ORDER BY job_id
      `);
      expect(result.rows).toEqual([
        { job_id: dependent._id, trigger: 'dependency', status: 'completed', exit_code: 0, dependency_source_job_id: job._id },
        { job_id: job._id, trigger: 'scheduled', status, exit_code: exitCode, dependency_source_job_id: null },
      ]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
