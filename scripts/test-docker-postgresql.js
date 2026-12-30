'use strict';

const { execFileSync, spawnSync } = require('child_process');

function run(args) {
  return execFileSync('docker', args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'crontab-ui-test-password',
      POSTGRES_DATABASE: process.env.POSTGRES_DATABASE || 'crontab_ui_test',
      POSTGRES_USER: process.env.POSTGRES_USER || 'crontab_ui',
    },
  });
}

try {
  run([
    'compose',
    '-f', 'docker-compose.yml',
    '-f', 'docker-compose.postgresql.yml',
    'up', '-d', 'postgres',
  ]);
  const env = {
    ...process.env,
    POSTGRES_TEST_DOCKER: 'true',
  };
  const result = spawnSync(process.execPath, [
    'node_modules/vitest/vitest.mjs',
    'run',
    'tests/postgresql-integration.js',
    'tests/postgresql-scheduling.js',
    '--no-file-parallelism',
  ], { stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status || 1);
} finally {
  try {
    run([
      'compose',
      '-f', 'docker-compose.yml',
      '-f', 'docker-compose.postgresql.yml',
      'down',
      '-v',
      '--remove-orphans',
    ]);
  } catch (_error) {
    // The Docker cleanup failure is reported separately by the caller.
  }
}
