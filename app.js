'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const os = require('os');
const mime = require('mime-types');
const dayjs = require('dayjs');
const relativeTime = require('dayjs/plugin/relativeTime');
const busboy = require('connect-busboy');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const crontab = require('./crontab');
const restore = require('./restore');
const packageJson = require('./package.json');
const { base_url: baseUrl, routes } = require('./routes');
const setupAuth = require('./middleware/auth');
const { authenticatedUsers, getAuthProvider } = require('./middleware/auth');
const { configuredRoles, requireRole, roleForRequest, validateRoleAssignments, ROLE_LEVEL } = require('./middleware/authorization');
const csrfProtection = require('./middleware/csrf');
const errorHandler = require('./middleware/error');
const {
  validateBackupParam,
  validateIdParam,
  validateEnvironmentPayload,
  validateImportMetadata,
} = require('./middleware/validate');
const { getProfile, listProfileIds, validateAllProfiles, validateProfileId } = require('./config/mail-profiles');
const { normaliseMailing } = require('./config/alert-policy');
const { requireBoundedNumber, useCommandTimeoutMs } = require('./config/limits');
const { assertRunParametersSupported, validateStructuredTask } = require('./config/structured-tasks');
const { probeExecutionEnvironment } = require('./lib/structured-execution');
const { LocalAgentClient } = require('./lib/agent-client');
const { hashPassword } = require('./config/passwords');
const { normaliseUsername, validatePassword, validateUserRole } = require('./config/users');
const { sendTestMessage } = require('./config/mail-probe');
const { validateProductionTransport } = require('./config/transport');
const { canAccessJob, requireJobAccess, requireSaveAccess, canManageTasks, canExecuteTasks } = require('./middleware/job-authorization');
const { dictionaries, localeFromRequest, normalizeLocale, translate } = require('./config/i18n');
const { configuredCronUser, schedulerHeartbeatFile } = require('./scheduler');
const { schedulerHealth } = require('./lib/scheduler-health');
const { addDays, calendarWeek, dateKey, weekStart } = require('./lib/calendar');
const {
  validateEnvironmentPayload: validateExecutionEnvironmentPayload,
  validateEnvironmentFilters,
} = require('./config/execution-environments');
const { normaliseDependencies } = require('./config/dependencies');
const { requireProcessCode } = require('./config/process-code');
const {
  resolvedActiveDatabaseConfig,
  normaliseDatabaseConfig,
  publicDatabaseConfig,
  readSavedDatabaseConfig,
  writeSavedDatabaseConfig,
} = require('./config/database');
const { testPostgreSqlConnection } = require('./lib/postgresql');
const { migrateSqliteToPostgreSql } = require('./lib/postgresql-migration');

dayjs.extend(relativeTime);

const runParameterRulesScript = `(function () {\nvar module = { exports: {} };\n${
  fs.readFileSync(require.resolve('./config/run-parameters'), 'utf8')
}\nwindow.CrontabRunParameterRules = module.exports;\n})();\n`;

function createApp({ setCrontab = crontab.set_crontab, probeMailProfile = sendTestMessage, readInstalledCrontab = crontab.get_installed_crontab } = {}) {
const app = express();
app.locals.baseURL = baseUrl;
app.set('host', process.env.HOST || '127.0.0.1');
app.set('port', process.env.PORT || 8000);

const credentials = {
  key: process.env.SSL_KEY ? fs.readFileSync(process.env.SSL_KEY) : '',
  cert: process.env.SSL_CERT ? fs.readFileSync(process.env.SSL_CERT) : '',
};
if ((credentials.key && !credentials.cert) || (credentials.cert && !credentials.key)) {
  throw new Error('Please provide both SSL_KEY and SSL_CERT');
}
const startHttpsServer = credentials.key && credentials.cert;
app.locals.tlsCredentials = startHttpsServer ? credentials : null;
const trustedProxy = process.env.TRUSTED_PROXY;
const allowHttp = process.env.ALLOW_HTTP === 'true';
validateProductionTransport({
  nodeEnv: process.env.NODE_ENV,
  nativeTls: startHttpsServer,
  trustedProxy,
  insecureBypass: process.env.ALLOW_INSECURE_NO_AUTH === 'true',
  allowHttp: process.env.ALLOW_HTTP,
});
if (trustedProxy) app.set('trust proxy', trustedProxy);

const isLoopback = ['127.0.0.1', '::1', 'localhost'].includes(app.get('host'));

// Sign-in throttling is a security limit, so a mistyped value must stop the service rather than
// be silently replaced by a weaker one.
function boundedEnvironmentNumber(name, fallback, minimum, maximum) {
  const configured = requireBoundedNumber(name, minimum, maximum);
  return configured === undefined ? fallback : configured;
}

function currentSchedulerHealth() {
  const cronPath = process.env.CRON_PATH || path.join(crontab.db_folder, 'crontab-staging');
  const cronFile = path.join(cronPath, configuredCronUser());
  const stateFile = crontab.scheduler_reload_state_file(cronFile);
  const external = process.env.SCHEDULER_MODE === 'external';
  return schedulerHealth({
    inDocker: process.env.CRON_IN_DOCKER === 'true',
    heartbeat: external ? {
      maxAgeMs: 20000,
      read: () => {
        try {
          return Math.max(0, Date.now() - fs.statSync(schedulerHeartbeatFile(cronFile)).mtimeMs);
        } catch (_error) {
          return null;
        }
      },
    } : null,
    readReloadState: () => {
      try {
        return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      } catch (error) {
        return error.code === 'ENOENT' ? null : { error: error.message };
      }
    },
  });
}

app.get(`${baseUrl}/healthz`, (req, res) => {
  const address = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return res.sendStatus(404);
  return res.json({ status: 'ok' });
});
app.get(`${baseUrl}/diagnostics`, (req, res) => {
  const address = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  const health = currentSchedulerHealth();
  const auditHealth = crontab.auditHealth();
  const agentTarget = crontab.listExecutionTargets().find((target) => target.id === 'ubuntu-local');
  return res.json({
    status: health.running === false || !auditHealth.ok ? 'degraded' : 'ok',
    web: { status: 'ok' },
    version: packageJson.version,
    commit: process.env.GIT_COMMIT || 'unknown',
    image: process.env.IMAGE_VERSION || 'unknown',
    hostname: app.get('host'),
    pid: process.pid,
    timestamp: new Date().toISOString(),
    scheduler: { ...health, lastTriggeredAt: crontab.lastSchedulerTriggerAt() },
    agent: {
      required: false,
      status: agentTarget?.healthStatus || 'unavailable',
      version: agentTarget?.agentVersion || null,
      lastSeenAt: agentTarget?.lastSeenAt || null,
    },
    mail: { queued: crontab.pendingMailCount() },
    audit: auditHealth,
  });
});
app.locals.health = () => ({ scheduler: currentSchedulerHealth(), audit: crontab.auditHealth() });
app.use((req, res, next) => {
  if (process.env.NODE_ENV === 'production' && !allowHttp && !req.secure) {
    return res.status(426).json({ message: 'HTTPS is required' });
  }
  return next();
});
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader('X-Request-ID', req.requestId);
  const startedAt = Date.now();
  res.once('finish', () => {
    // Authentication and authorization failures occur before route middleware.
    if ([401, 403].includes(res.statusCode)) {
      crontab.audit({
        type: 'http_request',
        operationId: req.requestId,
        requestId: req.requestId,
        operation: 'access_denied',
        actor: req.auth?.user || null,
        sourceIp: req.ip,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        outcome: 'denied',
        durationMs: Date.now() - startedAt,
      });
    }
  });
  next();
});
const authProvider = getAuthProvider();
const environmentUsers = authProvider === 'env' ? authenticatedUsers() : null;
const userStore = authProvider === 'sqlite' ? crontab.users : null;
const authEnabled = authProvider === 'sqlite' || Boolean(environmentUsers);
app.locals.authEnabled = authEnabled;
app.locals.authProvider = authProvider;
app.locals.userStore = userStore;
if (authProvider === 'sqlite' && userStore.countActiveAdministrators() < 1) {
  throw new Error('AUTH_PROVIDER=sqlite requires at least one active administrator; run the user migration or recovery CLI');
}
if (authProvider === 'env' && authEnabled) validateRoleAssignments(environmentUsers, configuredRoles());
if (process.env.NODE_ENV === 'production' && !process.env.CSRF_SECRET) {
  throw new Error('CSRF_SECRET is required in production');
}
if (process.env.NODE_ENV === 'production' && process.env.CSRF_SECRET.length < 32) {
  throw new Error('CSRF_SECRET must be at least 32 characters in production');
}
if (process.env.AUTH_SESSION_SECRET && process.env.AUTH_SESSION_SECRET.length < 32) {
  throw new Error('AUTH_SESSION_SECRET must be at least 32 characters');
}
if (!authEnabled && !isLoopback && process.env.ALLOW_INSECURE_NO_AUTH !== 'true') {
  throw new Error('BASIC_AUTH_USER and BASIC_AUTH_PWD are required when HOST is not loopback');
}
// A profile that cannot be delivered must fail the deployment, not the first task that selects it.
validateAllProfiles();

