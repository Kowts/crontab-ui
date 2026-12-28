'use strict';

const { resolvedActiveDatabaseConfig } = require('../config/database');
const { SqliteDatastore } = require('./database');
const { PostgreSqlDatastore } = require('./postgresql-datastore');

function createDatastore({ dataDir, sqliteFile } = {}) {
  const config = resolvedActiveDatabaseConfig(dataDir);
  if (config.engine === 'postgresql') {
    return {
      engine: 'postgresql',
      datastore: new PostgreSqlDatastore({ config }),
    };
  }
  return {
    engine: 'sqlite',
    datastore: new SqliteDatastore({ filename: sqliteFile || config.sqlitePath }),
  };
}

module.exports = { createDatastore };
