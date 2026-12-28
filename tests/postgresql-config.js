'use strict';

/* global describe, it, expect, afterAll */
const fs = require('fs');
const os = require('os');
const path = require('path');
const supertest = require('supertest');

const testDbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-postgresql-config-'));
process.env.CRON_DB_PATH = testDbPath;
process.env.CRON_PATH = testDbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.NODE_ENV = 'test';
process.env.AUTH_PROVIDER = 'env';
process.env.CSRF_SECRET = 'postgresql-config-test-secret';
delete process.env.BASIC_AUTH_USERS_JSON;
delete process.env.BASIC_AUTH_USER;
delete process.env.BASIC_AUTH_PWD;

const {
  normaliseDatabaseConfig,
  publicDatabaseConfig,
  writeSavedDatabaseConfig,
  readSavedDatabaseConfig,
  configuredDatabaseConfig,
  resolvedActiveDatabaseConfig,
} = require('../config/database');
const { createApp } = require('../app');
const app = createApp();
const { schemaSql } = require('../lib/postgresql-migration');
const crontab = require('../crontab');

describe('PostgreSQL database configuration', () => {
  it('defaults to SQLite and accepts a valid PostgreSQL configuration', () => {
    expect(normaliseDatabaseConfig({}, testDbPath)).toMatchObject({ engine: 'sqlite', postgresPort: 5432 });
    expect(normaliseDatabaseConfig({
      engine: 'postgresql',
      postgresHost: 'db.internal',
      postgresPort: 5432,
      postgresDatabase: 'automation',
      postgresUser: 'crontab_ui',
      postgresPassword: 'secret',
      postgresSslMode: 'require',
      postgresSchema: 'crontab_ui',
    }, testDbPath)).toMatchObject({
      engine: 'postgresql',
      postgresHost: 'db.internal',
      postgresSchema: 'crontab_ui',
      postgresPassword: 'secret',
    });
  });

  it('rejects invalid engine, port, schema and required PostgreSQL fields', () => {
    expect(() => normaliseDatabaseConfig({ engine: 'mysql' }, testDbPath)).toThrow();
    expect(() => normaliseDatabaseConfig({
      engine: 'postgresql', postgresHost: '', postgresDatabase: '', postgresUser: '',
    }, testDbPath)).toThrow();
    expect(() => normaliseDatabaseConfig({
      engine: 'postgresql', postgresHost: 'db', postgresPort: 70000,
      postgresDatabase: 'automation', postgresUser: 'app',
    }, testDbPath)).toThrow();
    expect(() => normaliseDatabaseConfig({
      engine: 'postgresql', postgresHost: 'db', postgresDatabase: 'automation',
      postgresUser: 'app', postgresSchema: 'wrong-schema-name! ',
    }, testDbPath)).toThrow();
  });

  it('rejects invalid environment configuration and corrupt saved configuration', () => {
    const savedEngine = process.env.DATABASE_ENGINE;
    const savedHost = process.env.POSTGRES_HOST;
    const savedDatabase = process.env.POSTGRES_DATABASE;
    const savedUser = process.env.POSTGRES_USER;
    try {
      process.env.DATABASE_ENGINE = 'mysql';
      expect(() => configuredDatabaseConfig(testDbPath)).toThrow(expect.objectContaining({
        code: 'DATABASE_ENGINE_INVALID',
      }));

      delete process.env.DATABASE_ENGINE;
      fs.writeFileSync(path.join(testDbPath, 'database.json'), '{invalid-json', { mode: 0o600 });
      expect(() => resolvedActiveDatabaseConfig(testDbPath)).toThrow(expect.objectContaining({
        code: 'DATABASE_CONFIG_INVALID',
      }));
    } finally {
      fs.rmSync(path.join(testDbPath, 'database.json'), { force: true });
      if (savedEngine === undefined) delete process.env.DATABASE_ENGINE;
      else process.env.DATABASE_ENGINE = savedEngine;
      if (savedHost === undefined) delete process.env.POSTGRES_HOST;
      else process.env.POSTGRES_HOST = savedHost;
      if (savedDatabase === undefined) delete process.env.POSTGRES_DATABASE;
      else process.env.POSTGRES_DATABASE = savedDatabase;
      if (savedUser === undefined) delete process.env.POSTGRES_USER;
      else process.env.POSTGRES_USER = savedUser;
    }
  });

  it('keeps passwords out of public configuration and persists pending settings', () => {
    const config = normaliseDatabaseConfig({
      engine: 'postgresql',
      postgresHost: 'db.internal',
      postgresPort: 5432,
      postgresDatabase: 'automation',
      postgresUser: 'crontab_ui',
      postgresPassword: 'never-return-this',
      postgresSslMode: 'require',
      postgresSchema: 'crontab_ui',
    }, testDbPath);
    const publicConfig = publicDatabaseConfig(config);
    expect(publicConfig).not.toHaveProperty('postgresPassword');
    expect(publicConfig.postgresPasswordSet).toBe(true);

    writeSavedDatabaseConfig(config, testDbPath);
    expect(readSavedDatabaseConfig(testDbPath).postgresPassword).toBe('never-return-this');
  });

  it('exposes active and pending configuration without the password', async () => {
    fs.rmSync(path.join(testDbPath, 'database.json'), { force: true });
    const client = supertest(app);
    const response = await client.get('/api/settings/database').expect(200);
    expect(response.body.active.engine).toBe('sqlite');
    expect(response.body.active).not.toHaveProperty('postgresPassword');
  });

  it('renders the database settings page for an administrator view', async () => {
    const client = supertest(app);
    const response = await client.get('/database-settings').expect(200);
    expect(response.text).toContain('database-engine');
    expect(response.text).toContain('database-test');
  });

  it('creates a dedicated PostgreSQL schema with required tables', () => {
    const sql = schemaSql('crontab_ui');
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS "crontab_ui"');
    expect(sql).toContain('"crontab_ui"."jobs"');
    expect(sql).toContain('"crontab_ui"."executions"');
    expect(sql).toContain('"crontab_ui"."users"');
    expect(sql).toContain('process_code TEXT');
  });
});

afterAll(() => {
  crontab.close_db();
  fs.rmSync(testDbPath, { recursive: true, force: true });
});
