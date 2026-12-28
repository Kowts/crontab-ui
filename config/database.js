'use strict';

const fs = require('fs');
const path = require('path');

const ENGINES = ['sqlite', 'postgresql'];
const SSL_MODES = ['disable', 'prefer', 'require', 'verify-full'];
const SCHEMA_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedPort(value, fallback = 5432) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw Object.assign(new Error('PostgreSQL port must be between 1 and 65535'), {
      statusCode: 422,
      code: 'DATABASE_CONFIG_INVALID',
    });
  }
  return parsed;
}

function configuredDatabaseConfig(dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  const defaultSqlitePath = path.join(dataDir, 'crontab.db');
  const engine = process.env.DATABASE_ENGINE || 'sqlite';
  if (!ENGINES.includes(engine)) {
    throw Object.assign(new Error('DATABASE_ENGINE must be sqlite or postgresql'), {
      statusCode: 422,
      code: 'DATABASE_ENGINE_INVALID',
    });
  }
  if (engine === 'postgresql'
    && (!process.env.POSTGRES_HOST || !process.env.POSTGRES_DATABASE || !process.env.POSTGRES_USER)) {
    throw Object.assign(new Error('PostgreSQL host, database and user are required'), {
      statusCode: 422,
      code: 'DATABASE_CONFIG_INVALID',
    });
  }
  return {
    engine,
    sqlitePath: path.resolve(process.env.SQLITE_DATABASE_PATH || defaultSqlitePath),
    postgresHost: process.env.POSTGRES_HOST || '',
    postgresPort: boundedPort(process.env.POSTGRES_PORT),
    postgresDatabase: process.env.POSTGRES_DATABASE || '',
    postgresUser: process.env.POSTGRES_USER || '',
    postgresPassword: process.env.POSTGRES_PASSWORD || '',
    postgresSslMode: process.env.POSTGRES_SSL_MODE || 'prefer',
    postgresSchema: process.env.POSTGRES_SCHEMA || 'crontab_ui',
  };
}

function resolvedActiveDatabaseConfig(dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  if (process.env.DATABASE_ENGINE) return configuredDatabaseConfig(dataDir);
  const saved = readSavedDatabaseConfig(dataDir);
  return saved || configuredDatabaseConfig(dataDir);
}

function normaliseDatabaseConfig(input, dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  if (!isPlainObject(input)) {
    throw Object.assign(new Error('Database configuration must be an object'), {
      statusCode: 422,
      code: 'DATABASE_CONFIG_INVALID',
    });
  }
  const engine = input.engine === undefined ? 'sqlite' : input.engine;
  if (!ENGINES.includes(engine)) {
    throw Object.assign(new Error('Database engine must be sqlite or postgresql'), {
      statusCode: 422,
      code: 'DATABASE_ENGINE_INVALID',
    });
  }
  const sqlitePath = input.sqlitePath === undefined || input.sqlitePath === ''
    ? path.join(dataDir, 'crontab.db')
    : input.sqlitePath;
  if (typeof sqlitePath !== 'string' || !sqlitePath.trim() || /[\r\n\0]/.test(sqlitePath)) {
    throw Object.assign(new Error('SQLite database path is invalid'), {
      statusCode: 422,
      code: 'DATABASE_CONFIG_INVALID',
    });
  }
  const postgresHost = input.postgresHost === undefined ? '' : String(input.postgresHost).trim();
  const postgresDatabase = input.postgresDatabase === undefined ? '' : String(input.postgresDatabase).trim();
  const postgresUser = input.postgresUser === undefined ? '' : String(input.postgresUser).trim();
  const postgresPassword = input.postgresPassword === undefined ? '' : String(input.postgresPassword);
  const postgresSslMode = input.postgresSslMode === undefined ? 'prefer' : input.postgresSslMode;
  const postgresSchema = input.postgresSchema === undefined ? 'crontab_ui' : String(input.postgresSchema).trim();

  if (engine === 'postgresql') {
    if (!postgresHost) throw Object.assign(new Error('PostgreSQL host is required'), { statusCode: 422, code: 'DATABASE_CONFIG_INVALID' });
    if (!postgresDatabase) throw Object.assign(new Error('PostgreSQL database name is required'), { statusCode: 422, code: 'DATABASE_CONFIG_INVALID' });
    if (!postgresUser) throw Object.assign(new Error('PostgreSQL user is required'), { statusCode: 422, code: 'DATABASE_CONFIG_INVALID' });
  }
  if (!SSL_MODES.includes(postgresSslMode)) {
    throw Object.assign(new Error('PostgreSQL SSL mode is invalid'), { statusCode: 422, code: 'DATABASE_CONFIG_INVALID' });
  }
  if (!SCHEMA_PATTERN.test(postgresSchema)) {
    throw Object.assign(new Error('PostgreSQL schema must start with a letter and contain only lowercase letters, digits and underscores'), {
      statusCode: 422,
      code: 'DATABASE_SCHEMA_INVALID',
    });
  }
  return {
    engine,
    sqlitePath: path.resolve(sqlitePath),
    postgresHost,
    postgresPort: boundedPort(input.postgresPort),
    postgresDatabase,
    postgresUser,
    postgresPassword,
    postgresSslMode,
    postgresSchema,
  };
}

function publicDatabaseConfig(config) {
  return {
    engine: config.engine,
    sqlitePath: config.sqlitePath,
    postgresHost: config.postgresHost,
    postgresPort: config.postgresPort,
    postgresDatabase: config.postgresDatabase,
    postgresUser: config.postgresUser,
    postgresPasswordSet: Boolean(config.postgresPassword),
    postgresSslMode: config.postgresSslMode,
    postgresSchema: config.postgresSchema,
  };
}

function databaseConfigFile(dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  return path.join(dataDir, 'database.json');
}

function readSavedDatabaseConfig(dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  const file = databaseConfigFile(dataDir);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normaliseDatabaseConfig(parsed, dataDir);
  } catch (error) {
    throw Object.assign(new Error(`Saved database configuration is invalid: ${error.message}`), {
      statusCode: 422,
      code: 'DATABASE_CONFIG_INVALID',
    });
  }
}

function writeSavedDatabaseConfig(config, dataDir = process.env.CRON_DB_PATH || path.join(__dirname, '..', 'crontabs')) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = databaseConfigFile(dataDir);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
  try { fs.chmodSync(file, 0o600); } catch (_error) { /* not owner */ }
  return file;
}

module.exports = {
  ENGINES,
  SSL_MODES,
  SCHEMA_PATTERN,
  configuredDatabaseConfig,
  resolvedActiveDatabaseConfig,
  normaliseDatabaseConfig,
  publicDatabaseConfig,
  databaseConfigFile,
  readSavedDatabaseConfig,
  writeSavedDatabaseConfig,
};
