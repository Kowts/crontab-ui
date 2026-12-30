'use strict';

/* global describe, it, expect, beforeEach, afterEach */
const { randomUUID } = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createDatabaseFile } = require('../lib/database');
const { MailQueue, startMailDelivery } = require('../lib/mail-queue');

const root = path.join(__dirname, '..');

async function until(predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('Emails of scheduled runs', () => {
  let dataDir;

  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-mail-queue-')); });
  afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it('are sent by the service, each with the output of its own run', async () => {
    const messages = [];
    const smtp = net.createServer((socket) => {
      let data = null;
      let buffer = '';
      socket.write('220 test\r\n');
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (data) {
            if (line !== '.') { data.push(line); continue; }
            messages.push(data.join('\n'));
            data = null;
            socket.write('250 queued\r\n');
          } else if (line === 'DATA') {
            data = [];
            socket.write('354 go\r\n');
          } else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));

    const counter = path.join(dataDir, 'counter.js');
    fs.writeFileSync(counter, `const fs = require('fs'); const file = __filename + '.count';
      const run = fs.existsSync(file) ? 2 : 1; fs.writeFileSync(file, ''); console.log('output of run ' + run); process.exit(5);`);
    createDatabaseFile(path.join(dataDir, 'crontab.db'), [{
      _id: 'nightly', name: 'Nightly', command: `"${process.execPath}" "${counter}"`, schedule: '0 1 * * *',
      saved: true, stopped: false, mailing: { profileId: 'ops', policy: 'always', alertCooldownMinutes: 0 },
    }]);

    const names = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'windir', 'SystemDrive'];
    const cronEnvironment = {
      ...Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
      CRON_DB_PATH: dataDir,
    };
    let service;
    try {
      // Both runs end while the service is stopped.
      for (let run = 0; run < 2; run += 1) {
        expect(spawnSync(process.execPath, [path.join(root, 'bin/crontab-ui-runner.js'), 'nightly'], { env: cronEnvironment }).status).toBe(1);
      }
      const queue = new MailQueue(dataDir);
      expect(queue.list()).toHaveLength(2);
      expect(messages).toEqual([]);

      service = spawn(process.execPath, [path.join(root, 'bootstrap.js')], {
        env: {
          ...cronEnvironment, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', CSRF_SECRET: 'x'.repeat(40),
          MAIL_PROFILES_JSON: JSON.stringify({ ops: {
            transporter: `smtp://127.0.0.1:${smtp.address().port}`,
            from: 'ui@example.test', to: 'ops@example.test',
          } }),
        },
        stdio: 'ignore',
      });
      await until(() => messages.length === 2 && queue.list().length === 0);
    } finally {
      if (service) {
        service.kill('SIGKILL');
        await new Promise((resolve) => service.once('close', resolve));
      }
      smtp.close();
    }

    for (const run of [1, 2]) {
      const attachment = Buffer.from(`output of run ${run}\n`).toString('base64');
      expect(messages.filter((message) => message.includes(attachment) && message.includes('failed'))).toHaveLength(1);
    }
    expect(fs.readdirSync(path.join(dataDir, 'mail-queue'))).toEqual([]);
    const mail = fs.readFileSync(path.join(dataDir, 'logs', 'operations.jsonl'), 'utf8').trim().split('\n')
      .map(JSON.parse).filter((event) => event.type === 'mail');
    expect(mail.map((event) => event.status).sort()).toEqual(['completed', 'completed', 'queued', 'queued']);
    expect(new Set(mail.map((event) => event.operationId)).size).toBe(2);
  }, 60000);

  it('discards damaged requests, limits simultaneous mailers and sends each request once', () => {
    const queue = new MailQueue(dataDir);
    const events = [];
    const sent = [];
    fs.mkdirSync(queue.directory);
    fs.writeFileSync(path.join(queue.directory, `${randomUUID()}.json`), '{');
    fs.writeFileSync(path.join(queue.directory, `${randomUUID()}.json`), JSON.stringify({ args: ['../job', randomUUID()] }));
    for (let index = 0; index < 3; index += 1) queue.add(['job', randomUUID(), 'failed', '1', '1', '']);
    const options = {
      queue, concurrency: 2, intervalMs: 60000, audit: (event) => events.push(event),
      send(args) { const child = new EventEmitter(); sent.push({ args, child }); return child; },
    };
    startMailDelivery(options)();
    expect(sent).toHaveLength(2);
    sent[0].child.emit('error', new Error('spawn'));
    sent[0].child.emit('close', null);
    sent[1].child.emit('close', 0);
    // A later start sends only what is left.
    startMailDelivery(options)();
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(({ args }) => args[1])).size).toBe(3);
    sent[2].child.emit('close', 0);
    expect(queue.list()).toEqual([]);
    expect(events.every((event) => event.reason === 'invalid_queue_entry')).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses more requests than the limit and leaves nothing behind', () => {
    const queue = new MailQueue(dataDir, { maximum: 1 });
    queue.add(['job', randomUUID(), 'blocked']);
    expect(() => queue.add(['job', randomUUID(), 'blocked'])).toThrow('mail queue is full');
    expect(() => new MailQueue(dataDir).add(['job', randomUUID(), 'failed'], { stdout: path.join(dataDir, 'missing') })).toThrow();
    expect(fs.readdirSync(queue.directory)).toHaveLength(1);
  });
});
