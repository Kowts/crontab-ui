'use strict';

const crypto = require('crypto');
const { createPostgreSqlPool } = require('./postgresql');
const { schemaSql } = require('./postgresql-migration');
const { EXECUTION_STATES, isValidTransition } = require('../config/execution-states');
const { useBoundedNumber } = require('../config/limits');

function quoteIdent(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function qTable(schema, table) {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function plainClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Failures that say the server cannot be reached for now, as opposed to a wrong configuration.
function temporarilyUnavailable(error) {
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
    '53300', '57P01', '57P03', '08001', '08006'].includes(error.code)
    || /connection timeout|connection terminated/i.test(error.message);
}

class PostgreSqlDatastore {
  constructor({ config }) {
    this.config = config;
    this.schema = config.postgresSchema;
    this.pool = null;
    this.readyPromise = null;
    this.writeQueue = Promise.resolve();
    this.lastWrite = Promise.resolve();
    this.writeErrors = [];
    this.scheduledRefresh = null;
    // Executions this process has recorded and PostgreSQL has not confirmed yet.
    this.unsavedExecutions = new Map();
    this.executionsVersion = null;
    this.localRevision = 0;
    this.jobs = [];
    this.manualRuns = new Map();
    this.executions = [];
    this.jobAlerts = new Map();
    this.sessions = new Map();
    this.users = new Map();
    this.targets = new Map();
    this.environments = new Map();
    this.validations = new Map();
  }

  initialise() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.open();
    return this.readyPromise;
  }

  ready() {
    return this.readyPromise || this.initialise();
  }

  // A scheduled run has only one chance to start, so its runner keeps trying for a while. The
  // service does not wait by default: it stops, and its service manager restarts it.
  async waitForServer() {
    const deadline = Date.now() + useBoundedNumber('DATABASE_CONNECT_RETRY_MS', 0, 0, 10 * 60 * 1000);
    for (let delay = 500; ; delay = Math.min(delay * 2, 10000)) {
      try {
        await this.pool.query('SELECT 1');
        return;
      } catch (error) {
        if (!temporarilyUnavailable(error) || Date.now() + delay > deadline) throw error;
        console.error(`PostgreSQL is unavailable, trying again in ${delay}ms: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async open() {
    this.pool = createPostgreSqlPool(this.config);
    await this.waitForServer();
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(this.schema)}`);
    await this.pool.query(schemaSql(this.schema));
    await this.loadCache();
  }

  async reload() {
    await this.loadCache();
  }

  // Scheduled tasks run in processes of their own, so the history, the alert state and the tasks
  // held in memory go stale as soon as another process writes. Callers await this before they
  // read or decide. It takes its turn in the write queue: everything recorded here before the
  // call is stored first, and what is read back therefore includes it.
  refreshRuntimeState() {
    if (!this.pool) return Promise.resolve();
    if (this.scheduledRefresh) return this.scheduledRefresh;
    const refresh = this.enqueue(() => {
      this.scheduledRefresh = null;
      return this.loadRuntimeState();
    });
    this.scheduledRefresh = refresh;
    return refresh;
  }

  async loadRuntimeState() {
    const revision = this.localRevision;
    // One query at a time, so that each runner needs a single connection.
    const jobs = await this.pool.query(`SELECT id, document, created_at FROM ${qTable(this.schema, 'jobs')} ORDER BY created_at DESC`);
    const alerts = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'job_alerts')}`);
    const version = await this.pool.query(`SELECT COUNT(*) AS total, MAX(id) AS last_id FROM ${qTable(this.schema, 'executions')}`);
    // A change made here while the queries ran is newer than their answer.
    if (revision === this.localRevision) {
      this.useJobs(jobs.rows);
      this.useAlerts(alerts.rows);
    }
    const { total, last_id: lastId } = version.rows[0] || {};
    const executionsVersion = `${total}:${lastId}`;
    if (executionsVersion === this.executionsVersion) return;
    await this.loadExecutions();
    this.executionsVersion = executionsVersion;
  }

  useJobs(rows) {
    this.jobs = rows.map((row) => ({ ...row.document, _id: row.id, created: Number(row.created_at) }));
  }

  useAlerts(rows) {
    this.jobAlerts = new Map(rows.map((row) => [row.job_id, {
      jobId: row.job_id,
      lastAlertAt: Number(row.last_alert_at),
      alertedAtFailures: Number(row.alerted_at_failures),
    }]));
  }

  async loadExecutions() {
    const { rows } = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'executions')} ORDER BY completed_at DESC, id DESC`);
    const stored = new Set(rows.map((row) => row.operation_id));
    const unsaved = [...this.unsavedExecutions.values()].filter((execution) => !stored.has(execution.operationId));
    this.executions = [...unsaved, ...rows.map((row) => this.mapExecution(row))];
    if (unsaved.length) this.executions.sort((left, right) => right.completedAt - left.completedAt);
  }

  async loadCache() {
    const jobs = await this.pool.query(`SELECT id, document, created_at FROM ${qTable(this.schema, 'jobs')} ORDER BY created_at DESC`);
    this.useJobs(jobs.rows);

    await this.loadExecutions();

    const manualRuns = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'manual_runs')} ORDER BY started_at DESC`);
    this.manualRuns = new Map();
    for (const row of manualRuns.rows) {
      this.manualRuns.set(row.operation_id, {
        operationId: row.operation_id,
        jobId: row.job_id,
        actor: row.actor,
        status: row.status,
        startedAt: Number(row.started_at),
        ...(row.completed_at !== null && { completedAt: Number(row.completed_at) }),
        ...(row.result && { result: row.result }),
      });
    }

    const users = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'users')}`);
    this.users = new Map();
    for (const row of users.rows) this.users.set(row.id, this.mapUser(row));

    const sessions = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'sessions')}`);
    this.sessions = new Map();
    for (const row of sessions.rows) this.sessions.set(row.id, {
      id: row.id,
      user: row.user,
      issuedAt: Number(row.issued_at),
      expiresAt: Number(row.expires_at),
      revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    });

    const alerts = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'job_alerts')}`);
    this.useAlerts(alerts.rows);

    const targets = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'execution_targets')} ORDER BY name`);
    this.targets = new Map();
    for (const row of targets.rows) this.targets.set(row.id, {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      enabled: row.enabled,
      capabilities: row.capabilities_json || {},
      healthStatus: row.health_status,
      agentVersion: row.agent_version,
      lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
    });

    const environments = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'execution_environments')} ORDER BY name`);
    this.environments = new Map();
    for (const row of environments.rows) this.environments.set(row.id, this.mapEnvironment(row));

    const validations = await this.pool.query(`SELECT * FROM ${qTable(this.schema, 'environment_validation_history')} ORDER BY validated_at DESC`);
    this.validations = new Map();
    for (const row of validations.rows) {
      const list = this.validations.get(row.environment_id) || [];
      list.push({
        id: row.id,
        actor: row.actor,
        status: row.status,
        message: row.message,
        runtimeVersion: row.runtime_version,
        validatedAt: Number(row.validated_at),
      });
      this.validations.set(row.environment_id, list);
    }
  }

  async close() {
    await this.writeQueue.catch(() => {});
    if (this.pool) await this.pool.end();
  }

  loadDatabase(callback = () => {}) {
    this.ready().then(() => callback(null)).catch(callback);
  }

  enqueue(operation) {
    const task = this.writeQueue.then(operation);
    this.writeQueue = task.then(() => {}, () => {});
    return task;
  }

  queueWrite(promiseFactory) {
    if (!this.pool) return;
    // A refresh that is still waiting would run before this write.
    this.scheduledRefresh = null;
    const task = this.enqueue(promiseFactory);
    // Most callers do not wait for the result, so a failure has to be reported here; left
    // unhandled it would also end the process.
    task.catch((error) => {
      this.writeErrors.push(error);
      if (this.writeErrors.length > 100) this.writeErrors.shift();
      console.error(`PostgreSQL write failed: ${error.message}`);
    });
    this.lastWrite = task;
    return task;
  }

  // Resolves when the queue is empty. By default it fails only if the latest write failed, which
  // is what a request that has just queued one needs. A process about to exit passes `all`,
  // because an earlier failure (a lost history record) would otherwise go unnoticed.
  async flushWrites({ all = false } = {}) {
    const { lastWrite } = this;
    await this.writeQueue;
    if (all && this.writeErrors.length) throw this.writeErrors.splice(0)[0];
    try {
      await lastWrite;
    } catch (error) {
      if (this.lastWrite === lastWrite) this.lastWrite = Promise.resolve();
      throw error;
    }
  }

  find(query = {}) {
    const datastore = this;
    let sort = null;
    return {
      sort(value) {
        sort = value;
        return this;
      },
      exec(callback) {
        let documents = datastore.jobs.filter((document) => datastore.matches(document, query));
        if (sort?.created) documents = [...documents].sort((left, right) =>
          sort.created < 0 ? Number(right.created || 0) - Number(left.created || 0)
            : Number(left.created || 0) - Number(right.created || 0));
        queueMicrotask(() => callback(null, plainClone(documents)));
      },
    };
  }

  matches(document, query) {
    return Object.entries(query).every(([key, expected]) => {
      if (expected && typeof expected === 'object' && Array.isArray(expected.$in)) return expected.$in.includes(document[key]);
      return document[key] === expected;
    });
  }

  insert(document, callback = () => {}) {
    try {
      const value = plainClone(document);
      this.localRevision += 1;
      this.jobs = [value, ...this.jobs.filter((item) => item._id !== value._id)];
      const write = this.queueWrite(() => this.pool.query(
        `INSERT INTO ${qTable(this.schema, 'jobs')} (id, document, created_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document, created_at = EXCLUDED.created_at`,
        [value._id, value, Number.isFinite(value.created) ? value.created : 0]
      ));
      if (write && typeof write.then === 'function') write.then(() => callback(null, value)).catch(callback);
      else callback(null, value);
    } catch (error) {
      callback(error);
    }
  }

  update(query, update, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    callback ||= () => {};
    try {
      const patch = update.$set || update;
      let documents = this.jobs.filter((document) => this.matches(document, query));
      if (!options?.multi) documents = documents.slice(0, 1);
      this.localRevision += 1;
      const writes = [];
      for (const document of documents) {
        const value = { ...document, ...plainClone(patch) };
        const index = this.jobs.findIndex((item) => item._id === value._id);
        if (index >= 0) this.jobs[index] = value;
        writes.push(this.queueWrite(() => this.pool.query(
          `UPDATE ${qTable(this.schema, 'jobs')} SET document = $1::jsonb, created_at = $2 WHERE id = $3`,
          [value, Number.isFinite(value.created) ? value.created : 0, value._id]
        )));
      }
      Promise.all(writes).then(() => callback(null, documents.length)).catch(callback);
    } catch (error) {
      callback(error);
    }
  }

  remove(query, _options, callback = () => {}) {
    try {
      const requested = this.jobs.filter((document) => this.matches(document, query));
      const ids = requested.map((document) => document._id);
      this.localRevision += 1;
      this.jobs = this.jobs.filter((document) => !ids.includes(document._id));
      const writes = ids.map((id) =>
        this.queueWrite(() => this.pool.query(`DELETE FROM ${qTable(this.schema, 'jobs')} WHERE id = $1`, [id])));
      Promise.all(writes).then(() => callback(null, ids.length)).catch(callback);
    } catch (error) {
      callback(error);
    }
  }

  getAllData() {
    return plainClone(this.jobs);
  }

  getExecutionCatalog() {
    return {
      targets: [...this.targets.values()].map((target) => ({
        id: target.id,
        code: target.code,
        name: target.name,
        type: target.type,
        enabled: target.enabled ? 1 : 0,
        capabilities_json: JSON.stringify(target.capabilities),
        health_status: target.healthStatus,
        agent_version: target.agentVersion,
        last_seen_at: target.lastSeenAt,
        created_at: Date.now(),
        updated_at: Date.now(),
      })),
      environments: [...this.environments.values()].map((environment) => ({
        id: environment.id,
        code: environment.code,
        name: environment.name,
        runtime_type: environment.runtimeType,
        target_id: environment.targetId,
        executable_path: environment.executablePath,
        default_working_directory: environment.defaultWorkingDirectory,
        description: environment.description,
        enabled: environment.enabled ? 1 : 0,
        validation_status: environment.validationStatus,
        runtime_version: environment.runtimeVersion,
        validated_at: environment.validatedAt,
        revision: environment.revision,
        created_by: environment.createdBy,
        updated_by: environment.updatedBy,
        created_at: environment.createdAt,
        updated_at: environment.updatedAt,
      })),
      validations: [...this.validations.values()].flat().map((validation) => ({
        id: validation.id,
        environment_id: validation.environmentId,
        actor: validation.actor,
        status: validation.status,
        message: validation.message,
        runtime_version: validation.runtimeVersion,
        validated_at: validation.validatedAt,
      })),
    };
  }

  listExecutionTargets() {
    return [...this.targets.values()].map((target) => plainClone(target));
  }

  updateExecutionTargetHealth(id, healthStatus, agentVersion = null, lastSeenAt = Date.now()) {
    const target = this.targets.get(id);
    if (!target) return false;
    const updated = {
      ...target,
      healthStatus,
      agentVersion,
      lastSeenAt,
    };
    this.targets.set(id, updated);
    this.queueWrite(() => this.pool.query(
      `UPDATE ${qTable(this.schema, 'execution_targets')}
       SET health_status = $1, agent_version = $2, last_seen_at = $3, updated_at = $4
       WHERE id = $5`,
      [healthStatus, agentVersion, lastSeenAt, Date.now(), id]
    ));
    return true;
  }

  listExecutionEnvironments(filters = {}) {
    let rows = [...this.environments.values()];
    if (filters.targetId) rows = rows.filter((item) => item.targetId === filters.targetId);
    if (filters.runtimeType) rows = rows.filter((item) => item.runtimeType === filters.runtimeType);
    if (filters.enabled !== undefined) rows = rows.filter((item) => item.enabled === Boolean(filters.enabled));
    return rows.slice(filters.offset || 0, (filters.offset || 0) + (filters.limit || 100)).map((row) => plainClone(row));
  }

  countExecutionEnvironments(filters = {}) {
    return this.listExecutionEnvironments({ ...filters, offset: 0, limit: 100000 }).length;
  }

  getExecutionEnvironment(id) {
    const environment = this.environments.get(id);
    return environment ? plainClone(environment) : null;
  }

  createExecutionEnvironment(environment) {
    const now = Date.now();
    const value = {
      id: environment.id,
      code: environment.code,
      name: environment.name,
      runtimeType: environment.runtimeType,
      targetId: environment.targetId,
      executablePath: environment.executablePath,
      defaultWorkingDirectory: environment.defaultWorkingDirectory || null,
      description: environment.description || null,
      enabled: environment.enabled,
      validationStatus: 'pending',
      runtimeVersion: null,
      validatedAt: null,
      revision: 1,
      createdBy: environment.actor,
      updatedBy: environment.actor,
      createdAt: now,
      updatedAt: now,
    };
    this.environments.set(value.id, value);
    this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'execution_environments')}
       (id, code, name, runtime_type, target_id, executable_path, default_working_directory, description, enabled,
        validation_status, revision, created_by, updated_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',1,$10,$10,$11,$11)
       ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code, name=EXCLUDED.name, runtime_type=EXCLUDED.runtime_type`,
      [value.id, value.code, value.name, value.runtimeType, value.targetId, value.executablePath,
        value.defaultWorkingDirectory, value.description, value.enabled, value.createdBy, now]
    ));
    return plainClone(value);
  }

  updateExecutionEnvironment(id, revision, changes, actor) {
    const current = this.environments.get(id);
    if (!current || current.revision !== revision) return null;
    const runtimeChanged = ['runtimeType', 'targetId', 'executablePath', 'defaultWorkingDirectory']
      .some((key) => Object.hasOwn(changes, key));
    const value = {
      ...current,
      ...changes,
      revision: revision + 1,
      updatedBy: actor,
      updatedAt: Date.now(),
      ...(runtimeChanged && { validationStatus: 'pending', validatedAt: null, runtimeVersion: null }),
    };
    this.environments.set(id, value);
    this.queueWrite(() => this.pool.query(
      `UPDATE ${qTable(this.schema, 'execution_environments')}
       SET code = COALESCE($1, code), name = COALESCE($2, name), runtime_type = COALESCE($3, runtime_type),
           target_id = COALESCE($4, target_id), executable_path = COALESCE($5, executable_path),
           default_working_directory = COALESCE($6, default_working_directory), description = COALESCE($7, description),
           enabled = COALESCE($8, enabled), validation_status = $9, revision = revision + 1,
           updated_by = $10, updated_at = $11
       WHERE id = $12 AND revision = $13`,
      [changes.code, changes.name, changes.runtimeType, changes.targetId, changes.executablePath,
        changes.defaultWorkingDirectory, changes.description,
        changes.enabled === undefined ? null : changes.enabled,
        value.validationStatus, actor, value.updatedAt, id, revision]
    ));
    return plainClone(value);
  }

  setExecutionEnvironmentEnabled(id, enabled, actor, revision) {
    const current = this.environments.get(id);
    if (!current || current.revision !== revision) return null;
    const value = { ...current, enabled, revision: revision + 1, updatedBy: actor, updatedAt: Date.now() };
    this.environments.set(id, value);
    this.queueWrite(() => this.pool.query(
      `UPDATE ${qTable(this.schema, 'execution_environments')} SET enabled=$1, revision=revision+1, updated_by=$2, updated_at=$3 WHERE id=$4 AND revision=$5`,
      [enabled, actor, value.updatedAt, id, revision]
    ));
    return plainClone(value);
  }

  deleteExecutionEnvironment(id, revision) {
    const current = this.environments.get(id);
    if (!current || current.revision !== revision) return false;
    const inUse = this.jobs.some((job) => job.execution_mode === 'structured'
      && job.structured_execution?.environment_id === id);
    if (inUse) throw Object.assign(new Error('Execution environment has linked tasks'), {
      statusCode: 409,
      code: 'EXECUTION_ENVIRONMENT_IN_USE',
    });
    this.environments.delete(id);
    this.queueWrite(() => this.pool.query(`DELETE FROM ${qTable(this.schema, 'execution_environments')} WHERE id=$1 AND revision=$2`, [id, revision]));
    return true;
  }

  addEnvironmentValidation(environmentId, validation) {
    const environment = this.environments.get(environmentId);
    if (environment) {
      environment.validationStatus = validation.status;
      environment.runtimeVersion = validation.runtimeVersion || null;
      environment.validatedAt = validation.validatedAt || Date.now();
      this.environments.set(environmentId, environment);
    }
    const id = crypto.randomUUID();
    const list = this.validations.get(environmentId) || [];
    list.unshift({
      id,
      actor: validation.actor,
      status: validation.status,
      message: validation.message || null,
      runtimeVersion: validation.runtimeVersion || null,
      validatedAt: validation.validatedAt || Date.now(),
    });
    this.validations.set(environmentId, list);
    this.queueWrite(async () => {
      await this.pool.query(
        `UPDATE ${qTable(this.schema, 'execution_environments')} SET validation_status=$1,runtime_version=$2,validated_at=$3,updated_at=$3 WHERE id=$4`,
        [validation.status, validation.runtimeVersion || null, validation.validatedAt || Date.now(), environmentId]
      );
      await this.pool.query(
        `INSERT INTO ${qTable(this.schema, 'environment_validation_history')} (id,environment_id,actor,status,message,runtime_version,validated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, environmentId, validation.actor, validation.status, validation.message || null, validation.runtimeVersion || null, validation.validatedAt || Date.now()]
      );
    });
  }

  listEnvironmentValidations(environmentId, limit = 50) {
    return plainClone((this.validations.get(environmentId) || []).slice(0, limit));
  }

  mapEnvironment(row) {
    const target = this.targets.get(row.target_id);
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      runtimeType: row.runtime_type,
      targetId: row.target_id,
      target: {
        code: target?.code || row.target_id,
        name: target?.name || row.target_id,
        type: target?.type || row.target_id,
        healthStatus: target?.healthStatus || 'unknown',
      },
      executablePath: row.executable_path,
      defaultWorkingDirectory: row.default_working_directory,
      description: row.description,
      enabled: row.enabled,
      validationStatus: row.validation_status,
      runtimeVersion: row.runtime_version,
      validatedAt: row.validated_at === null ? null : Number(row.validated_at),
      revision: Number(row.revision),
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  mapExecution(row) {
    return {
      operationId: row.operation_id,
      jobId: row.job_id,
      processCode: row.process_code || null,
      trigger: row.trigger,
      actor: row.actor,
      status: row.status,
      exitCode: row.exit_code,
      signal: row.signal,
      durationMs: row.duration_ms,
      terminationReason: row.termination_reason,
      outputExceeded: row.output_exceeded,
      startedAt: Number(row.started_at),
      completedAt: Number(row.completed_at),
      runtime: row.runtime_metadata,
      runParameters: row.run_parameters,
      dependencyOrigin: row.dependency_origin,
      dependencyReason: row.dependency_reason,
      dependencySourceJobId: row.dependency_source_job_id,
      forcedNote: row.forced_note,
    };
  }

  mapUser(row) {
    return {
      id: row.id,
      username: row.username,
      passwordHash: row.password_hash,
      role: row.role,
      active: row.is_active,
      revision: Number(row.revision),
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastLoginAt: row.last_login_at === null ? null : Number(row.last_login_at),
    };
  }

  createManualRun(run) {
    const value = { ...run, status: run.status, startedAt: run.startedAt };
    this.manualRuns.set(run.operationId, value);
    this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'manual_runs')} (operation_id,job_id,actor,status,started_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (operation_id) DO UPDATE SET status=EXCLUDED.status`,
      [run.operationId, run.jobId, run.actor, run.status, run.startedAt]
    ));
  }

  getManualRun(operationId) {
    return plainClone(this.manualRuns.get(operationId) || null);
  }

  completeManualRun(operationId, status, completedAt, result) {
    const run = this.manualRuns.get(operationId);
    if (!run || run.status !== EXECUTION_STATES.RUNNING) return false;
    if (!isValidTransition(EXECUTION_STATES.RUNNING, status)) return false;
    const value = { ...run, status, completedAt, result };
    this.manualRuns.set(operationId, value);
    this.queueWrite(() => this.pool.query(
      `UPDATE ${qTable(this.schema, 'manual_runs')} SET status=$1,completed_at=$2,result=$3::jsonb
       WHERE operation_id=$4 AND status='running'`,
      [status, completedAt, result, operationId]
    ));
    return true;
  }

  findActiveManualRun(jobId) {
    for (const run of this.manualRuns.values()) if (run.jobId === jobId && run.status === 'running') return run.operationId;
    return null;
  }

  listActiveRuns(jobIds) {
    const result = {};
    const requested = new Set(jobIds);
    const runs = [...this.manualRuns.values()]
      .filter((run) => requested.has(run.jobId) && run.status === 'running')
      .sort((left, right) => right.startedAt - left.startedAt);
    for (const run of runs) {
      if (!result[run.jobId]) result[run.jobId] = { ...plainClone(run), trigger: 'manual' };
    }
    return result;
  }

  recoverManualRuns(completedAt) {
    let changed = 0;
    for (const [operationId, run] of this.manualRuns) {
      if (run.status === 'running') {
        this.manualRuns.set(operationId, {
          ...run,
          status: 'interrupted',
          completedAt,
          result: { terminationReason: 'service_restart' },
        });
        changed += 1;
      }
    }
    if (changed) {
      this.queueWrite(() => this.pool.query(
        `UPDATE ${qTable(this.schema, 'manual_runs')} SET status='interrupted',completed_at=$1,result=$2::jsonb
         WHERE status='running'`,
        [completedAt, { terminationReason: 'service_restart' }]
      ));
    }
    return changed;
  }

  pruneManualRuns(cutoff, keepCompleted) {
    const completed = [...this.manualRuns.values()]
      .filter((run) => run.completedAt)
      .sort((left, right) => right.completedAt - left.completedAt);
    const retained = new Set(completed.slice(0, keepCompleted).map((run) => run.operationId));
    const removed = [];
    for (const [operationId, run] of this.manualRuns) {
      if (run.completedAt && (run.completedAt < cutoff || !retained.has(operationId))) {
        this.manualRuns.delete(operationId);
        removed.push(operationId);
      }
    }
    if (removed.length) {
      this.queueWrite(() => {
        const placeholders = removed.map((_, index) => `$${index + 1}`).join(',');
        return this.pool.query(
          `DELETE FROM ${qTable(this.schema, 'manual_runs')} WHERE operation_id IN (${placeholders})`,
          removed
        );
      });
    }
  }

  createExecution(execution) {
    const value = this.mapExecution({
      operation_id: execution.operationId,
      job_id: execution.jobId,
      trigger: execution.trigger,
      actor: execution.actor,
      status: execution.status,
      exit_code: execution.exitCode,
      signal: execution.signal,
      duration_ms: execution.durationMs,
      termination_reason: execution.terminationReason,
      output_exceeded: Boolean(execution.outputExceeded),
      started_at: execution.startedAt,
      completed_at: execution.completedAt,
      runtime_metadata: execution.runtime,
      run_parameters: execution.runParameters,
      dependency_origin: execution.dependencyOrigin,
      dependency_reason: execution.dependencyReason,
      dependency_source_job_id: execution.dependencySourceJobId,
      forced_note: execution.forcedNote,
      process_code: execution.processCode,
    });
    this.executions.unshift(value);
    this.unsavedExecutions.set(value.operationId, value);
    const write = this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'executions')}
       (operation_id,job_id,trigger,actor,status,exit_code,signal,duration_ms,termination_reason,
        output_exceeded,started_at,completed_at,runtime_metadata,run_parameters,dependency_origin,
        dependency_reason,dependency_source_job_id,forced_note,process_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16::jsonb,$17,$18,$19)
       ON CONFLICT (operation_id) DO NOTHING`,
      [execution.operationId, execution.jobId, execution.trigger, execution.actor || null, execution.status,
        execution.exitCode ?? null, execution.signal || null, execution.durationMs ?? null,
        execution.terminationReason || null, Boolean(execution.outputExceeded),
        execution.startedAt, execution.completedAt, execution.runtime || null, execution.runParameters || null,
        execution.dependencyOrigin || null, execution.dependencyReason || null,
        execution.dependencySourceJobId || null, execution.forcedNote || null, execution.processCode || null]
    ));
    if (write) write.then(() => this.unsavedExecutions.delete(value.operationId), () => {});
  }

  listExecutions(jobId, limit) {
    return this.executions.filter((execution) => execution.jobId === jobId).slice(0, limit).map((row) => plainClone(row));
  }

  listLatestExecutions() {
    const latest = new Map();
    for (const execution of this.executions) if (!latest.has(execution.jobId)) latest.set(execution.jobId, execution);
    return [...latest.values()].map((row) => plainClone(row));
  }

  getLatestExecution(jobId, options = {}) {
    let rows = this.executions.filter((execution) => execution.jobId === jobId);
    if (options.excludeBlocked) rows = rows.filter((execution) => execution.status !== 'blocked');
    if (options.since !== undefined && options.since !== null) rows = rows.filter((execution) => execution.completedAt >= options.since);
    return rows.length ? plainClone(rows[0]) : null;
  }

  getExecutionDashboard(jobIds, since, limit = 8) {
    const rows = this.executions.filter((execution) => jobIds.includes(execution.jobId) && execution.completedAt >= since);
    const completed = rows.filter((execution) => execution.status === 'completed').length;
    const durations = rows.map((execution) => execution.durationMs).filter(Number.isFinite);
    return {
      total: rows.length,
      completed,
      failed: rows.length - completed,
      averageDurationMs: durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length) : null,
      recent: rows.slice(0, limit).map((row) => plainClone(row)),
    };
  }

  countConsecutiveFailures(jobId) {
    const rows = this.executions.filter((execution) => execution.jobId === jobId);
    if (!rows.length || rows[0].status === 'completed') return 0;
    let count = 0;
    for (const execution of rows) {
      if (execution.status === 'completed') break;
      count += 1;
    }
    return count;
  }

  countConsecutiveFailuresByJob(jobIds) {
    const result = {};
    for (const jobId of jobIds) result[jobId] = this.countConsecutiveFailures(jobId);
    return result;
  }

  listLatestStartedExecutionsAfter(jobIds, since) {
    const result = {};
    for (const jobId of jobIds) {
      const execution = this.executions.find((item) => item.jobId === jobId
        && item.status !== 'blocked' && item.startedAt >= since);
      if (execution) result[jobId] = plainClone(execution);
    }
    return result;
  }

  listLatestExecutionAttemptsAfter(jobIds, since) {
    const result = {};
    for (const jobId of jobIds) {
      const execution = this.executions.find((item) => item.jobId === jobId
        && item.startedAt >= since);
      if (execution) result[jobId] = plainClone(execution);
    }
    return result;
  }

  listLatestScheduledExecutionsAfter(jobIds, since) {
    const result = {};
    for (const jobId of jobIds) {
      const execution = this.executions.find((item) => item.jobId === jobId
        && item.trigger === 'scheduled' && item.startedAt >= since);
      if (execution) result[jobId] = plainClone(execution);
    }
    return result;
  }

  summariseExecutions(jobId) {
    const rows = this.executions.filter((execution) => execution.jobId === jobId);
    const latest = rows[0] || null;
    const lastSuccess = rows.find((execution) => execution.status === 'completed') || null;
    return {
      lastRun: latest ? plainClone(latest) : null,
      lastSuccess: lastSuccess ? plainClone(lastSuccess) : null,
      consecutiveFailures: this.countConsecutiveFailures(jobId),
    };
  }

  listUsers() {
    return [...this.users.values()].map((user) => {
      const copy = plainClone(user);
      delete copy.passwordHash;
      return copy;
    });
  }

  getUser(id) {
    const user = plainClone(this.users.get(id) || null);
    if (user) delete user.passwordHash;
    return user;
  }

  getUserByUsername(username) {
    for (const user of this.users.values()) {
      if (user.username.toLocaleLowerCase('en-US') === String(username).toLocaleLowerCase('en-US')) {
        const copy = plainClone(user);
        delete copy.passwordHash;
        return copy;
      }
    }
    return null;
  }

  getUserAuthentication(username) {
    const row = [...this.users.values()].find((user) => user.username.toLocaleLowerCase('en-US') === String(username).toLocaleLowerCase('en-US'));
    return row ? plainClone(row) : null;
  }

  countActiveAdministrators() {
    return [...this.users.values()].filter((user) => user.role === 'admin' && user.active).length;
  }

  createUser(user) {
    const value = {
      id: user.id,
      username: user.username,
      role: user.role,
      active: true,
      revision: 1,
      createdBy: user.actor,
      updatedBy: user.actor,
      createdAt: user.now || Date.now(),
      updatedAt: user.now || Date.now(),
      lastLoginAt: null,
      passwordHash: user.passwordHash,
    };
    this.users.set(value.id, value);
    this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'users')}
       (id,username,password_hash,role,is_active,revision,created_by,updated_by,created_at,updated_at,last_login_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username,password_hash=EXCLUDED.password_hash,
       role=EXCLUDED.role,is_active=EXCLUDED.is_active,revision=EXCLUDED.revision,
       updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
      [value.id, value.username, value.passwordHash, value.role, value.active, value.revision,
        value.createdBy, value.updatedBy, value.createdAt, value.updatedAt, value.lastLoginAt]
    ));
    return plainClone(value);
  }

  updateUser(id, revision, changes, actor = null) {
    const current = this.users.get(id);
    if (!current || current.revision !== revision) return null;
    const nextRole = Object.hasOwn(changes, 'role') ? changes.role : current.role;
    const nextActive = Object.hasOwn(changes, 'active') ? Boolean(changes.active) : current.active;
    const removesLastAdmin = current.role === 'admin' && current.active
      && (nextRole !== 'admin' || nextActive !== true);
    if (removesLastAdmin && this.countActiveAdministrators() <= 1) {
      throw Object.assign(new Error('The last active administrator cannot be removed or demoted'), {
        statusCode: 409,
        code: 'LAST_ADMIN_REQUIRED',
      });
    }
    const passwordChanged = Object.hasOwn(changes, 'passwordHash')
      && changes.passwordHash !== current.passwordHash;
    const accessChanged = nextRole !== current.role || nextActive !== current.active;
    const now = Date.now();
    const value = {
      ...current,
      role: nextRole,
      active: nextActive,
      passwordHash: changes.passwordHash || current.passwordHash,
      revision: revision + 1,
      updatedBy: actor,
      updatedAt: now,
    };
    this.users.set(id, value);
    if (passwordChanged || accessChanged) {
      for (const session of this.sessions.values()) {
        if (session.user === current.username && session.revokedAt === null) {
          session.revokedAt = now;
        }
      }
    }
    this.queueWrite(async () => {
      await this.pool.query(
        `UPDATE ${qTable(this.schema, 'users')}
         SET role=$1,is_active=$2,revision=$3,password_hash=$4,updated_by=$5,updated_at=$6
         WHERE id=$7 AND revision=$8`,
        [value.role, value.active, value.revision, value.passwordHash, value.updatedBy, value.updatedAt, id, revision]
      );
      if (passwordChanged || accessChanged) {
        await this.pool.query(
          `UPDATE ${qTable(this.schema, 'sessions')} SET revoked_at=$1 WHERE "user"=$2 AND revoked_at IS NULL`,
          [now, current.username]
        );
      }
    });
    return plainClone(value);
  }

  recordUserLogin(id, at) {
    const current = this.users.get(id);
    if (current) {
      current.lastLoginAt = at;
      this.users.set(id, current);
      this.queueWrite(() => this.pool.query(
        `UPDATE ${qTable(this.schema, 'users')} SET last_login_at=$1 WHERE id=$2`,
        [at, id]
      ));
    }
  }

  createAuthenticatedUserSession(userId, session) {
    const user = this.users.get(userId);
    if (!user || !user.active) return false;
    const sessionWrite = this.createSession(session);
    user.lastLoginAt = session.issuedAt;
    this.users.set(userId, user);
    const loginWrite = this.queueWrite(() => this.pool.query(
      `UPDATE ${qTable(this.schema, 'users')} SET last_login_at=$1 WHERE id=$2`,
      [session.issuedAt, userId]
    ));
    if (sessionWrite && typeof sessionWrite.then === 'function') {
      return Promise.all([sessionWrite, loginWrite]).then(() => true);
    }
    return loginWrite && typeof loginWrite.then === 'function'
      ? loginWrite.then(() => true)
      : true;
  }

  importUsers(users) {
    for (const user of users) {
      if ([...this.users.values()].some((existing) => existing.username.toLocaleLowerCase('en-US') === user.username.toLocaleLowerCase('en-US'))) {
        throw Object.assign(new Error(`User already exists: ${user.username}`), { statusCode: 409, code: 'USER_IMPORT_CONFLICT' });
      }
    }
    const hasActiveAdmin = [...this.users.values()].some((existing) => existing.role === 'admin'
      && existing.active)
      || users.some((user) => user.role === 'admin');
    if (!hasActiveAdmin) {
      throw Object.assign(new Error('At least one active administrator is required'), {
        statusCode: 422,
        code: 'ACTIVE_ADMIN_REQUIRED',
      });
    }
    for (const user of users) {
      this.users.set(user.id, {
        id: user.id,
        username: user.username,
        passwordHash: user.passwordHash,
        role: user.role,
        active: true,
        revision: 1,
        createdBy: 'environment-migration',
        updatedBy: 'environment-migration',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastLoginAt: null,
      });
    }
    this.queueWrite(async () => {
      for (const user of users) {
        await this.pool.query(
          `INSERT INTO ${qTable(this.schema, 'users')}
           (id,username,password_hash,role,is_active,revision,created_by,updated_by,created_at,updated_at)
           VALUES ($1,$2,$3,$4,true,1,'environment-migration','environment-migration',$5,$5)
           ON CONFLICT (username) DO NOTHING`,
          [user.id, user.username, user.passwordHash, user.role || 'viewer', Date.now()]
        );
      }
    });
  }

  recoverAdministrator({ id, username, passwordHash, actor = 'postgresql-recovery', now = Date.now() }) {
    const existing = [...this.users.values()].find((user) => user.username.toLocaleLowerCase('en-US') === username.toLocaleLowerCase('en-US'));
    if (existing) {
      existing.passwordHash = passwordHash;
      existing.role = 'admin';
      existing.active = true;
      existing.revision += 1;
      existing.updatedBy = actor;
      existing.updatedAt = now;
      this.users.set(existing.id, existing);
      for (const session of this.sessions.values()) {
        if (session.user === username && session.revokedAt === null) session.revokedAt = now;
      }
      this.queueWrite(async () => {
        await this.pool.query(
          `UPDATE ${qTable(this.schema, 'users')}
           SET password_hash=$1,role='admin',is_active=true,revision=revision+1,updated_by=$2,updated_at=$3
           WHERE id=$4`,
          [passwordHash, actor, now, existing.id]
        );
        await this.pool.query(
          `UPDATE ${qTable(this.schema, 'sessions')} SET revoked_at=$1 WHERE "user"=$2 AND revoked_at IS NULL`,
          [now, username]
        );
      });
      return plainClone(existing);
    }
    const value = {
      id, username, passwordHash, role: 'admin', active: true, revision: 1,
      createdBy: actor, updatedBy: actor, createdAt: now, updatedAt: now, lastLoginAt: null,
    };
    this.users.set(id, value);
    this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'users')}
       (id,username,password_hash,role,is_active,revision,created_by,updated_by,created_at,updated_at,last_login_at)
       VALUES ($1,$2,$3,'admin',true,1,$4,$4,$5,$5,NULL)
       ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='admin',
       is_active=true,revision=EXCLUDED.revision,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
      [id, username, passwordHash, actor, now]
    ));
    return plainClone(value);
  }

  createSession(session) {
    this.sessions.set(session.id, {
      id: session.id,
      user: session.user,
      issuedAt: session.issuedAt,
      expiresAt: session.expiresAt,
      revokedAt: null,
    });
    return this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'sessions')} (id,"user",issued_at,expires_at,revoked_at)
       VALUES ($1,$2,$3,$4,NULL)
       ON CONFLICT (id) DO UPDATE SET "user"=EXCLUDED."user",issued_at=EXCLUDED.issued_at,expires_at=EXCLUDED.expires_at`,
      [session.id, session.user, session.issuedAt, session.expiresAt]
    ));
  }

  getSession(id) {
    return plainClone(this.sessions.get(id) || null);
  }

  revokeSession(id, revokedAt) {
    const session = this.sessions.get(id);
    if (session && session.revokedAt === null) {
      session.revokedAt = revokedAt;
      this.sessions.set(id, session);
      return this.queueWrite(() => this.pool.query(
        `UPDATE ${qTable(this.schema, 'sessions')} SET revoked_at=$1 WHERE id=$2`,
        [revokedAt, id]
      ));
    }
    return null;
  }

  revokeUserSessions(user, revokedAt) {
    let changed = 0;
    for (const [id, session] of this.sessions) {
      if (session.user === user && session.revokedAt === null) {
        session.revokedAt = revokedAt;
        this.sessions.set(id, session);
        changed += 1;
      }
    }
    if (changed) {
      return this.queueWrite(() => this.pool.query(
        `UPDATE ${qTable(this.schema, 'sessions')} SET revoked_at=$1 WHERE "user"=$2 AND revoked_at IS NULL`,
        [revokedAt, user]
      )).then(() => changed);
    }
    return changed;
  }

  pruneSessions(now) {
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now || (session.revokedAt !== null && session.revokedAt <= now - 24 * 60 * 60 * 1000)) {
        this.sessions.delete(id);
      }
    }
    return this.queueWrite(() => this.pool.query(
      `DELETE FROM ${qTable(this.schema, 'sessions')}
       WHERE expires_at <= $1 OR (revoked_at IS NOT NULL AND revoked_at <= $2)`,
      [now, now - 24 * 60 * 60 * 1000]
    ));
  }

  getAlertState(jobId) {
    return plainClone(this.jobAlerts.get(jobId) || null);
  }

  recordAlert(jobId, at, failures) {
    const value = { jobId, lastAlertAt: at, alertedAtFailures: failures };
    this.localRevision += 1;
    this.jobAlerts.set(jobId, value);
    this.queueWrite(() => this.pool.query(
      `INSERT INTO ${qTable(this.schema, 'job_alerts')} (job_id,last_alert_at,alerted_at_failures)
       VALUES ($1,$2,$3)
       ON CONFLICT (job_id) DO UPDATE SET last_alert_at=EXCLUDED.last_alert_at,alerted_at_failures=EXCLUDED.alerted_at_failures`,
      [jobId, at, failures]
    ));
  }

  clearAlert(jobId) {
    this.localRevision += 1;
    this.jobAlerts.delete(jobId);
    this.queueWrite(() => this.pool.query(
      `DELETE FROM ${qTable(this.schema, 'job_alerts')} WHERE job_id=$1`,
      [jobId]
    ));
  }

  pruneExecutions(cutoff, keepPerJob) {
    if (!Number.isSafeInteger(keepPerJob) || keepPerJob < 1) return;
    this.executions = this.executions.filter((execution) => execution.completedAt >= cutoff);
    const retained = new Set();
    const grouped = new Map();
    for (const execution of this.executions) {
      const rows = grouped.get(execution.jobId) || [];
      rows.push(execution);
      grouped.set(execution.jobId, rows);
    }
    for (const rows of grouped.values()) {
      rows.sort((left, right) => right.completedAt - left.completedAt);
      rows.slice(0, keepPerJob).forEach((execution) => retained.add(execution.operationId));
    }
    this.executions = this.executions.filter((execution) => retained.has(execution.operationId));
    // PostgreSQL decides what to delete from its own rows. The list held here lacks whatever other
    // processes have recorded since it was read, and deleting by it would erase their history.
    this.queueWrite(async () => {
      await this.pool.query(
        `DELETE FROM ${qTable(this.schema, 'executions')} WHERE completed_at < $1`,
        [cutoff]
      );
      await this.pool.query(
        `DELETE FROM ${qTable(this.schema, 'executions')} WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY job_id ORDER BY completed_at DESC, id DESC) AS position
             FROM ${qTable(this.schema, 'executions')}
           ) AS ranked
           WHERE position > $1
         )`,
        [keepPerJob]
      );
    });
  }

  snapshotTo(fileName) {
    const { createDatabaseFile } = require('./database');
    const catalog = this.getExecutionCatalog();
    const users = [...this.users.values()].map((user) => ({
      id: user.id,
      username: user.username,
      password_hash: user.passwordHash,
      role: user.role,
      is_active: user.active ? 1 : 0,
      revision: user.revision,
      created_by: user.createdBy,
      updated_by: user.updatedBy,
      created_at: user.createdAt,
      updated_at: user.updatedAt,
      last_login_at: user.lastLoginAt,
    }));
    createDatabaseFile(fileName, plainClone(this.jobs), catalog, users);
  }

  exportConfigurationSnapshot(fileName) {
    const { createDatabaseFile } = require('./database');
    const jobs = this.jobs.map((job) => {
      const copy = plainClone(job);
      delete copy.dependencies;
      return copy;
    });
    createDatabaseFile(fileName, jobs);
  }

  replaceDocuments(documents, catalog = null, userRecords = undefined) {
    this.localRevision += 1;
    this.jobs = plainClone(documents);
    this.queueWrite(async () => {
      await this.pool.query(`DELETE FROM ${qTable(this.schema, 'jobs')}`);
      for (const document of documents) {
        await this.pool.query(
          `INSERT INTO ${qTable(this.schema, 'jobs')} (id,document,created_at)
           VALUES ($1,$2::jsonb,$3)`,
          [document._id, document, Number.isFinite(document.created) ? document.created : 0]
        );
      }
    });
    if (catalog) {
      this.targets = new Map();
      for (const target of catalog.targets || []) {
        this.targets.set(target.id, {
          id: target.id,
          code: target.code,
          name: target.name,
          type: target.type,
          enabled: target.enabled === 1,
          capabilities: target.capabilities_json ? JSON.parse(target.capabilities_json) : {},
          healthStatus: target.health_status,
          agentVersion: target.agent_version,
          lastSeenAt: target.last_seen_at,
        });
      }
      this.environments = new Map();
      for (const environment of catalog.environments || []) {
        this.environments.set(environment.id, {
          id: environment.id,
          code: environment.code,
          name: environment.name,
          runtimeType: environment.runtime_type,
          targetId: environment.target_id,
          executablePath: environment.executable_path,
          defaultWorkingDirectory: environment.default_working_directory,
          description: environment.description,
          enabled: environment.enabled === 1,
          validationStatus: environment.validation_status,
          runtimeVersion: environment.runtime_version,
          validatedAt: environment.validated_at,
          revision: environment.revision,
          createdBy: environment.created_by,
          updatedBy: environment.updated_by,
          createdAt: environment.created_at,
          updatedAt: environment.updated_at,
        });
      }
      this.validations = new Map();
      for (const validation of catalog.validations || []) {
        const list = this.validations.get(validation.environment_id) || [];
        list.push({
          id: validation.id,
          actor: validation.actor,
          status: validation.status,
          message: validation.message,
          runtimeVersion: validation.runtime_version,
          validatedAt: validation.validated_at,
        });
        this.validations.set(validation.environment_id, list);
      }
      this.queueWrite(async () => {
        for (const target of catalog.targets || []) {
          await this.pool.query(
            `INSERT INTO ${qTable(this.schema, 'execution_targets')}
             (id,code,name,type,enabled,capabilities_json,health_status,agent_version,last_seen_at,created_at,updated_at)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code,name=EXCLUDED.name,type=EXCLUDED.type,
             enabled=EXCLUDED.enabled,capabilities_json=EXCLUDED.capabilities_json,health_status=EXCLUDED.health_status,
             agent_version=EXCLUDED.agent_version,last_seen_at=EXCLUDED.last_seen_at,updated_at=EXCLUDED.updated_at`,
            [target.id, target.code, target.name, target.type, target.enabled === 1,
              target.capabilities_json || '{}', target.health_status, target.agent_version,
              target.last_seen_at, target.created_at, target.updated_at]
          );
        }
        await this.pool.query(`DELETE FROM ${qTable(this.schema, 'environment_validation_history')}`);
        await this.pool.query(`DELETE FROM ${qTable(this.schema, 'execution_environments')}`);
        for (const environment of catalog.environments || []) {
          await this.pool.query(
            `INSERT INTO ${qTable(this.schema, 'execution_environments')}
             (id,code,name,runtime_type,target_id,executable_path,default_working_directory,description,
              enabled,validation_status,runtime_version,validated_at,revision,created_by,updated_by,created_at,updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code,name=EXCLUDED.name,runtime_type=EXCLUDED.runtime_type,
             target_id=EXCLUDED.target_id,executable_path=EXCLUDED.executable_path,
             default_working_directory=EXCLUDED.default_working_directory,description=EXCLUDED.description,
             enabled=EXCLUDED.enabled,validation_status=EXCLUDED.validation_status,
             runtime_version=EXCLUDED.runtime_version,validated_at=EXCLUDED.validated_at,
             revision=EXCLUDED.revision,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
            [environment.id, environment.code, environment.name, environment.runtime_type, environment.target_id,
              environment.executable_path, environment.default_working_directory, environment.description,
              environment.enabled === 1, environment.validation_status, environment.runtime_version,
              environment.validated_at, environment.revision, environment.created_by,
              environment.updated_by, environment.created_at, environment.updated_at]
          );
        }
        for (const validation of catalog.validations || []) {
          await this.pool.query(
            `INSERT INTO ${qTable(this.schema, 'environment_validation_history')}
             (id,environment_id,actor,status,message,runtime_version,validated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (id) DO NOTHING`,
            [validation.id, validation.environment_id, validation.actor, validation.status,
              validation.message, validation.runtime_version, validation.validated_at]
          );
        }
      });
    }
    if (userRecords !== undefined) {
      this.users = new Map();
      for (const user of userRecords || []) {
        this.users.set(user.id, {
          id: user.id,
          username: user.username,
          passwordHash: user.password_hash,
          role: user.role,
          active: user.is_active === 1,
          revision: user.revision,
          createdBy: user.created_by,
          updatedBy: user.updated_by,
          createdAt: user.created_at,
          updatedAt: user.updated_at,
          lastLoginAt: user.last_login_at,
        });
      }
      this.queueWrite(async () => {
        await this.pool.query(`DELETE FROM ${qTable(this.schema, 'sessions')}`);
        await this.pool.query(`DELETE FROM ${qTable(this.schema, 'users')}`);
        for (const user of userRecords || []) {
          await this.pool.query(
            `INSERT INTO ${qTable(this.schema, 'users')}
             (id,username,password_hash,role,is_active,revision,created_by,updated_by,created_at,updated_at,last_login_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [user.id, user.username, user.password_hash, user.role, user.is_active === 1,
              user.revision, user.created_by, user.updated_by, user.created_at,
              user.updated_at, user.last_login_at]
          );
        }
      });
    }
  }

  dropOrphanedRunState() {
    const ids = new Set(this.jobs.map((job) => job._id));
    this.executions = this.executions.filter((execution) => ids.has(execution.jobId));
    this.queueWrite(async () => {
      await this.pool.query(`DELETE FROM ${qTable(this.schema, 'executions')} WHERE NOT (job_id = ANY($1::text[]))`, [[...ids]]);
      await this.pool.query(`DELETE FROM ${qTable(this.schema, 'manual_runs')} WHERE NOT (job_id = ANY($1::text[]))`, [[...ids]]);
      await this.pool.query(`DELETE FROM ${qTable(this.schema, 'job_alerts')} WHERE NOT (job_id = ANY($1::text[]))`, [[...ids]]);
    });
  }

  compactDatafile(callback = () => {}) {
    queueMicrotask(callback);
  }

  getAllTasksForProcessCode() {
    return this.jobs;
  }
}

module.exports = { PostgreSqlDatastore };