// Security headers: all browser assets are served locally, including third-party libraries.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      upgradeInsecureRequests: allowHttp ? null : [],
    },
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  originAgentCluster: false,
  strictTransportSecurity: process.env.NODE_ENV !== 'production' || allowHttp ? false : undefined,
}));

function serializeForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: true, limit: '32kb' }));
// body-parser 2.x leaves req.body undefined for a request with no body or no recognised content
// type, where earlier versions set it to an empty object. Every handler below reads req.body
// directly, so a plain GET would otherwise raise a TypeError before reaching its own validation.
// Normalising once here keeps that assumption true for all routes, including future ones.
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  return next();
});
app.use(busboy({ limits: { files: 1, fileSize: 1024 * 1024, fields: 10 } }));
app.use(csrfProtection);
app.use((req, res, next) => {
  const locale = localeFromRequest(req);
  res.locals.locale = locale;
  res.locals.t = (key, values) => translate(locale, key, values);
  next();
});

// The public root also serves its own css, js, images and fonts subdirectories.
app.use(baseUrl, express.static(path.join(__dirname, 'public')));
app.use(`${baseUrl}/vendor/cronstrue`, express.static(path.join(__dirname, 'node_modules', 'cronstrue', 'dist')));
// The browser uses the same run parameter rules as the server, so the run form previews and
// validates exactly what the server will compose. The CommonJS module is wrapped once here.
app.get(`${baseUrl}/vendor/run-parameter-rules.js`, (_req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-cache').send(runParameterRulesScript);
});

// Static assets are cacheable and do not consume the quota reserved for application operations.
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
}));

