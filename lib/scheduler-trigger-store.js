'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

// The last time the scheduler called each task, and how far that call got. It is kept in files, not
// in the database, because its purpose is to explain runs that never reached the database.
//   triggered: called; still in progress, or the runner was killed before it could finish
//   finished:  the outcome is in the execution history
//   rejected:  the task did not start
//   unknown:   the task may have run, but its outcome was not recorded
class SchedulerTriggerStore {
  constructor(dataDir) {
    this.directory = path.join(dataDir, 'scheduler-triggers');
  }

  write(jobId, trigger) {
    if (!JOB_ID.test(jobId)) throw new Error('Invalid job id');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const destination = path.join(this.directory, `${jobId}.json`);
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(trigger), { mode: 0o600 });
      fs.renameSync(temporary, destination);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  read(jobId) {
    if (!JOB_ID.test(jobId)) return null;
    try {
      const trigger = JSON.parse(fs.readFileSync(path.join(this.directory, `${jobId}.json`), 'utf8'));
      return Number.isSafeInteger(trigger?.triggeredAt) ? trigger : null;
    } catch (_error) {
      return null;
    }
  }

  remove(jobId) {
    if (JOB_ID.test(jobId)) fs.rmSync(path.join(this.directory, `${jobId}.json`), { force: true });
  }

  // Native cron offers no health check. A recent call is the evidence that it is working.
  lastTriggeredAt() {
    let names;
    try {
      names = fs.readdirSync(this.directory);
    } catch (_error) {
      return null;
    }
    const times = names.filter((name) => name.endsWith('.json'))
      .map((name) => this.read(name.slice(0, -5))?.triggeredAt).filter(Boolean);
    return times.length ? Math.max(...times) : null;
  }
}

module.exports = { SchedulerTriggerStore };
