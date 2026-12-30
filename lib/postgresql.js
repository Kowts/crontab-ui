'use strict';

let pg = null;

function loadPg() {
  if (pg) return pg;
  try {
    pg = require('pg');
  } catch (error) {
    throw Object.assign(new Error('PostgreSQL support is not installed'), {
      statusCode: 503,
      code: 'POSTGRESQL_DRIVER_MISSING',
      cause: error,
    });
  }
  return pg;
}

function sslOptions(config) {
  if (config.postgresSslMode === 'disable') return false;
  if (config.postgresSslMode === 'require') return { rejectUnauthorized: false };
  if (config.postgresSslMode === 'verify-full') return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

function createPostgreSqlPool(config) {
  const { Pool } = loadPg();
  const pool = new Pool({
    host: config.postgresHost,
    port: config.postgresPort,
    database: config.postgresDatabase,
    user: config.postgresUser,
    password: config.postgresPassword,
    ssl: sslOptions(config),
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    max: 10,
  });
  // The server closing an idle connection (a restart, a failover) is reported here. Without a
  // listener it would be an uncaught error and end the process; the next query reconnects.
  pool.on('error', (error) => console.error(`PostgreSQL idle connection lost: ${error.message}`));
  return pool;
}

async function testPostgreSqlConnection(config) {
  const pool = createPostgreSqlPool(config);
  try {
    const result = await pool.query(
      `SELECT current_database() AS database_name, current_schema() AS current_schema, version() AS server_version`
    );
    const row = result.rows[0] || {};
    return {
      ok: true,
      host: config.postgresHost,
      port: config.postgresPort,
      database: row.database_name || config.postgresDatabase,
      schema: config.postgresSchema,
      serverVersion: row.server_version || null,
    };
  } catch (error) {
    throw Object.assign(new Error('PostgreSQL connection test failed'), {
      statusCode: 502,
      code: 'POSTGRESQL_CONNECTION_FAILED',
      detail: String(error.message || error).slice(0, 500),
    });
  } finally {
    await pool.end().catch(() => {});
  }
}

module.exports = {
  loadPg,
  createPostgreSqlPool,
  testPostgreSqlConnection,
};
