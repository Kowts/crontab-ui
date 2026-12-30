'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const OPERATION_ID = /^[0-9a-f-]{36}$/i;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const OUTPUTS = ['stdout', 'stderr'];

// Scheduled runs leave their notifications here for the service to send, because only the service
// has the SMTP credentials. A request holds the arguments of the mailer and a copy of the output:
// by the time it is sent, the task may have run again and replaced the original.
class MailQueue {
  constructor(dataDir, { maximum = 100 } = {}) {
    this.directory = path.join(dataDir, 'mail-queue');
    this.maximum = maximum;
  }

  file(operationId, extension) {
    return path.join(this.directory, `${operationId}.${extension}`);
  }

  // `outputs` maps stdout and stderr to the files to copy, when the task produced them.
  add(args, outputs = {}) {
    const operationId = args[1];
    if (!OPERATION_ID.test(operationId)) throw new Error('Invalid mail operation id');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (this.list().length >= this.maximum) {
      throw new Error(`The mail queue is full (${this.maximum}); check that the service is running`);
    }
    const temporary = this.file(operationId, `${crypto.randomUUID()}.tmp`);
    try {
      for (const name of OUTPUTS) {
        if (!outputs[name]) continue;
        fs.copyFileSync(outputs[name], this.file(operationId, name));
        fs.chmodSync(this.file(operationId, name), 0o600);
      }
      // The request appears last and complete, so the service never sees half of it.
      fs.writeFileSync(temporary, JSON.stringify({ args, queuedAt: Date.now() }), { mode: 0o600 });
      fs.renameSync(temporary, this.file(operationId, 'json'));
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      this.remove(operationId);
      throw error;
    }
  }

  list() {
    try {
      return fs.readdirSync(this.directory).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  read(operationId) {
    const request = JSON.parse(fs.readFileSync(this.file(operationId, 'json'), 'utf8'));
    const valid = OPERATION_ID.test(operationId) && Array.isArray(request?.args)
      && request.args.every((value) => typeof value === 'string' && value.length <= 4096 && !value.includes('\0'))
      && JOB_ID.test(request.args[0]) && request.args[1] === operationId;
    if (!valid) throw new Error('Invalid mail request');
    return request;
  }

  remove(operationId) {
    for (const extension of ['json', ...OUTPUTS]) fs.rmSync(this.file(operationId, extension), { force: true });
  }
}

// `send(args)` starts the mailer and returns its process. A request is removed when the mailer
// ends, whatever the outcome, which the mailer audits. If the service stops first, the request is
// still there and is sent on the next start.
function startMailDelivery({ queue, send, audit, intervalMs = 3000, concurrency = 3 }) {
  const active = new Set();
  let lastError = null;
  const deliver = (operationId) => {
    let request;
    try {
      request = queue.read(operationId);
    } catch (error) {
      queue.remove(operationId);
      audit({ operationId, type: 'mail', status: 'failed', reason: 'invalid_queue_entry', error: error.message });
      return;
    }
    active.add(operationId);
    const finish = () => {
      if (!active.has(operationId)) return;
      try {
        queue.remove(operationId);
        active.delete(operationId);
      } catch (error) {
        // It stays active, so that a request that cannot be removed is not sent again.
        audit({ operationId, type: 'mail', status: 'failed', reason: 'queue_cleanup', error: error.message });
      }
    };
    const child = send(request.args);
    child.once('close', finish);
    child.once('error', finish);
  };
  const check = () => {
    try {
      for (const operationId of queue.list()) {
        if (active.size >= concurrency) break;
        if (!active.has(operationId)) deliver(operationId);
      }
      lastError = null;
    } catch (error) {
      if (error.message !== lastError) audit({ type: 'mail', status: 'failed', reason: 'queue_unavailable', error: error.message });
      lastError = error.message;
    }
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { MailQueue, startMailDelivery };