// Failed sign-in attempts need a tighter quota than normal application traffic.
// A successful sign-in resets the source-IP counter so a legitimate user is not
// penalised by earlier typing mistakes.
const loginRateLimitWindowMs = boundedEnvironmentNumber('LOGIN_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000, 60_000, 24 * 60 * 60 * 1000);
const loginRateLimitMax = boundedEnvironmentNumber('LOGIN_RATE_LIMIT_MAX', 10, 1, 1000);
const loginRateLimitMinutes = Math.ceil(loginRateLimitWindowMs / 60_000);
const loginRateLimitStore = new rateLimit.MemoryStore();
const loginRateLimitKey = (req) => rateLimit.ipKeyGenerator(req.ip);

app.use(routes.login, (req, res, next) => {
  res.locals.loginRateLimitMinutes = loginRateLimitMinutes;
  next();
}, rateLimit({
  windowMs: loginRateLimitWindowMs,
  max: loginRateLimitMax,
  store: loginRateLimitStore,
  keyGenerator: loginRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method !== 'POST',
  handler: (req, res) => {
    const message = res.locals.t
      ? res.locals.t('loginRateLimited', { minutes: loginRateLimitMinutes })
      : `Too many sign-in attempts. Try again in ${loginRateLimitMinutes} minutes.`;
    if (String(req.get('Accept') || '').includes('text/html')) {
      return res.status(429).render('login', { csrfToken: req.csrfToken || '', error: message, returnTo: baseUrl || '/' });
    }
    return res.status(429).json({ message });
  },
}));

// Authentication is installed after static assets and CSRF protection so the
// sign-in page can load its local styling and safely submit credentials.
setupAuth(app, {
  baseUrl,
  sessions: crontab.sessions,
  userStore,
  audit: (event) => crontab.audit(event),
  resetLoginRateLimit: (req) => loginRateLimitStore.resetKey(loginRateLimitKey(req)),
});

// Scheduled runs are recorded by other processes. This makes them visible to the routes below.
app.use((_req, _res, next) => crontab.withCurrentState(() => next()));

// --- Routes ---

function commandFingerprint(command) {
  return typeof command === 'string'
    ? crypto.createHash('sha256').update(command).digest('hex')
    : undefined;
}

function auditOperation(operation, resource = () => ({})) {
  return (req, res, next) => {
    const startedAt = Date.now();
    res.once('finish', () => {
      const details = resource(req);
      crontab.audit({
        type: 'http_operation',
        operationId: req.requestId,
        requestId: req.requestId,
        operation,
        actor: req.auth?.user || (app.locals.authEnabled ? null : 'local'),
        role: req.auth?.user ? roleForRequest(req) : null,
        sourceIp: req.ip,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        outcome: res.statusCode < 400 ? 'completed' : 'failed',
        durationMs: Date.now() - startedAt,
        ...details,
      });
    });
    next();
  };
}

function visibleJobs(req, callback) {
  crontab.crontabs((docs) => {
    docs = docs.filter((job) => canAccessJob(req, job, 'read'));
    docs = docs.map((job) => ({
      ...job,
      permissions: {
        execute: canAccessJob(req, job, 'execute'),
        write: canAccessJob(req, job, 'write'),
      },
    }));
    const jobIds = docs.map((job) => job._id);
    const latestExecutions = new Map(crontab.getLatestExecutions().map((execution) => [execution.jobId, execution]));
    const activeRuns = crontab.listActiveRuns(jobIds);
    docs = docs.map((job) => ({
      ...job,
      lastRun: activeRuns[job._id] || latestExecutions.get(job._id) || null,
    }));
    docs = docs.map((job) => ({
      ...job,
      dependencyState: crontab.getDependencyState(job),
      dependencies: (job.dependencies || []).map((dependency) => {
        const prerequisite = docs.find((item) => item._id === dependency.jobId);
        return { ...dependency, name: prerequisite?.name || prerequisite?._id || dependency.jobId };
      }),
    }));
    callback(docs);
  });
}

function operationsDashboard(docs, isAdmin) {
  const jobNames = new Map(docs.map((job) => [job._id, job.name || job._id]));
  const jobProcessCodes = new Map(docs.map((job) => [job._id, job.process_code || null]));
  const failureCounts = crontab.countConsecutiveFailuresByJob(docs.map((job) => job._id));
  const executionDashboard = crontab.getExecutionDashboard(
    docs.map((job) => job._id), Date.now() - (24 * 60 * 60 * 1000), 8,
  );
  const upcoming = docs
    .filter((job) => !job.stopped)
    .map((job) => ({
      id: job._id,
      name: job.name || job._id,
      processCode: job.process_code || null,
      nextRun: crontab.getNextScheduledRun(job),
    }))
    .filter((job) => job.nextRun)
    .sort((left, right) => left.nextRun.localeCompare(right.nextRun))
    .slice(0, 5);
  const attention = docs
    .map((job) => ({
      id: job._id,
      name: job.name || job._id,
      processCode: job.process_code || null,
      stopped: job.stopped,
      blockedReason: job.dependencyState?.blocked ? job.dependencyState.reason : null,
      lastRun: job.lastRun ? {
        status: job.lastRun.status,
        completedAt: job.lastRun.completedAt,
        dependencyReason: job.lastRun.dependencyReason,
      } : null,
      consecutiveFailures: failureCounts[job._id] || 0,
    }))
    .filter((job) => {
      if (job.lastRun && ['running', 'pending'].includes(job.lastRun.status)) return false;
      return (job.lastRun && job.lastRun.status !== 'completed')
        || job.consecutiveFailures > 0
        || (!job.lastRun && !job.stopped);
    })
    .sort((left, right) => {
      const byFailures = right.consecutiveFailures - left.consecutiveFailures;
      if (byFailures) return byFailures;
      return (right.lastRun?.completedAt || 0) - (left.lastRun?.completedAt || 0);
    })
    .slice(0, 5);
  const targets = crontab.listExecutionTargets();
  const agentTarget = targets.find((target) => target.id === 'ubuntu-local');
  const environments = isAdmin ? crontab.listExecutionEnvironments({ limit: 100 }) : [];
  return {
    updatedAt: Date.now(),
    tasks: {
      total: docs.length,
      active: docs.filter((job) => !job.stopped).length,
      stopped: docs.filter((job) => job.stopped).length,
    },
    executions: {
      ...executionDashboard,
      recent: executionDashboard.recent.map((execution) => ({
        jobId: execution.jobId,
        processCode: execution.processCode || jobProcessCodes.get(execution.jobId) || null,
        jobName: jobNames.get(execution.jobId) || execution.jobId,
        trigger: execution.trigger,
        status: execution.status,
        durationMs: execution.durationMs,
        completedAt: execution.completedAt,
      })),
    },
    upcoming,
    attention,
    scheduler: currentSchedulerHealth(),
    environments: isAdmin ? {
      total: environments.length,
      valid: environments.filter((environment) => environment.validationStatus === 'valid').length,
      enabled: environments.filter((environment) => environment.enabled).length,
      unavailable: environments.filter((environment) =>
        ['invalid', 'unavailable'].includes(environment.validationStatus)).length,
    } : null,
    agent: agentTarget ? { status: agentTarget.healthStatus, version: agentTarget.agentVersion } : null,
  };
}

// Tells apart the reasons for an overdue task: the scheduler never called it, or it did and the
// task did not start. Only the error code is shown; the message is in the audit log.
function schedulerTriggerState(job, dayStart) {
  const trigger = crontab.getSchedulerTrigger(job._id);
  if (!trigger || trigger.triggeredAt < dayStart) {
    return { key: job.saved === false ? 'dashboardTriggerUnpublished' : 'dashboardTriggerMissing' };
  }
  return {
    key: trigger.status === 'rejected' ? 'dashboardTriggerRejected' : 'dashboardTriggerUnknown',
    triggeredAt: trigger.triggeredAt,
    code: trigger.code || 'NO_RESULT',
  };
}

function dashboardPendingPage(docs, requestedPage) {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const jobIds = docs.map((job) => job._id);
  const started = crontab.listLatestStartedExecutionsAfter(jobIds, dayStart);
  const attempts = crontab.listLatestExecutionAttemptsAfter(jobIds, dayStart);
  const missing = docs
    .filter((job) => !started[job._id] && !(
      ['running', 'pending'].includes(job.lastRun?.status) && job.lastRun.startedAt >= dayStart
    ))
    .map((job) => {
      const schedule = crontab.getScheduledDayState(job, now);
      if (!schedule) return null;
      const latestAttempt = attempts[job._id];
      return {
        id: job._id,
        name: job.name || job._id,
        processCode: job.process_code || null,
        canRun: Boolean(job.permissions?.execute),
        blockedReason: (job.dependencyState?.blocked ? job.dependencyState.reason : null)
          || (latestAttempt?.status === 'blocked' ? latestAttempt.dependencyReason : null),
        trigger: schedule.overdue ? schedulerTriggerState(job, dayStart) : null,
        ...schedule,
      };
    })
    .filter(Boolean)
    .sort((left, right) => Number(right.overdue) - Number(left.overdue)
      || left.scheduledAt.localeCompare(right.scheduledAt) || left.id.localeCompare(right.id));
  const pageSize = 8;
  const pageCount = Math.max(1, Math.ceil(missing.length / pageSize));
  const number = typeof requestedPage === 'string' && /^\d+$/.test(requestedPage) ? Number(requestedPage) : 1;
  const page = Math.min(pageCount, Math.max(1, number));
  const offset = (page - 1) * pageSize;
  return { page, pageCount, offset, total: missing.length, items: missing.slice(offset, offset + pageSize) };
}

function taskPageContext(req, res, docs, currentPage) {
  const currentRole = app.locals.authEnabled ? roleForRequest(req) : 'admin';
  const isAdmin = currentRole === 'admin';
  return {
    routes: serializeForHtml(routes),
    crontabs: serializeForHtml(docs),
    backups: isAdmin ? crontab.get_backup_names() : [],
    env: serializeForHtml(isAdmin ? crontab.get_env() : ''),
    currentRole,
    authProvider: app.locals.authProvider,
    currentPage,
    canManageTasks: canManageTasks(req),
    canExecuteTasks: canExecuteTasks(req),
    dayjs,
    messages: serializeForHtml(dictionaries[res.locals.locale]),
    mailProfileIds: listProfileIds(),
    csrfToken: req.csrfToken || '',
  };
}

app.get(routes.root, requireRole('viewer'), (req, res) => {
  visibleJobs(req, (docs) => {
    const currentRole = app.locals.authEnabled ? roleForRequest(req) : 'admin';
    const context = taskPageContext(req, res, docs, 'dashboard');
    context.dashboard = serializeForHtml(operationsDashboard(docs, currentRole === 'admin'));
    context.pending = dashboardPendingPage(docs, req.query.pendingPage);
    res.render('dashboard', context);
  });
});

app.get(routes.dashboard_pending, requireRole('viewer'), (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  visibleJobs(req, (docs) => {
    const pending = dashboardPendingPage(docs, req.query.pendingPage);
    const executableIds = new Set(pending.items.filter((item) => item.canRun).map((item) => item.id));
    const jobs = docs.filter((job) => executableIds.has(job._id)).map((job) => ({
      _id: job._id,
      name: job.name,
      execution_mode: job.execution_mode,
      structured_execution: job.structured_execution,
      dependencyState: job.dependencyState,
      lastRun: job.lastRun,
    }));
    res.render('dashboard-pending', { pending, dayjs, dashboardUrl: routes.root, tasksUrl: routes.tasks_ui }, (error, html) => {
      if (error) return next(error);
      return res.json({ page: pending.page, html, jobs });
    });
  });
});

app.get(routes.tasks_ui, requireRole('viewer'), (req, res) => {
  visibleJobs(req, (docs) => res.render('index', taskPageContext(req, res, docs, 'tasks')));
});

app.get(routes.database_settings_ui, requireRole('admin'), (req, res) => {
  return res.render('database-settings', {
    routes: serializeForHtml(routes),
    backups: crontab.get_backup_names(),
    currentRole: 'admin',
    authProvider: app.locals.authProvider,
    currentPage: 'database',
    authEnabled: app.locals.authEnabled,
    csrfToken: req.csrfToken || '',
    locale: res.locals.locale,
    messages: serializeForHtml(dictionaries[res.locals.locale]),
  });
});

app.get(routes.calendar_ui, requireRole('viewer'), (req, res) => {
  const start = weekStart(req.query.date);
  if (!start) return res.status(400).send('Invalid calendar date');
  return visibleJobs(req, (docs) => {
    const context = taskPageContext(req, res, [], 'calendar');
    context.calendar = calendarWeek(docs, start);
    context.previousWeek = dateKey(addDays(start, -7));
    context.nextWeek = dateKey(addDays(start, 7));
    context.today = dateKey(new Date());
    context.dateKey = dateKey;
    res.render('calendar', context);
  });
});

app.get(routes.execution_environments_ui, requireRole('admin'), (req, res) => {
  return res.render('execution-environments', {
    routes: serializeForHtml(routes),
    currentRole: 'admin',
    authProvider: app.locals.authProvider,
    currentPage: 'environments',
    backups: crontab.get_backup_names(),
    authEnabled: app.locals.authEnabled,
    csrfToken: req.csrfToken || '',
    locale: res.locals.locale,
    messages: serializeForHtml(dictionaries[res.locals.locale]),
  });
});

function requireSqliteUserProvider(res) {
  if (app.locals.authProvider === 'sqlite') return true;
  res.status(409).json({ message: 'User management requires AUTH_PROVIDER=sqlite. Migrate environment accounts first.' });
  return false;
}

function effectiveUserPermissions(role) {
  const operatorEnabled = process.env.ALLOW_OPERATOR_TASK_EXECUTION === 'true';
  return {
    viewOwnedTasks: ['viewer', 'executor', 'operator', 'admin'].includes(role),
    viewAllTasks: role === 'admin',
    executeOwnedTasks: role === 'executor' || role === 'admin' || (role === 'operator' && operatorEnabled),
    manageOwnedTasks: role === 'admin' || (role === 'operator' && operatorEnabled),
    manageUsers: role === 'admin',
    manageEnvironments: role === 'admin',
  };
}

function serializeUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    active: user.active,
    revision: user.revision,
    created_by: user.createdBy,
    created_at: user.createdAt,
    updated_at: user.updatedAt,
    last_login_at: user.lastLoginAt,
    effective_permissions: effectiveUserPermissions(user.role),
  };
}

function validUserId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value || '');
}

app.get(routes.users_ui, requireRole('admin'), (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  return res.render('users', {
    routes: serializeForHtml(routes),
    currentRole: 'admin',
    authProvider: app.locals.authProvider,
    currentPage: 'users',
    backups: crontab.get_backup_names(),
    authEnabled: app.locals.authEnabled,
    csrfToken: req.csrfToken || '',
    locale: res.locals.locale,
    messages: serializeForHtml(dictionaries[res.locals.locale]),
  });
});

app.get(routes.users, requireRole('admin'), (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 100) : '';
  const roleFilter = req.query.role;
  const activeFilter = req.query.active;
  const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
  const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if ((roleFilter !== undefined && !['viewer', 'executor', 'operator', 'admin'].includes(roleFilter))
    || (activeFilter !== undefined && !['true', 'false'].includes(activeFilter))
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !Number.isSafeInteger(offset) || offset < 0) {
    return res.status(400).json({ message: 'Invalid user filters' });
  }
  let users = crontab.users.list();
  if (query) users = users.filter((user) => user.username.toLowerCase().includes(query) || user.role.includes(query));
  if (roleFilter) users = users.filter((user) => user.role === roleFilter);
  if (activeFilter !== undefined) users = users.filter((user) => user.active === (activeFilter === 'true'));
  const total = users.length;
  return res.json({ items: users.slice(offset, offset + limit).map(serializeUser), total, limit, offset });
});

