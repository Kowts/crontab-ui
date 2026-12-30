'use strict';

const { createApp, startServer } = require('./app');
const crontab = require('./crontab');
const { validateProductionPrivileges } = require('./config/privileges');
const { validateFilePermissions } = require('./config/file-permissions');
const { startWatchdog } = require('./lib/alerting');
const { writeRunnerEnvironment } = require('./config/runner-environment');
function activeDatabaseEngine() {
  const { resolvedActiveDatabaseConfig } = require('./config/database');
  return resolvedActiveDatabaseConfig(crontab.db_folder).engine;
}

// Rejeita configurações inseguras antes de expôr o serviço.
validateProductionPrivileges({ nodeEnv: process.env.NODE_ENV });
validateFilePermissions({
  nodeEnv: process.env.NODE_ENV,
  dbFolder: crontab.db_folder,
  logFolder: crontab.log_folder,
  dbFile: activeDatabaseEngine() === 'postgresql'
    ? null
    : crontab.crontab_db_file,
});

let nativeDispatcher = null;

function startApplication() {
  try {
    writeRunnerEnvironment(crontab.db_folder);
  } catch (error) {
    crontab.audit({ type: 'runner_environment', status: 'failed', error: error.message });
    console.error(`Scheduled runs will not receive the service settings: ${error.message}`);
  }
  crontab.recoverManualRuns();
  const application = createApp();
  const server = startServer(application);
  startWatchdog({ health: application.locals.health, audit: crontab.audit });
  const stopMailDelivery = crontab.startMailDelivery();

  function shutdown(signal) {
    console.log(`Received ${signal}; stopping crontab-ui`);
    stopMailDelivery();
    let serverClosed = false;
    let manualRunsStopped = false;
    let scheduledRunsStopped = !nativeDispatcher;
    const exitWhenReady = () => {
      if (serverClosed && manualRunsStopped && scheduledRunsStopped) process.exit(0);
    };
    if (nativeDispatcher) nativeDispatcher.close(() => {
      scheduledRunsStopped = true;
      exitWhenReady();
    });
    crontab.shutdownManualRuns(() => {
      manualRunsStopped = true;
      exitWhenReady();
    });
    server.close(() => {
      serverClosed = true;
      exitWhenReady();
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

function bootstrap() {
  let initialisation = null;
  if (typeof crontab.initialiseDatabase === 'function') initialisation = crontab.initialiseDatabase();
  if (initialisation && typeof initialisation.then === 'function') {
    initialisation.then(startAfterInitialisation).catch((error) => {
      console.error(`Database refused to start: ${error.message}`);
      process.exit(1);
    });
  } else {
    startAfterInitialisation();
  }
}

async function startAfterInitialisation() {
  if (process.env.ENABLE_NATIVE_DISPATCH === 'true') {
    try {
      nativeDispatcher = await require('./lib/native-dispatch').startNativeDispatcher(crontab);
      startApplication();
    } catch (error) {
      console.error('Native dispatcher refused to start:', error.message);
      process.exit(1);
    }
  } else {
    startApplication();
  }
}

bootstrap();
