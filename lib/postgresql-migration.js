'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const { createPostgreSqlPool } = require('./postgresql');

function quoteIdent(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function quoteQualified(schema, table) {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function normaliseSchema(schema) {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(schema || '')) {
    throw Object.assign(new Error('Invalid PostgreSQL schema'), {
      statusCode: 422,
      code: 'POSTGRESQL_SCHEMA_INVALID',
    });
  }
  return schema;
}

const schemaSql = (schema) => `
CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)};

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'schema_migrations')} (
  version TEXT PRIMARY KEY,
  applied_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'jobs')} (
  id TEXT PRIMARY KEY,
  document JSONB NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'manual_runs')} (
  operation_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  completed_at BIGINT,
  result JSONB
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'executions')} (
  id BIGSERIAL PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  job_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  actor TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  signal TEXT,
  duration_ms INTEGER,
  termination_reason TEXT,
  output_exceeded BOOLEAN NOT NULL DEFAULT FALSE,
  started_at BIGINT NOT NULL,
  completed_at BIGINT NOT NULL,
  runtime_metadata JSONB,
  run_parameters JSONB,
  dependency_origin TEXT,
  dependency_reason JSONB,
  dependency_source_job_id TEXT,
  forced_note TEXT,
  process_code TEXT
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'job_alerts')} (
  job_id TEXT PRIMARY KEY,
  last_alert_at BIGINT NOT NULL,
  alerted_at_failures INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'sessions')} (
  id TEXT PRIMARY KEY,
  "user" TEXT NOT NULL,
  issued_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'users')} (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  updated_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_login_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_${schema}_users_username
  ON ${quoteQualified(schema, 'users')} (lower(username));

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'execution_targets')} (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  capabilities_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  agent_version TEXT,
  last_seen_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

INSERT INTO ${quoteQualified(schema, 'execution_targets')}
  (id,code,name,type,enabled,capabilities_json,health_status,created_at,updated_at)
VALUES
  ('container-local','container-local','Contentor local','container',true,'{}'::jsonb,'unknown',EXTRACT(EPOCH FROM now())::bigint*1000,EXTRACT(EPOCH FROM now())::bigint*1000),
  ('ubuntu-local','ubuntu-local','Executor Ubuntu','local_agent',true,'{}'::jsonb,'unavailable',EXTRACT(EPOCH FROM now())::bigint*1000,EXTRACT(EPOCH FROM now())::bigint*1000),
  ('native-local','native-local','Executor nativo','native_local',true,'{}'::jsonb,'unknown',EXTRACT(EPOCH FROM now())::bigint*1000,EXTRACT(EPOCH FROM now())::bigint*1000)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'execution_environments')} (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  runtime_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  executable_path TEXT NOT NULL,
  default_working_directory TEXT,
  description TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  validation_status TEXT NOT NULL DEFAULT 'pending',
  runtime_version TEXT,
  validated_at BIGINT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ${quoteQualified(schema, 'environment_validation_history')} (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT,
  runtime_version TEXT,
  validated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_${schema}_executions_job_started
  ON ${quoteQualified(schema, 'executions')} (job_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_${schema}_executions_completed
  ON ${quoteQualified(schema, 'executions')} (completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_${schema}_jobs_created
  ON ${quoteQualified(schema, 'jobs')} (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_${schema}_executions_process_code
  ON ${quoteQualified(schema, 'executions')} (process_code);
`;

function readSqliteRows(fileName, table) {
  if (!fs.existsSync(fileName)) return [];
  const sqlite = new Database(fileName, { readonly: true, fileMustExist: true });
  try {
    const tableExists = sqlite.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(table);
    if (!tableExists) return [];
    return sqlite.prepare(`SELECT * FROM ${table}`).all();
  } finally {
    sqlite.close();
  }
}

async function upsertRows(client, schema, table, rows, conflictColumn, mapRow) {
  let copied = 0;
  let skipped = 0;
  for (const row of rows) {
    const mapped = mapRow(row);
    if (!mapped) {
      skipped += 1;
      continue;
    }
    const columns = Object.keys(mapped);
    const values = Object.values(mapped);
    const placeholders = values.map((_, index) => `$${index + 1}`).join(', ');
    const updates = columns
      .filter((column) => column !== conflictColumn)
      .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`)
      .join(', ');
    const sql = `
      INSERT INTO ${quoteQualified(schema, table)} (${columns.map(quoteIdent).join(', ')})
      VALUES (${placeholders})
      ON CONFLICT (${quoteIdent(conflictColumn)})
      ${updates ? `DO UPDATE SET ${updates}` : 'DO NOTHING'}
    `;
    await client.query(sql, values);
    copied += 1;
  }
  return { copied, skipped };
}

async function migrateSqliteToPostgreSql({ sqliteFile, config }) {
  const schema = normaliseSchema(config.postgresSchema);
  if (!fs.existsSync(sqliteFile)) {
    throw Object.assign(new Error('SQLite source database does not exist'), {
      statusCode: 404,
      code: 'SQLITE_SOURCE_MISSING',
    });
  }
  const pool = createPostgreSqlPool(config);
  const counts = {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(schemaSql(schema));

    const jobs = readSqliteRows(sqliteFile, 'jobs');
    counts.jobs = await upsertRows(client, schema, 'jobs', jobs, 'id', (row) => ({
      id: row.id,
      document: JSON.parse(row.document),
      created_at: Number(row.created_at),
    }));

    const manualRuns = readSqliteRows(sqliteFile, 'manual_runs');
    counts.manual_runs = await upsertRows(client, schema, 'manual_runs', manualRuns, 'operation_id', (row) => ({
      operation_id: row.operation_id,
      job_id: row.job_id,
      actor: row.actor,
      status: row.status,
      started_at: Number(row.started_at),
      completed_at: row.completed_at === null ? null : Number(row.completed_at),
      result: row.result ? JSON.parse(row.result) : null,
    }));

    const executions = readSqliteRows(sqliteFile, 'executions');
    counts.executions = await upsertRows(client, schema, 'executions', executions, 'operation_id', (row) => ({
      operation_id: row.operation_id,
      job_id: row.job_id,
      trigger: row.trigger,
      actor: row.actor,
      status: row.status,
      exit_code: row.exit_code,
      signal: row.signal,
      duration_ms: row.duration_ms,
      termination_reason: row.termination_reason,
      output_exceeded: row.output_exceeded === 1,
      started_at: Number(row.started_at),
      completed_at: Number(row.completed_at),
      runtime_metadata: row.runtime_metadata ? JSON.parse(row.runtime_metadata) : null,
      run_parameters: row.run_parameters ? JSON.parse(row.run_parameters) : null,
      dependency_origin: row.dependency_origin || null,
      dependency_reason: row.dependency_reason ? JSON.parse(row.dependency_reason) : null,
      dependency_source_job_id: row.dependency_source_job_id || null,
      forced_note: row.forced_note || null,
      process_code: row.process_code || null,
    }));

    const jobAlerts = readSqliteRows(sqliteFile, 'job_alerts');
    counts.job_alerts = await upsertRows(client, schema, 'job_alerts', jobAlerts, 'job_id', (row) => ({
      job_id: row.job_id,
      last_alert_at: Number(row.last_alert_at),
      alerted_at_failures: Number(row.alerted_at_failures),
    }));

    const sessions = readSqliteRows(sqliteFile, 'sessions');
    counts.sessions = await upsertRows(client, schema, 'sessions', sessions, 'id', (row) => ({
      id: row.id,
      user: row.user,
      issued_at: Number(row.issued_at),
      expires_at: Number(row.expires_at),
      revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
    }));

    const users = readSqliteRows(sqliteFile, 'users');
    counts.users = await upsertRows(client, schema, 'users', users, 'id', (row) => ({
      id: row.id,
      username: row.username,
      password_hash: row.password_hash,
      role: row.role,
      is_active: row.is_active === 1,
      revision: Number(row.revision),
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      last_login_at: row.last_login_at === null ? null : Number(row.last_login_at),
    }));

    const targets = readSqliteRows(sqliteFile, 'execution_targets');
    counts.execution_targets = await upsertRows(client, schema, 'execution_targets', targets, 'id', (row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      enabled: row.enabled === 1,
      capabilities_json: JSON.parse(row.capabilities_json || '{}'),
      health_status: row.health_status,
      agent_version: row.agent_version,
      last_seen_at: row.last_seen_at === null ? null : Number(row.last_seen_at),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    }));

    const environments = readSqliteRows(sqliteFile, 'execution_environments');
    counts.execution_environments = await upsertRows(client, schema, 'execution_environments', environments, 'id', (row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      runtime_type: row.runtime_type,
      target_id: row.target_id,
      executable_path: row.executable_path,
      default_working_directory: row.default_working_directory,
      description: row.description,
      enabled: row.enabled === 1,
      validation_status: row.validation_status,
      runtime_version: row.runtime_version,
      validated_at: row.validated_at === null ? null : Number(row.validated_at),
      revision: Number(row.revision),
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    }));

    const validations = readSqliteRows(sqliteFile, 'environment_validation_history');
    counts.environment_validation_history = await upsertRows(
      client, schema, 'environment_validation_history', validations, 'id',
      (row) => ({
        id: row.id,
        environment_id: row.environment_id,
        actor: row.actor,
        status: row.status,
        message: row.message,
        runtime_version: row.runtime_version,
        validated_at: Number(row.validated_at),
      })
    );

    const migrations = readSqliteRows(sqliteFile, 'schema_migrations');
    counts.schema_migrations = await upsertRows(client, schema, 'schema_migrations', migrations, 'version', (row) => ({
      version: row.version,
      applied_at: Number(row.applied_at),
    }));

    await client.query(
      `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${quoteQualified(schema, 'executions')}), 1), true)`,
      [`${schema}.executions`]
    );

    await client.query('COMMIT');
    return { ok: true, schema, counts };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw Object.assign(new Error(`PostgreSQL migration failed: ${error.message}`), {
      statusCode: 502,
      code: 'POSTGRESQL_MIGRATION_FAILED',
    });
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

module.exports = {
  migrateSqliteToPostgreSql,
  schemaSql,
};