app.post(routes.users, requireRole('admin'), auditOperation('create_user', (req) => ({
  username: typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : null,
  role: typeof req.body.role === 'string' ? req.body.role : null,
})), async (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  if (!req.body || Object.keys(req.body).some((key) => !['username', 'password', 'role'].includes(key))) {
    return res.status(400).json({ message: 'Invalid user payload' });
  }
  try {
    const username = normaliseUsername(req.body.username);
    const password = validatePassword(req.body.password);
    const role = validateUserRole(req.body.role);
    const passwordHash = await hashPassword(password);
    const user = crontab.users.create({
      id: crypto.randomUUID(), username, passwordHash, role, active: true,
      actor: req.auth?.user || 'local', now: Date.now(),
    });
    await crontab.flushDatabaseWrites();
    return res.status(201).json(serializeUser(user));
  } catch (error) {
    const status = error.statusCode || (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 422);
    return res.status(status).json({ message: error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'Username already exists' : error.message });
  }
});

app.get(`${routes.users}/:id`, requireRole('admin'), (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  if (!validUserId(req.params.id)) return res.status(400).json({ message: 'Invalid user id' });
  const user = crontab.users.get(req.params.id);
  if (!user) return res.status(404).json({ message: 'User not found' });
  return res.json(serializeUser(user));
});

app.patch(`${routes.users}/:id`, requireRole('admin'), auditOperation('update_user', (req) => ({
  userId: req.params.id,
  role: typeof req.body.role === 'string' ? req.body.role : null,
  active: typeof req.body.active === 'boolean' ? req.body.active : null,
})), async (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  if (!validUserId(req.params.id) || !Number.isSafeInteger(req.body.revision) || req.body.revision < 1
    || Object.keys(req.body).some((key) => !['revision', 'role', 'active'].includes(key))
    || !['role', 'active'].some((key) => Object.hasOwn(req.body, key))) {
    return res.status(400).json({ message: 'Invalid user update' });
  }
  const changes = {};
  try {
    if (Object.hasOwn(req.body, 'role')) changes.role = validateUserRole(req.body.role);
    if (Object.hasOwn(req.body, 'active')) {
      if (typeof req.body.active !== 'boolean') return res.status(422).json({ message: 'Invalid account state' });
      changes.active = req.body.active;
    }
    const previousUser = crontab.users.get(req.params.id);
    const currentSessionRevoked = Boolean(previousUser && req.auth?.user === previousUser.username
      && ((Object.hasOwn(changes, 'role') && changes.role !== previousUser.role)
        || (Object.hasOwn(changes, 'active') && changes.active !== previousUser.active)));
    const user = crontab.users.update(req.params.id, req.body.revision, changes, req.auth?.user || 'local');
    if (!user) return res.status(409).json({ message: 'User revision is stale or the account no longer exists' });
    await crontab.flushDatabaseWrites();
    return res.json({ ...serializeUser(user), current_session_revoked: currentSessionRevoked });
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message });
  }
});

app.post(`${routes.users}/:id/reset-password`, requireRole('admin'), auditOperation('reset_user_password', (req) => ({
  userId: req.params.id,
})), async (req, res) => {
  if (!requireSqliteUserProvider(res)) return;
  if (!validUserId(req.params.id) || Object.keys(req.body).some((key) => !['revision', 'password'].includes(key))
    || !Number.isSafeInteger(req.body.revision) || req.body.revision < 1) {
    return res.status(400).json({ message: 'Invalid password reset request' });
  }
  try {
    const password = validatePassword(req.body.password);
    const passwordHash = await hashPassword(password);
    const previousUser = crontab.users.get(req.params.id);
    const user = crontab.users.update(req.params.id, req.body.revision, { passwordHash }, req.auth?.user || 'local');
    if (!user) return res.status(409).json({ message: 'User revision is stale or the account no longer exists' });
    await crontab.flushDatabaseWrites();
    return res.json({ ...serializeUser(user), current_session_revoked: previousUser?.username === req.auth?.user });
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message });
  }
});

for (const [action, active] of [['activate', true], ['deactivate', false]]) {
  app.post(`${routes.users}/:id/${action}`, requireRole('admin'), auditOperation(`${action}_user`, (req) => ({ userId: req.params.id })), async (req, res) => {
    if (!requireSqliteUserProvider(res)) return;
    if (!validUserId(req.params.id) || !Number.isSafeInteger(req.body.revision) || req.body.revision < 1
      || Object.keys(req.body).some((key) => key !== 'revision')) {
      return res.status(400).json({ message: 'Invalid user state change' });
    }
    try {
      const previousUser = crontab.users.get(req.params.id);
      const user = crontab.users.update(req.params.id, req.body.revision, { active }, req.auth?.user || 'local');
      if (!user) return res.status(409).json({ message: 'User revision is stale or the account no longer exists' });
      await crontab.flushDatabaseWrites();
      return res.json({
        ...serializeUser(user),
        current_session_revoked: previousUser?.username === req.auth?.user && previousUser.active !== user.active,
      });
    } catch (error) {
      return res.status(error.statusCode || 422).json({ message: error.message });
    }
  });
}

app.get(routes.database_settings, requireRole('admin'), (req, res) => {
  try {
    const active = resolvedActiveDatabaseConfig(crontab.db_folder);
    const saved = readSavedDatabaseConfig(crontab.db_folder);
    return res.json({
      active: publicDatabaseConfig(active),
      pending: saved ? publicDatabaseConfig(saved) : null,
      restartRequired: Boolean(saved) && JSON.stringify(publicDatabaseConfig(active)) !== JSON.stringify(publicDatabaseConfig(saved)),
    });
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message, code: error.code });
  }
});

app.post(`${routes.database_settings}/test`, requireRole('admin'), auditOperation('test_database_connection', () => ({ type: 'postgresql' })), (req, res) => {
  let config;
  try {
    config = normaliseDatabaseConfig(req.body, crontab.db_folder);
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message, code: error.code });
  }
  if (config.engine !== 'postgresql') {
    return res.json({ ok: true, engine: 'sqlite', database: config.sqlitePath });
  }
  testPostgreSqlConnection(config).then((result) => {
    res.json(result);
  }).catch((error) => {
    res.status(error.statusCode || 502).json({ ok: false, message: error.message, code: error.code, detail: error.detail });
  });
});

app.post(`${routes.database_settings}/save`, requireRole('admin'), auditOperation('save_database_config', () => ({ type: 'database' })), (req, res) => {
  let config;
  try {
    const payload = { ...req.body };
    if (!payload.postgresPassword) {
      const saved = readSavedDatabaseConfig(crontab.db_folder);
      const active = resolvedActiveDatabaseConfig(crontab.db_folder);
      payload.postgresPassword = saved?.postgresPassword || active.postgresPassword || '';
    }
    config = normaliseDatabaseConfig(payload, crontab.db_folder);
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message, code: error.code });
  }
  const saveAndRespond = () => {
    try {
      writeSavedDatabaseConfig(config, crontab.db_folder);
      return res.status(202).json({
        ok: true,
        pending: publicDatabaseConfig(config),
        active: publicDatabaseConfig(resolvedActiveDatabaseConfig(crontab.db_folder)),
        restartRequired: true,
      });
    } catch (error) {
      return res.status(error.statusCode || 500).json({ message: error.message, code: error.code });
    }
  };
  if (config.engine === 'sqlite') return saveAndRespond();
  testPostgreSqlConnection(config).then(saveAndRespond).catch((error) => {
    res.status(error.statusCode || 502).json({ ok: false, message: error.message, code: error.code, detail: error.detail });
  });
});

app.post(`${routes.database_settings}/migrate`, requireRole('admin'), auditOperation('migrate_database', () => ({ type: 'postgresql' })), (req, res) => {
  let config;
  try {
    config = normaliseDatabaseConfig(req.body, crontab.db_folder);
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message, code: error.code });
  }
  if (config.engine !== 'postgresql') {
    return res.status(422).json({ message: 'PostgreSQL must be selected for migration', code: 'DATABASE_ENGINE_INVALID' });
  }
  testPostgreSqlConnection(config).then(async (connection) => {
    try {
      const migration = await migrateSqliteToPostgreSql({
        sqliteFile: crontab.crontab_db_file,
        config,
      });
      return res.status(202).json({
        ok: true,
        message: 'SQLite data migrated to PostgreSQL.',
        connection,
        migrated: true,
        schema: migration.schema,
        counts: migration.counts,
      });
    } catch (error) {
      return res.status(error.statusCode || 502).json({
        ok: false,
        message: error.message,
        code: error.code,
      });
    }
  }).catch((error) => {
    res.status(error.statusCode || 502).json({ ok: false, message: error.message, code: error.code, detail: error.detail });
  });
});

