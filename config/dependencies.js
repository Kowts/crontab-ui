'use strict';

const DEPENDENCY_CONDITIONS = ['success', 'error', 'any'];
const DEPENDENCY_MODES = ['after', 'before'];
const MAX_DEPENDENCIES = 50;
const MAX_VALIDITY_MINUTES = 10080;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedInteger(value, name, min, max) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw Object.assign(new Error(`${name} must be an integer between ${min} and ${max}`), {
      statusCode: 422,
      code: 'DEPENDENCY_INVALID',
    });
  }
  return parsed;
}

function normaliseDependencies(dependencies) {
  if (dependencies === undefined || dependencies === null) return [];
  if (!Array.isArray(dependencies)) {
    throw Object.assign(new Error('Dependencies must be an array'), { statusCode: 422, code: 'DEPENDENCY_INVALID' });
  }
  if (dependencies.length > MAX_DEPENDENCIES) {
    throw Object.assign(new Error(`A task can have at most ${MAX_DEPENDENCIES} dependencies`), {
      statusCode: 422,
      code: 'DEPENDENCY_LIMIT',
    });
  }
  const seen = new Set();
  return dependencies.map((dependency) => {
    if (!isPlainObject(dependency)) {
      throw Object.assign(new Error('Dependency must be an object'), { statusCode: 422, code: 'DEPENDENCY_INVALID' });
    }
    const jobId = dependency.jobId || dependency._id;
    if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
      throw Object.assign(new Error('Dependency job id is invalid'), { statusCode: 422, code: 'DEPENDENCY_INVALID' });
    }
    if (seen.has(jobId)) {
      throw Object.assign(new Error('A task cannot contain duplicate dependencies'), {
        statusCode: 422,
        code: 'DEPENDENCY_DUPLICATE',
      });
    }
    seen.add(jobId);
    if (!DEPENDENCY_CONDITIONS.includes(dependency.condition)) {
      throw Object.assign(new Error('Dependency condition is invalid'), {
        statusCode: 422,
        code: 'DEPENDENCY_INVALID',
      });
    }
    if (!DEPENDENCY_MODES.includes(dependency.mode)) {
      throw Object.assign(new Error('Dependency mode is invalid'), {
        statusCode: 422,
        code: 'DEPENDENCY_INVALID',
      });
    }
    const validityRaw = dependency.validityMinutes;
    const validityMinutes = validityRaw === undefined || validityRaw === null || validityRaw === ''
      ? null
      : boundedInteger(validityRaw, 'Dependency validityMinutes', 1, MAX_VALIDITY_MINUTES);
    return { jobId, condition: dependency.condition, mode: dependency.mode, validityMinutes };
  });
}

function validateDependencyGraph(jobId, dependencies, jobs) {
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
    throw Object.assign(new Error('Job id is invalid'), { statusCode: 422, code: 'DEPENDENCY_INVALID' });
  }
  const knownIds = new Set((jobs || []).map((job) => job._id));
  knownIds.add(jobId);
  for (const dependency of dependencies) {
    if (!knownIds.has(dependency.jobId)) {
      throw Object.assign(new Error('Dependency references an unknown task'), {
        statusCode: 422,
        code: 'DEPENDENCY_UNKNOWN_JOB',
      });
    }
  }
  const graph = new Map();
  for (const job of jobs || []) {
    graph.set(job._id, (job.dependencies || []).map((dependency) => dependency.jobId));
  }
  graph.set(jobId, dependencies.map((dependency) => dependency.jobId));
  const visiting = new Set();
  const visited = new Set();
  function visit(node) {
    if (visiting.has(node)) {
      throw Object.assign(new Error('Dependency cycles are not allowed'), {
        statusCode: 422,
        code: 'DEPENDENCY_CYCLE',
      });
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dependencyId of graph.get(node) || []) {
      if (graph.has(dependencyId) || knownIds.has(dependencyId)) visit(dependencyId);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const node of graph.keys()) visit(node);
  return dependencies;
}

function terminalStatus(status) {
  return ['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'output_limit', 'blocked'].includes(status);
}

function evaluateDependencies(job, jobs, datastore, now = Date.now()) {
  const dependencies = Array.isArray(job?.dependencies) ? job.dependencies : [];
  if (!dependencies.length) return { satisfied: true, blocked: false, unmet: [], reason: null };
  const jobsById = new Map((jobs || []).map((item) => [item._id, item]));
  const dependentLast = datastore.getLatestExecution(job._id, { excludeBlocked: true });
  const unmet = [];
  for (const dependency of dependencies) {
    const prerequisite = jobsById.get(dependency.jobId);
    if (!prerequisite) {
      unmet.push({
        dependency,
        name: dependency.jobId,
        code: 'DEPENDENCY_UNKNOWN_JOB',
        message: 'The required task no longer exists.',
      });
      continue;
    }
    const cutoff = dependency.validityMinutes === null
      ? null
      : now - (dependency.validityMinutes * 60 * 1000);
    const latest = datastore.getLatestExecution(dependency.jobId, {
      excludeBlocked: true,
      since: cutoff,
    });
    if (!latest || !terminalStatus(latest.status) || latest.status === 'blocked') {
      unmet.push({
        dependency,
        name: prerequisite.name || prerequisite._id,
        code: 'DEPENDENCY_NO_RESULT',
        message: 'There is no eligible terminal result for the required task.',
      });
      continue;
    }
    const conditionMet = dependency.condition === 'success'
      ? latest.status === 'completed'
      : dependency.condition === 'error'
        ? latest.status !== 'completed'
        : latest.status !== 'blocked';
    if (!conditionMet) {
      unmet.push({
        dependency,
        name: prerequisite.name || prerequisite._id,
        code: 'DEPENDENCY_CONDITION',
        message: 'The required task result does not match the configured condition.',
      });
      continue;
    }
    if (dependency.validityMinutes === null && dependentLast) {
      const dependentStartedAt = Number.isSafeInteger(dependentLast.startedAt) ? dependentLast.startedAt : 0;
      if (latest.completedAt <= dependentStartedAt) {
        unmet.push({
          dependency,
          name: prerequisite.name || prerequisite._id,
          code: 'DEPENDENCY_TOO_OLD',
          message: 'The required result happened before the last execution of this task.',
        });
      }
    }
  }
  if (!unmet.length) return { satisfied: true, blocked: false, unmet: [], reason: null };
  const reason = {
    code: unmet[0].code,
    dependencyId: unmet[0].dependency.jobId,
    dependencyName: unmet[0].name,
    condition: unmet[0].dependency.condition,
    mode: unmet[0].dependency.mode,
    validityMinutes: unmet[0].dependency.validityMinutes,
    message: unmet[0].message,
  };
  return { satisfied: false, blocked: true, unmet, reason };
}

module.exports = {
  DEPENDENCY_CONDITIONS,
  DEPENDENCY_MODES,
  MAX_DEPENDENCIES,
  MAX_VALIDITY_MINUTES,
  normaliseDependencies,
  validateDependencyGraph,
  evaluateDependencies,
};
