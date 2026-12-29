'use strict';

const fs = require('fs');
const path = require('path');

const OPERATION_ID = /^[0-9a-f-]{36}$/i;

function processIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

class ActiveRunStore {
  constructor(directory, onError = () => {}) {
    this.directory = directory;
    this.onError = onError;
  }

  start(run) {
    if (!OPERATION_ID.test(run.operationId)) throw new Error('Invalid active execution operation id');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const destination = path.join(this.directory, `${run.operationId}.json`);
    const temporary = `${destination}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({
        operationId: run.operationId,
        jobId: run.jobId,
        trigger: run.trigger,
        status: 'running',
        startedAt: run.startedAt,
        pid: process.pid,
      }), { mode: 0o600 });
      fs.renameSync(temporary, destination);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  finish(operationId) {
    if (!OPERATION_ID.test(operationId)) return;
    fs.rmSync(path.join(this.directory, `${operationId}.json`), { force: true });
  }

  list(jobIds) {
    const requested = new Set(jobIds);
    let entries;
    try {
      entries = fs.readdirSync(this.directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
    const result = {};
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const filename = path.join(this.directory, entry.name);
      let run;
      try {
        run = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (!OPERATION_ID.test(run.operationId) || run.status !== 'running'
          || (run.trigger && !['scheduled', 'dependency'].includes(run.trigger))
          || !Number.isSafeInteger(run.startedAt) || run.startedAt < 0
          || !Number.isSafeInteger(run.pid) || run.pid <= 0) {
          throw new Error('Invalid active execution marker');
        }
      } catch (error) {
        this.onError(error, filename);
        continue;
      }
      if (!processIsRunning(run.pid)) {
        fs.rmSync(filename, { force: true });
        continue;
      }
      if (!requested.has(run.jobId) || (result[run.jobId]?.startedAt || 0) >= run.startedAt) continue;
      result[run.jobId] = {
        operationId: run.operationId,
        jobId: run.jobId,
        trigger: run.trigger || 'scheduled',
        status: run.status,
        startedAt: run.startedAt,
      };
    }
    return result;
  }
}

module.exports = { ActiveRunStore };