app.post(routes.locale, requireRole('viewer'), (req, res) => {
  if (!['en', 'pt'].includes(req.body.locale)) return res.status(400).json({ message: 'Invalid locale' });
  res.cookie('crontab_ui_locale', normalizeLocale(req.body.locale), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && !allowHttp,
    path: baseUrl || '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  return res.status(204).end();
});

app.post(routes.save, requireRole('operator'), requireSaveAccess, auditOperation('save_job', (req) => ({
  jobId: typeof req.body._id === 'string' ? req.body._id : null,
  commandSha256: commandFingerprint(req.body.command),
  executionMode: req.body.execution_mode === 'structured' ? 'structured' : 'command',
  processCode: typeof req.body.process_code === 'string' ? req.body.process_code.trim() || null : null,
})), (req, res) => {
  const { name, command, schedule } = req.body;
  const executionMode = req.body.execution_mode === undefined ? 'command' : req.body.execution_mode;
  let mailing = req.body.mailing === undefined ? {} : req.body.mailing;
  let dependencies = req.body.dependencies === undefined ? [] : req.body.dependencies;
  let processCode = req.body.process_code === undefined ? null : req.body.process_code;
  let structuredExecution = null;
  if (typeof mailing === 'string') {
    try {
      mailing = JSON.parse(mailing);
    } catch (_error) {
      return res.status(400).json({ message: 'Invalid job payload' });
    }
  }
  if (typeof dependencies === 'string') {
    try {
      dependencies = JSON.parse(dependencies);
    } catch (_error) {
      return res.status(400).json({ message: 'Invalid dependency payload' });
    }
  }
  // URL-encoded browser form data represents the creation sentinel as "-1".
  const isCreate = req.body._id === -1 || req.body._id === '-1';
  const isUpdate = typeof req.body._id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(req.body._id);
  if (!isCreate && !isUpdate) {
    return res.status(400).json({ message: 'Invalid job id' });
  }
  if (!['command', 'structured'].includes(executionMode)) {
    return res.status(400).json({ message: 'Invalid execution mode' });
  }
  if (typeof name !== 'string' || name.length > 128 || /[\r\n]/.test(name)
    || (executionMode === 'command' && (typeof command !== 'string' || !command.trim() || command.length > 2000 || /[\r\n]/.test(command)))
    || (executionMode === 'structured' && command !== undefined)
    || typeof schedule !== 'string' || schedule.length > 128 || /[\r\n]/.test(schedule)
    || typeof mailing !== 'object' || mailing === null) {
    return res.status(400).json({ message: 'Invalid job payload' });
  }
  if (executionMode === 'structured') {
    try {
      structuredExecution = validateStructuredTask(req.body.structured_execution, useCommandTimeoutMs());
    } catch (error) {
      return res.status(error.statusCode || 422).json(structuredErrorBody(error));
    }
    const environment = crontab.getExecutionEnvironment(structuredExecution.environment_id);
    if (!environment) {
      return res.status(422).json({ message: 'Execution environment does not exist' });
    }
    try {
      assertRunParametersSupported(structuredExecution, environment.targetId);
    } catch (error) {
      return res.status(error.statusCode).json(structuredErrorBody(error));
    }
  }
  // The accepted fields, the bounds and the stored shape all come from one place, so a task can
  // never be saved with a notification setting the run path would not honour.
  try {
    mailing = normaliseMailing(mailing);
  } catch (_error) {
    return res.status(400).json({ message: 'Invalid job payload' });
  }
  try {
    dependencies = normaliseDependencies(dependencies);
  } catch (error) {
    return res.status(error.statusCode || 422).json({ message: error.message, code: error.code });
  }
  try {
    processCode = requireProcessCode(processCode);
  } catch (error) {
    return res.status(error.statusCode || 422).json({
      message: error.message,
      code: error.code,
      ...(error.jobId && { jobId: error.jobId }),
    });
  }
  try {
    if (schedule !== '@reboot') require('cron-parser').CronExpressionParser.parse(schedule);
    if (mailing.profileId) {
      getProfile(mailing.profileId);
    }
  } catch (_error) {
    return res.status(400).json({ message: 'Invalid cron schedule or mail profile' });
  }
  if (isCreate) {
    const owner = req.auth?.user || 'local';
    crontab.create_new(name, executionMode === 'command' ? command : undefined, schedule, req.body.logging, mailing, { owner, createdBy: owner }, (err) => {
      if (err) return res.status(err.statusCode || 500).json({ message: err.message || 'Unable to save job', code: err.code });
      return res.end();
    }, structuredExecution, dependencies, processCode);
  } else {
    const updatePayload = {
      ...req.body,
      command: executionMode === 'command' ? command : undefined,
      execution_mode: executionMode,
      structured_execution: structuredExecution,
      mailing,
      dependencies,
      process_code: processCode,
    };
    crontab.update(req.body._id, updatePayload, (err) => {
      if (err) return res.status(err.statusCode || 500).json({ message: err.message || 'Unable to save job', code: err.code });
      return res.end();
    });
  }
});

app.post(routes.stop, requireRole('operator'), validateIdParam, requireJobAccess('write'), auditOperation('stop_job', (req) => ({ jobId: req.body._id })), (req, res) => {
  crontab.status(req.body._id, true, (err) => {
    if (err) return res.status(500).json({ message: 'Unable to stop job' });
    return res.json({ id: req.body._id, stopped: true });
  });
});

app.post(routes.start, requireRole('operator'), validateIdParam, requireJobAccess('write'), auditOperation('start_job', (req) => ({ jobId: req.body._id })), (req, res) => {
  crontab.status(req.body._id, false, (err) => {
    if (err) return res.status(500).json({ message: 'Unable to start job' });
    return res.json({ id: req.body._id, stopped: false });
  });
});

app.post(routes.remove, requireRole('operator'), validateIdParam, requireJobAccess('write'), auditOperation('remove_job', (req) => ({ jobId: req.body._id })), (req, res) => {
  crontab.remove(req.body._id, (err) => {
    if (err) return res.status(500).json({ message: 'Unable to remove job' });
    return res.end();
  });
});

app.post(routes.cleanup_logs, requireRole('operator'), validateIdParam, (req, res, next) => {
  if (typeof req.body._id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(req.body._id)) {
    return res.status(400).json({ message: 'Invalid id parameter' });
  }
  return next();
}, requireJobAccess('write'), auditOperation('cleanup_task_logs', (req) => ({ jobId: req.body._id })), (req, res, next) => {
  try {
    return res.json({ id: req.body._id, deleted: crontab.clear_logs(req.body._id) });
  } catch (error) {
    return next(error);
  }
});

function runParameterRefusal(message, statusCode, code, details = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...details });
}

// Server-side checks for the active run parameters: the minimum role of each one and an explicit
// confirmation, by name, of exactly the active parameters that require it.
function authorizeRunParameters(req, confirmed) {
  return (resolved) => {
    const role = roleForRequest(req);
    const forbidden = resolved.active.find((parameter) => !role || ROLE_LEVEL[role] < ROLE_LEVEL[parameter.min_role]);
    if (forbidden) {
      throw runParameterRefusal(`Parameter ${forbidden.name} requires the ${forbidden.min_role} role`, 403,
        'RUN_PARAMETER_FORBIDDEN', { parameter: forbidden.name });
    }
    const required = resolved.active.filter((parameter) => parameter.confirm).map((parameter) => parameter.name);
    const given = new Set(confirmed);
    const missing = required.filter((name) => !given.has(name));
    if (missing.length || given.size !== required.length) {
      throw runParameterRefusal('Confirm the destructive parameters before running the task', 409,
        'RUN_PARAMETER_CONFIRMATION_REQUIRED', { parameters: required });
    }
  };
}

app.post(routes.run, requireRole('executor'), validateIdParam, requireJobAccess('execute'), auditOperation('request_run_job', (req) => ({ jobId: req.body._id })), (req, res) => {
  const confirmed = req.body.confirmed === undefined ? [] : req.body.confirmed;
  const force = req.body.force === true;
  const forcedNote = typeof req.body.forcedNote === 'string' ? req.body.forcedNote : '';
  if (req.body.force !== undefined && typeof req.body.force !== 'boolean') {
    return res.status(400).json({ message: 'Invalid forced execution value' });
  }
  if (force && (!forcedNote.trim() || forcedNote.trim().length > 500)) {
    return res.status(422).json({ message: 'A forced execution requires a note of 1 to 500 characters', code: 'FORCED_NOTE_REQUIRED' });
  }
  if (!Array.isArray(confirmed) || confirmed.length > 20
    || confirmed.some((name) => typeof name !== 'string' || name.length > 32)) {
    return res.status(400).json({ message: 'Invalid parameter confirmation' });
  }
  return crontab.startManualRun(req.body._id, {
    requestId: req.requestId,
    actor: req.auth?.user || (app.locals.authEnabled ? null : 'local'),
    sourceIp: req.ip,
  }, (err, result) => {
    if (err) {
      const body = { message: err.message || 'Job execution failed' };
      if (err.code) body.code = err.code;
      if (err.parameter) body.parameter = err.parameter;
      if (err.parameters) body.parameters = err.parameters;
      return res.status(err.statusCode || 500).json(body);
    }
    return res.status(202).json(result);
  }, {
    parameters: req.body.parameters,
    authorizeParameters: authorizeRunParameters(req, confirmed),
    force,
    forcedNote,
  });
});

