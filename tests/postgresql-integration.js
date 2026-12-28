'use strict';

/* global describe, it, expect, beforeAll, afterAll */
const { execFileSync } = require('child_process');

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
});