app.get(routes.run_status, requireRole('viewer'), (req, res) => {
  const operationId = String(req.query.operationId || '');
  const run = crontab.getManualRun(operationId);
  if (!run) return res.status(404).json({ message: 'Execution not found' });
  return crontab.get_crontab(run.jobId, (error, job) => {
    if (error) return res.status(500).json({ message: 'Unable to read the task' });
    if (!job || !canAccessJob(req, job, 'read')) return res.status(403).json({ message: 'Not authorized for this job' });
    return res.json({ ...run, jobName: job.name || job._id });
  });
});

function structuredErrorBody(error) {
  const body = { message: error.message };
  if (error.code) body.code = error.code;
  if (error.parameter) body.parameter = error.parameter;
  return body;
}

function executionEnvironmentActor(req) {
  return req.auth?.user || (app.locals.authEnabled ? null : 'local');
}

function auditExecutionEnvironment(operation) {
  return (req, res, next) => {
    res.once('finish', () => crontab.audit({
      type: 'execution_environment',
      operationId: req.requestId,
      requestId: req.requestId,
      operation,
      environmentId: req.params.id || req.executionEnvironmentId || null,
      actor: executionEnvironmentActor(req),
      sourceIp: req.ip,
      status: res.statusCode,
      outcome: res.statusCode < 400 ? 'completed' : 'failed',
    }));
    next();
  };
}

function serializeExecutionEnvironment(environment) {
  return {
    id: environment.id,
    code: environment.code,
    name: environment.name,
    runtime_type: environment.runtimeType,
    target_id: environment.targetId,
    target: environment.target,
    executable_path: environment.executablePath,
    default_working_directory: environment.defaultWorkingDirectory,
    description: environment.description,
    enabled: environment.enabled,
    validation_status: environment.validationStatus,
    runtime_version: environment.runtimeVersion,
    validated_at: environment.validatedAt,
    revision: environment.revision,
    created_by: environment.createdBy,
    updated_by: environment.updatedBy,
    created_at: environment.createdAt,
    updated_at: environment.updatedAt,
  };
}

function environmentError(res, error) {
  const status = error.statusCode || (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500);
  return res.status(status).json({ message: status >= 500 ? 'Unable to process execution environment' : error.message });
}

app.get(routes.execution_targets, requireRole('viewer'), (req, res) => {
  try {
    return res.json(crontab.listExecutionTargets().map((target) => ({
      id: target.id,
      code: target.code,
      name: target.name,
      type: target.type,
      enabled: target.enabled,
      capabilities: target.capabilities,
      health_status: target.healthStatus,
      agent_version: target.agentVersion,
      last_seen_at: target.lastSeenAt,
    })));
  } catch (error) {
    return environmentError(res, error);
  }
});

app.get(routes.execution_environments, requireRole('viewer'), (req, res) => {
  try {
    const filters = validateEnvironmentFilters(req.query);
    const environments = crontab.listExecutionEnvironments(filters);
    const dependentTaskCounts = crontab.countStructuredTasksByEnvironment();
    return res.json({
      items: environments.map((environment) => ({
        id: environment.id,
        code: environment.code,
        name: environment.name,
        runtime_type: environment.runtimeType,
        target_id: environment.targetId,
        target: environment.target,
        executable_path: environment.executablePath,
        default_working_directory: environment.defaultWorkingDirectory,
        description: environment.description,
        enabled: environment.enabled,
        validation_status: environment.validationStatus,
        runtime_version: environment.runtimeVersion,
        validated_at: environment.validatedAt,
        revision: environment.revision,
        dependent_task_count: dependentTaskCounts[environment.id] || 0,
        created_at: environment.createdAt,
        updated_at: environment.updatedAt,
      })),
      limit: filters.limit,
      offset: filters.offset,
      total: crontab.countExecutionEnvironments(filters),
    });
  } catch (error) {
    return environmentError(res, error);
  }
});

app.post(`${routes.execution_environments}`, requireRole('admin'), auditExecutionEnvironment('create'), async (req, res) => {
  try {
    const payload = validateExecutionEnvironmentPayload(req.body);
    const target = crontab.listExecutionTargets().find((item) => item.id === payload.targetId && item.enabled);
    if (!target) return res.status(422).json({ message: 'Execution target is not enabled' });
    const environment = crontab.createExecutionEnvironment({
      ...payload,
      id: crypto.randomUUID(),
      actor: executionEnvironmentActor(req),
      now: Date.now(),
    });
    req.executionEnvironmentId = environment.id;
    await crontab.flushDatabaseWrites();
    return res.status(201).json({
      id: environment.id,
      code: environment.code,
      revision: environment.revision,
      validation_status: environment.validationStatus,
      created_at: environment.createdAt,
    });
  } catch (error) {
    return environmentError(res, error);
  }
});

app.get(`${routes.execution_environments}/:id`, requireRole('viewer'), (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid environment id' });
  const environment = crontab.getExecutionEnvironment(req.params.id);
  if (!environment) return res.status(404).json({ message: 'Execution environment not found' });
  return res.json(serializeExecutionEnvironment(environment));
});

app.patch(`${routes.execution_environments}/:id`, requireRole('admin'), auditExecutionEnvironment('update'), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid environment id' });
  try {
    const payload = validateExecutionEnvironmentPayload(req.body, { partial: true });
    if (payload.targetId && !crontab.listExecutionTargets().some((target) => target.id === payload.targetId && target.enabled)) {
      return res.status(422).json({ message: 'Execution target is not enabled' });
    }
    const { revision, ...changes } = payload;
    const environment = crontab.updateExecutionEnvironment(req.params.id, revision, changes, executionEnvironmentActor(req));
    if (!environment) return res.status(409).json({ message: 'Environment revision is stale or no longer exists' });
    await crontab.flushDatabaseWrites();
    return res.json(serializeExecutionEnvironment(environment));
  } catch (error) {
    return environmentError(res, error);
  }
});

app.delete(`${routes.execution_environments}/:id`, requireRole('admin'), auditExecutionEnvironment('delete'), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id) || !Number.isSafeInteger(req.body.revision) || req.body.revision < 1) {
    return res.status(400).json({ message: 'A valid environment id and revision are required' });
  }
  try {
    if (!crontab.deleteExecutionEnvironment(req.params.id, req.body.revision)) {
      return res.status(409).json({ message: 'Environment revision is stale or no longer exists' });
    }
    await crontab.flushDatabaseWrites();
    return res.status(204).end();
  } catch (error) {
    return environmentError(res, error);
  }
});

for (const [action, enabled] of [['disable', false], ['enable', true]]) {
  app.post(`${routes.execution_environments}/:id/${action}`, requireRole('admin'), auditExecutionEnvironment(action), async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id) || !Number.isSafeInteger(req.body.revision)) {
      return res.status(400).json({ message: 'A valid environment id and revision are required' });
    }
    const environment = crontab.setExecutionEnvironmentEnabled(
      req.params.id, enabled, executionEnvironmentActor(req), req.body.revision,
    );
    if (!environment) return res.status(409).json({ message: 'Environment revision is stale or no longer exists' });
    await crontab.flushDatabaseWrites();
    return res.json(serializeExecutionEnvironment(environment));
  });
}

app.post(`${routes.execution_environments}/:id/validate`, requireRole('admin'), auditExecutionEnvironment('validate'), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid environment id' });
  const environment = crontab.getExecutionEnvironment(req.params.id);
  if (!environment) return res.status(404).json({ message: 'Execution environment not found' });
  const recordValidation = async (error, result) => {
    const status = error ? (error.statusCode === 503 ? 'unavailable' : 'invalid') : 'valid';
    const message = error ? error.message : result.message;
    try {
      crontab.addEnvironmentValidation(environment.id, {
        actor: executionEnvironmentActor(req), status, message,
        runtimeVersion: result?.runtimeVersion,
      });
      crontab.updateExecutionTargetHealth(environment.targetId,
        status === 'valid' ? 'online' : status === 'unavailable' ? 'unavailable' : 'degraded',
        result?.agentVersion || null);
      await crontab.flushDatabaseWrites();
    } catch (_databaseError) {
      return res.status(500).json({ message: 'Unable to record environment validation' });
    }
    if (error) return res.status(error.statusCode || 422).json({ validation_status: status, message });
    return res.json({ validation_status: status, runtime_version: result.runtimeVersion, message });
  };
  if (environment.targetId === 'ubuntu-local') {
    const client = new LocalAgentClient();
    return client.validateEnvironment(environment.code, environment.revision, environment.executablePath)
      .then((result) => recordValidation(null, {
        runtimeVersion: result.runtime_version,
        agentVersion: result.agent_version,
        message: 'Runtime validation completed by the local execution agent.',
      }))
      .catch((error) => recordValidation(error));
  }
  return probeExecutionEnvironment(environment, recordValidation);
});

app.get(routes.tasks, requireRole('viewer'), (req, res) => {
  visibleJobs(req, (jobs) => {
    const items = jobs.map((job) => ({
      id: job._id,
      process_code: job.process_code || null,
      name: job.name || null,
      schedule: job.schedule,
      stopped: Boolean(job.stopped),
      execution_mode: job.execution_mode || 'command',
      saved: job.saved === true && !job.needsPublishReview,
      owner: job.owner || null,
      last_run: job.lastRun || null,
      dependency_blocked: Boolean(job.dependencyState?.blocked),
    }));
    return res.json({ items, total: items.length });
  });
});

app.get(`${routes.tasks}/:id`, requireRole('viewer'), validateIdParam, requireJobAccess('read'), (req, res) => {
  return crontab.get_crontab(req.jobId, (error, job) => {
    if (error) return res.status(500).json({ message: 'Unable to read the task' });
    if (!job) return res.status(404).json({ message: 'Job not found' });
    return res.json({
      id: job._id,
      process_code: job.process_code || null,
      name: job.name || null,
      schedule: job.schedule,
      stopped: Boolean(job.stopped),
      execution_mode: job.execution_mode || 'command',
      structured_execution: job.structured_execution || null,
      dependencies: job.dependencies || [],
      owner: job.owner || null,
      created_by: job.createdBy || null,
      saved: job.saved === true && !job.needsPublishReview,
    });
  });
});

app.get(`${routes.execution_environments}/:id/tasks`, requireRole('viewer'), (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid environment id' });
  if (!crontab.getExecutionEnvironment(req.params.id)) return res.status(404).json({ message: 'Execution environment not found' });
  return crontab.crontabs((jobs) => res.json(jobs
    .filter((job) => job.execution_mode === 'structured'
      && job.structured_execution?.environment_id === req.params.id && canAccessJob(req, job, 'read'))
    .map(({ _id, process_code, name, schedule, stopped }) => ({ id: _id, process_code: process_code || null, name, schedule, stopped }))));
});

app.get(`${routes.execution_environments}/:id/validations`, requireRole('admin'), (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid environment id' });
  if (!crontab.getExecutionEnvironment(req.params.id)) return res.status(404).json({ message: 'Execution environment not found' });
  return res.json(crontab.listEnvironmentValidations(req.params.id));
});

app.post(routes.cancel_run, requireRole('executor'), (req, res) => {
  const operationId = String(req.body.operationId || '');
  const run = crontab.getManualRun(operationId);
  if (!run) return res.status(404).json({ message: 'Execution not found' });
  return crontab.get_crontab(run.jobId, (error, job) => {
    if (error) return res.status(500).json({ message: 'Unable to read the task' });
    if (!job || !canAccessJob(req, job, 'execute')) return res.status(403).json({ message: 'Not authorized for this job' });
    const cancelled = crontab.cancelManualRun(operationId, { requestId: req.requestId, actor: req.auth?.user || 'local', sourceIp: req.ip });
    if (!cancelled) return res.status(409).json({ message: 'Execution is no longer active' });
    return res.status(202).json(cancelled);
  });
});

app.post(routes.crontab, requireRole('admin'), validateEnvironmentPayload, auditOperation('apply_crontab'), (req, res, next) => {
  setCrontab(req.jobEnvironment, (err) => {
    if (err) next(err);
    else res.end();
  });
});

app.post(routes.backup, requireRole('admin'), auditOperation('create_backup'), (req, res, next) => {
  crontab.backup((err) => {
    if (err) next(err);
    else res.end();
  });
});

// A profile test performs a real delivery, so it is rate limited per profile to keep the action
// from being usable as a way to flood the configured recipients.
const mailTestCooldownMs = 15_000;
const lastMailTest = new Map();

app.post(routes.test_mail_profile, requireRole('admin'), auditOperation('test_mail_profile', (req) => ({
  profileId: typeof req.body.profileId === 'string' ? req.body.profileId : null,
  result: req.mailTestResult || null,
})), async (req, res) => {
  const profileId = req.body.profileId;
  if (typeof profileId !== 'string') return res.status(400).json({ message: 'Invalid mail profile' });
  try {
    validateProfileId(profileId);
  } catch (_error) {
    return res.status(400).json({ message: 'Invalid mail profile' });
  }
  if (!listProfileIds().includes(profileId)) return res.status(404).json({ message: 'Unknown mail profile' });
  const now = Date.now();
  const attemptedAt = lastMailTest.get(profileId) || 0;
  if (now - attemptedAt < mailTestCooldownMs) {
    return res.status(429).json({ message: 'A test was already sent for this profile. Try again shortly.' });
  }
  lastMailTest.set(profileId, now);

  let result;
  try {
    result = await probeMailProfile(profileId);
  } catch (_error) {
    // getProfile already passed at startup and on the check above, so this is an unexpected
    // internal failure. Report it without echoing driver detail back to the browser.
    return res.status(502).json({ message: 'Unable to test the mail profile' });
  }
  if (result.ok) {
    req.mailTestResult = 'delivered';
    return res.json({ ok: true, category: 'delivered' });
  }
  req.mailTestResult = result.category;
  return res.status(502).json({ ok: false, category: result.category });
});

app.get(routes.restore, requireRole('admin'), validateBackupParam, (req, res) => {
  if (!crontab.get_backup_names().includes(req.dbName)) return res.status(404).json({ message: 'Backup not found' });
  restore.crontabs(req.dbName, (docs) => {
    res.render('restore', {
      routes: serializeForHtml(routes),
      crontabs: serializeForHtml(docs),
      backups: crontab.get_backup_names(),
      currentRole: 'admin',
      authProvider: app.locals.authProvider,
      currentPage: 'backups',
      csrfToken: req.csrfToken || '',
      mailProfileIds: listProfileIds(),
      db: req.dbName,
      messages: serializeForHtml(dictionaries[res.locals.locale]),
    });
  });
});

app.post(routes.delete_backup, requireRole('admin'), validateBackupParam, auditOperation('delete_backup', (req) => ({ backup: req.dbName })), (req, res, next) => {
  crontab.delete_backup(req.dbName, (err) => {
    if (err) return next(err);
    return res.end();
  });
});

app.post(routes.restore_backup, requireRole('admin'), validateBackupParam, auditOperation('restore_backup', (req) => ({ backup: req.dbName })), (req, res) => {
  return crontab.restore(req.dbName, (err) => {
    if (err) return res.status(err.statusCode || 500).json({ message: 'Unable to restore backup' });
    return res.end();
  });
});

app.get(routes.export, requireRole('admin'), (req, res) => {
  const temporaryFile = path.join(crontab.db_folder, `.export-${crypto.randomUUID()}.db`);
  try {
    crontab.exportConfiguration(temporaryFile);
  } catch (_error) {
    fs.rmSync(temporaryFile, { force: true });
    return res.status(500).json({ message: 'Unable to export configuration' });
  }
  const filename = path.basename(crontab.crontab_db_file);
  const mimetype = mime.lookup(temporaryFile) || 'application/octet-stream';
  res.setHeader('Content-disposition', `attachment; filename=${filename}`);
  res.setHeader('Content-type', mimetype);
  const stream = fs.createReadStream(temporaryFile);
  const cleanup = () => fs.rmSync(temporaryFile, { force: true });
  res.once('close', cleanup);
  stream.once('error', () => {
    cleanup();
    if (!res.headersSent) res.status(500).json({ message: 'Unable to export configuration' });
  });
  stream.pipe(res);
});

app.post(routes.import, requireRole('admin'), auditOperation('import_database'), (req, res, next) => {
  const temporaryFile = path.join(crontab.db_folder, `.import-${crypto.randomUUID()}.db`);
  let uploaded = false;
  let uploadWritten = false;
  let parsingFinished = false;
  let processing = false;
  let settled = false;
  let uploadOutput = null;
  let importMode = 'merge';
  let dryRun = false;
  const receivedFields = new Set();

  const cleanupTemporary = (callback = () => {}) => {
    if (uploadOutput && !uploadOutput.closed && !uploadOutput.destroyed) {
      uploadOutput.once('close', () => fs.rm(temporaryFile, { force: true }, callback));
      uploadOutput.destroy();
      return;
    }
    fs.rm(temporaryFile, { force: true }, callback);
  };
  const fail = (error, statusCode) => {
    if (settled) return;
    settled = true;
    cleanupTemporary(() => {
      if (statusCode) res.status(statusCode).json({ message: error.message });
      else next(error);
    });
  };
  const succeed = (summary) => {
    if (settled) return;
    settled = true;
    cleanupTemporary(() => res.status(200).json(summary));
  };
  const processUpload = () => {
    if (settled || processing || !uploaded || !uploadWritten || !parsingFinished) return;
    processing = true;
    crontab.normalise_database(temporaryFile, (normaliseError) => {
      if (normaliseError) return fail(normaliseError);
      if (dryRun) {
        return crontab.inspect_import(temporaryFile, importMode, (inspectError, summary) => {
          if (inspectError) return fail(inspectError);
          return succeed({ preview: true, ...summary });
        });
      }
      return crontab.apply_import(temporaryFile, importMode, (applyError, summary) => {
        if (applyError) return fail(applyError);
        return succeed({ preview: false, ...summary });
      });
    });
  };

  req.once('aborted', () => {
    if (!settled) {
      settled = true;
      cleanupTemporary();
    }
  });
  req.pipe(req.busboy);
  req.busboy.on('file', (fieldName, file, filename) => {
    if (settled) {
      file.resume();
      return;
    }
    if (uploaded) {
      file.resume();
      return fail(new Error('A single .db import file is required'), 400);
    }
    const uploadedFilename = typeof filename === 'object' ? filename.filename : filename;
    if (!validateImportMetadata(fieldName, uploadedFilename)) {
      file.resume();
      return fail(new Error('A single .db import file is required'), 400);
    }
    uploaded = true;
    const output = fs.createWriteStream(temporaryFile, { flags: 'wx' });
    uploadOutput = output;
    file.pipe(output);
    file.once('limit', () => {
      output.destroy();
      fail(new Error('Import file exceeds the size limit'), 413);
    });
    output.once('error', (error) => fail(error));
    output.once('finish', () => {
      uploadWritten = true;
      processUpload();
    });
  });
  req.busboy.on('finish', () => {
    parsingFinished = true;
    if (!uploaded) return fail(new Error('A database file is required'), 400);
    return processUpload();
  });
  req.busboy.on('field', (fieldName, value) => {
    if (settled) return;
    if (receivedFields.has(fieldName)) return fail(new Error('Invalid import options'), 400);
    receivedFields.add(fieldName);
    if (fieldName === 'mode' && ['merge', 'replace'].includes(value)) {
      importMode = value;
      return;
    }
    if (fieldName === 'dryRun' && (value === 'true' || value === 'false')) {
      dryRun = value === 'true';
      return;
    }
    return fail(new Error('Invalid import options'), 400);
  });
  req.busboy.once('filesLimit', () => fail(new Error('A single .db import file is required'), 400));
  req.busboy.once('error', (error) => fail(error));
});

app.post(routes.import_crontab, requireRole('admin'), auditOperation('import_system_crontab'), (req, res, next) => {
  crontab.import_crontab((err, result) => {
    if (err) return next(err);
    return res.status(200).json(result);
  });
});

app.get(routes.preview_crontab, requireRole('admin'), (req, res) => {
  const envVars = crontab.get_env();
  crontab.preview_crontab(envVars, (result) => {
    res.type('text/plain').send(result);
  });
});

app.get(routes.installed_crontab, requireRole('admin'), (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  readInstalledCrontab((error, result) => {
    if (error) return next(error);
    return res.json(result);
  });
});

// Aggregated health diagnostics: web application plus scheduler state.
// No command output or secrets are exposed.
app.get(routes.diagnostics, requireRole('viewer'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const scheduler = currentSchedulerHealth();
  const auditHealth = crontab.auditHealth();

  return res.json({
    status: scheduler.running === false || !auditHealth.ok ? 'degraded' : 'ok',
    web: { status: 'ok' },
    version: packageJson.version,
    commit: process.env.GIT_COMMIT || 'unknown',
    image: process.env.IMAGE_VERSION || 'unknown',
    hostname: os.hostname(),
    pid: process.pid,
    nodeEnv: process.env.NODE_ENV,
    uptime: process.uptime(),
    scheduler,
    audit: auditHealth,
  });
});

function sendLog(filePath, req, res) {
  if (fs.existsSync(filePath)) {
    res.type('text/plain');
    res.set('Cache-Control', 'no-store');
    res.sendFile(filePath);
  } else {
    res.type('text/plain').send('No errors logged yet');
  }
}

app.get(routes.logger, requireRole('viewer'), validateIdParam, requireJobAccess('read'), (req, res) => {
  sendLog(path.join(crontab.log_folder, `${req.query.id}.log`), req, res);
});

app.get(routes.stdout, requireRole('viewer'), validateIdParam, requireJobAccess('read'), (req, res) => {
  sendLog(path.join(crontab.log_folder, `${req.query.id}.stdout.log`), req, res);
});

// The execution panel replaces opening one log per task: it answers, in one request, when the task
// last ran, how long it took, what it returned, and when it last worked. Access follows the same
// job ownership rules as reading that task's logs, and no command or output is ever included.
app.get(routes.executions, requireRole('viewer'), validateIdParam, requireJobAccess('read'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  // requireJobAccess only attaches the job when authentication is enabled, so the task is loaded
  // here as well to keep the 404 for an unknown task in either mode.
  return crontab.get_crontab(req.jobId, (error, job) => {
    if (error) return res.status(500).json({ message: 'Unable to read the task' });
    if (!job) return res.status(404).json({ message: 'Job not found' });
    return res.json(crontab.getExecutionPanel(job));
  });
});

// Audit search is administrator-only: records name actors and every job, not just the caller's.
app.get(routes.audit, requireRole('admin'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const text = (name) => (typeof req.query[name] === 'string' ? req.query[name].slice(0, 100) : undefined);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 500);
  const filters = {
    jobId: text('jobId'), type: text('type'), status: text('status'), trigger: text('trigger'),
    operationId: text('operationId'), processCode: text('processCode'), from: text('from'), to: text('to'),
  };
  return res.json({ records: crontab.searchAudit(filters, limit) });
});

app.get(routes.audit_operation, requireRole('admin'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { operationId } = req.query;
  const valid = typeof operationId === 'string' && operationId.length === 36
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operationId);
  const limit = 100;
  const records = valid ? crontab.searchAudit({ correlationId: operationId }, limit + 1) : [];
  return res.status(valid ? 200 : 400).render('audit-operation', {
    routes: serializeForHtml(routes),
    backups: crontab.get_backup_names(),
    currentRole: 'admin',
    authProvider: app.locals.authProvider,
    currentPage: 'audit',
    authEnabled: app.locals.authEnabled,
    csrfToken: req.csrfToken || '',
    messages: serializeForHtml(dictionaries[res.locals.locale]),
    operationId: valid ? operationId : null,
    hasMore: records.length > limit,
    records: records.slice(0, limit),
  });
});

// error handler
app.use(errorHandler);
  return app;
}

function startServer(application = createApp()) {
  const tlsCredentials = application.locals.tlsCredentials;
  const server = tlsCredentials
    ? https.createServer(tlsCredentials, application)
    : http.createServer(application);

  server.listen(application.get('port'), application.get('host'), () => {
  console.log('Node version:', process.versions.node);

  fs.access(crontab.db_folder, fs.constants.W_OK, (err) => {
    if (err) {
      console.error('Write access to', crontab.db_folder, 'DENIED.');
      process.exit(1);
    }
  });

  if (process.argv.includes('--autosave') || process.env.ENABLE_AUTOSAVE) {
    crontab.autosave_crontab(() => {});
    fs.watchFile(crontab.crontab_db_file, () => {
      crontab.autosave_crontab(() => {
        console.log('Attempted to autosave crontab');
      });
    });
  }

  if (process.argv.includes('--reset')) {
    console.log('Resetting crontab-ui');

    for (const file of [crontab.crontab_db_file, crontab.env_file]) {
      console.log(`Deleting ${file}`);
      try {
        fs.unlinkSync(file);
      } catch (_e) {
        console.log(`Unable to delete ${file}`);
      }
    }

    crontab.reload_db();
  }

    const protocol = tlsCredentials ? 'https' : 'http';
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : application.get('port');
    console.log(`Crontab UI (${packageJson.version}) is running at ${protocol}://${application.get('host')}:${port}${baseUrl}`);
  });
  return server;
}

// Requiring this module must not open the database, create directories, or
// reject a misconfigured deployment. The application is built explicitly by
// the entry point (bootstrap.js) or by the caller.
module.exports = { createApp, startServer };
