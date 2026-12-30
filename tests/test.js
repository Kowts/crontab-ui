'use strict';

/* global describe, it, expect, beforeAll, beforeEach, afterAll, afterEach */
const rawRequest = require('supertest');
const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const cronstrue = require('cronstrue/i18n');
const {
  SqliteDatastore,
  createDatabaseFile,
  isSqliteFile,
  readJobsFromFile,
  readUsersFromFile,
} = require('../lib/database');
const Database = require('better-sqlite3');

const testDbPath = path.join(os.tmpdir(), `crontab-ui-test-${Date.now()}`);
fs.mkdirSync(testDbPath, { recursive: true });
fs.mkdirSync(path.join(testDbPath, 'logs'), { recursive: true });

process.env.CRON_DB_PATH = testDbPath;
process.env.CRON_PATH = testDbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.NODE_ENV = 'test';
process.env.AUTH_PROVIDER = 'env';
delete process.env.BASIC_AUTH_USERS_JSON;
delete process.env.BASIC_AUTH_USER;
delete process.env.BASIC_AUTH_PWD;
delete process.env.AUTHZ_ROLE_MAP_JSON;
process.env.CSRF_SECRET = 'test-csrf-secret-with-at-least-32-characters';
process.env.MAIL_PROFILES_JSON = JSON.stringify({
  operations: {
    transporter: 'smtps://mailer:password@smtp.example.test',
    from: 'crontab@example.test',
    to: 'operations@example.test',
  },
});

const testCsrfNonce = 'test-csrf-nonce';
const testCsrfToken = `${testCsrfNonce}.${crypto.createHmac('sha256', process.env.CSRF_SECRET)
  .update(testCsrfNonce).digest('base64url')}`;

function withCsrf(client) {
  for (const method of ['post', 'put', 'patch', 'delete']) {
    const original = client[method].bind(client);
    client[method] = (...args) => original(...args)
      .set('Cookie', `crontab_ui_csrf=${encodeURIComponent(testCsrfToken)}`)
      .set('X-CSRF-Token', testCsrfToken);
  }
  const originalPost = client.post.bind(client);
  client.post = (url, ...args) => {
    const testRequest = originalPost(url, ...args);
    if (url !== '/save') return testRequest;
    const originalSend = testRequest.send.bind(testRequest);
    testRequest.send = (body) => {
      if (body && typeof body === 'object' && (body._id === -1 || body._id === '-1')
        && !Object.hasOwn(body, 'process_code')) {
        body = { ...body, process_code: `TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}` };
      }
      if (body && typeof body === 'object'
        && typeof body._id === 'string'
        && /^[A-Za-z0-9_-]{1,64}$/.test(body._id)
        && !Object.hasOwn(body, 'process_code')) {
        body = { ...body, process_code: `TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}` };
      }
      return originalSend(body);
    };
    return testRequest;
  };
  return client;
}

function request(target) {
  return withCsrf(rawRequest(target));
}

request.agent = (target) => withCsrf(rawRequest.agent(target));

const { createApp, startServer } = require('../app');
const crontab = require('../crontab');
const { requireRole, validateRoleAssignments } = require('../middleware/authorization');
const setupAuth = require('../middleware/auth');
const { configuredUsers } = setupAuth;
const { getProfile } = require('../config/mail-profiles');
const { execute, executeStructured } = require('../execution');
const { parseEnvironment } = require('../config/environment');
const { buildTaskEnvironment, configuredTaskEnvironmentNames } = require('../config/task-environment');
const { createReloadCoordinator, schedulerEnvironment } = require('../scheduler');
const { collectOutputAttachments } = require('../bin/crontab-ui-mailer');
const { validateAllProfiles, validateProfileId } = require('../config/mail-profiles');
const { categoriseFailure } = require('../config/mail-probe');
const { validateProductionTransport } = require('../config/transport');
const { validateEnvironmentPayload, validateEnvironmentFilters } = require('../config/execution-environments');
const { validateStructuredTask } = require('../config/structured-tasks');
const {
  configuredTrustedOwnerUids,
  prepareStructuredExecution,
  probeExecutionEnvironment,
} = require('../lib/structured-execution');
const { signAgentRequest, verifyAgentRequest } = require('../lib/agent-protocol');
const { resolveTask, validateAgentPolicy } = require('../lib/local-agent-policy');
const { LocalAgentStore } = require('../lib/agent-store');
const { LocalAgentClient } = require('../lib/agent-client');
const { createAgentServer } = require('../agent/server');
const { prepareNativeCgroupRoot } = require('../lib/agent-cgroups');
const { migrateLegacyUsers } = require('../lib/user-migration');
const { hashPassword, verifyPassword, isValidDigestFormat, identifyForeignDigest } = require('../config/passwords');
const { normaliseMailing, failureAlertDue } = require('../config/alert-policy');
const { useBoundedNumber, requireBoundedNumber, useCommandTimeoutMs } = require('../config/limits');
const { canAccessJob, requireSaveAccess, canManageTasks } = require('../middleware/job-authorization');
const csrfProtection = require('../middleware/csrf');

// Requiring app.js must not build an application, so the shared instance used
// by the HTTP suite is created explicitly here. Every other test builds its own.
const app = createApp();

describe('Execution environment validation', () => {
  it('accepts destination paths only when absolute and normalised', () => {
    expect(validateEnvironmentPayload({
      code: 'python-etl-main', name: 'Python ETL', runtime_type: 'python', target_id: 'ubuntu-local',
      executable_path: '/opt/etl/main-env/bin/python', default_working_directory: '/opt/etl',
    })).toMatchObject({ executablePath: '/opt/etl/main-env/bin/python', targetId: 'ubuntu-local' });
    expect(validateEnvironmentPayload({
      code: 'python-native-main', name: 'Python nativo', runtime_type: 'python', target_id: 'native-local',
      executable_path: '/opt/etl/main-env/bin/python',
    })).toMatchObject({ targetId: 'native-local' });
    for (const executablePath of ['python', '/opt/../bin/python', '/opt//python', '/opt/etl\\python', '/opt/etl\npython']) {
      expect(() => validateEnvironmentPayload({
        code: 'python-etl-main', name: 'Python ETL', runtime_type: 'python', target_id: 'ubuntu-local', executable_path: executablePath,
      })).toThrow();
    }
    expect(() => validateEnvironmentPayload({ revision: 1 }, { partial: true })).toThrow('At least one environment field');
    expect(() => validateEnvironmentFilters({ limit: '101' })).toThrow('Invalid pagination');
    expect(configuredTrustedOwnerUids('1000, 1001')).toEqual([1000, 1001]);
    expect(() => configuredTrustedOwnerUids('root')).toThrow('trusted UID policy is invalid');
    expect(() => configuredTrustedOwnerUids('1000,,1001')).toThrow('trusted UID policy is invalid');
  });
});

describe('Ubuntu agent startup delegation', () => {
  it('prepares the empty delegated parent before opening state and uses it for execution groups', () => {
    const calls = [];
    const stop = new Error('stop before real agent startup');
    const context = {
      module: { exports: {} },
      process: {
        platform: 'linux', getuid: () => 994,
        env: { CRONTAB_UI_AGENT_HMAC_SECRET: 'ab'.repeat(32) },
      },
      Buffer,
      require(name) {
        if (name === 'fs') return {
          lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, uid: 0, mode: 0o640 }),
          readFileSync: () => '{}',
        };
        if (name === 'path') return path;
        if (name === '../lib/local-agent-policy') return { validateAgentPolicy: () => ({
          memory_max_bytes: 67108864, cpu_quota_percent: 25, pids_max: 8,
        }) };
        if (name === '../lib/agent-store') return {
          LocalAgentStore: class { constructor() { calls.push('store'); } },
        };
        if (name === '../agent/server') return {};
        if (name === '../lib/agent-cgroups') return {
          prepareNativeCgroupRoot() {
            calls.push('delegation');
            return '/sys/fs/cgroup/system.slice/crontab-ui-agent.service';
          },
          CgroupManager: class {
            constructor(options) {
              calls.push(options);
              throw stop;
            }
          },
        };
        throw new Error(`Unexpected dependency: ${name}`);
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../bin/crontab-ui-agent.js'), 'utf8'), context);
    expect(() => context.module.exports.start()).toThrow(stop);
    expect(calls).toEqual(['delegation', 'store', {
      root: '/sys/fs/cgroup/system.slice/crontab-ui-agent.service',
      memoryMaxBytes: 67108864, cpuQuotaPercent: 25, pidsMax: 8,
    }]);
  });
});

describe('Native systemd cgroup delegation', () => {
  let directory;
  let root;
  let options;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-native-cgroup-'));
    const mountRoot = path.join(directory, 'cgroups');
    root = path.join(mountRoot, 'system.slice', 'crontab-ui.service');
    fs.mkdirSync(path.join(root, 'crontab-ui-supervisor'), { recursive: true });
    const procFile = path.join(directory, 'membership');
    fs.writeFileSync(procFile, '0::/system.slice/crontab-ui.service/crontab-ui-supervisor\n');
    fs.writeFileSync(path.join(root, 'cgroup.controllers'), 'cpu memory pids\n');
    fs.writeFileSync(path.join(root, 'cgroup.subtree_control'), '\n');
    fs.writeFileSync(path.join(root, 'cgroup.procs'), '');
    options = { procFile, mountRoot };
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it('enables missing controllers in the empty service parent, not the supervisor subgroup', () => {
    expect(prepareNativeCgroupRoot(options)).toBe(root);
    expect(fs.readFileSync(path.join(root, 'cgroup.subtree_control'), 'utf8')).toBe('+cpu +memory +pids');
    expect(fs.existsSync(path.join(root, 'crontab-ui-supervisor', 'cgroup.subtree_control'))).toBe(false);
    expect(fs.readFileSync(options.procFile, 'utf8')).toContain('/crontab-ui-supervisor');
  });

  it('preserves existing controllers and leaves an already enabled parent unchanged', () => {
    const controlFile = path.join(root, 'cgroup.subtree_control');
    fs.writeFileSync(controlFile, 'cpu io\n');
    prepareNativeCgroupRoot(options);
    expect(fs.readFileSync(controlFile, 'utf8')).toBe('+memory +pids');
    // A normal file does not implement the kernel's additive controller interface.
    fs.writeFileSync(controlFile, 'cpu io memory pids\n');
    expect(prepareNativeCgroupRoot(options)).toBe(root);
    expect(fs.readFileSync(controlFile, 'utf8')).toBe('cpu io memory pids\n');
  });

  it.each([
    '/system.slice/crontab-ui.service',
    '/system.slice/cron.service/worker',
    '/system.slice/not-a-service/crontab-ui-supervisor',
  ])('refuses membership outside the dedicated service subgroup: %s', (membership) => {
    fs.writeFileSync(options.procFile, `0::${membership}\n`);
    expect(() => prepareNativeCgroupRoot(options)).toThrow('DelegateSubgroup=crontab-ui-supervisor');
    expect(fs.readFileSync(path.join(root, 'cgroup.subtree_control'), 'utf8')).toBe('\n');
  });

  it('refuses to activate controllers in a populated parent', () => {
    fs.writeFileSync(path.join(root, 'cgroup.procs'), '123\n');
    expect(() => prepareNativeCgroupRoot(options)).toThrow('must contain no processes');
    expect(fs.readFileSync(path.join(root, 'cgroup.subtree_control'), 'utf8')).toBe('\n');
  });

  it('reports missing controllers and unreadable cgroup state without attempting activation', () => {
    fs.writeFileSync(path.join(root, 'cgroup.controllers'), 'cpu pids\n');
    expect(() => prepareNativeCgroupRoot(options)).toThrow('memory controller is not available');
    fs.unlinkSync(path.join(root, 'cgroup.controllers'));
    expect(() => prepareNativeCgroupRoot(options)).toThrow('Unable to inspect');
    expect(fs.readFileSync(path.join(root, 'cgroup.subtree_control'), 'utf8')).toBe('\n');
  });

  it('surfaces a failed activation rather than treating delegation as ready', () => {
    const controlFile = path.join(root, 'cgroup.subtree_control');
    fs.writeFileSync(controlFile, 'cpu\n');
    const source = fs.readFileSync(path.join(__dirname, '../lib/agent-cgroups.js'), 'utf8');
    const context = { module: { exports: {} }, require: (name) => name === 'fs'
      ? { ...fs, writeFileSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }
      : require(name), process };
    vm.runInNewContext(source, context);
    expect(() => context.module.exports.prepareNativeCgroupRoot(options)).toThrow('controllers: EACCES');
    expect(fs.readFileSync(controlFile, 'utf8')).toBe('cpu\n');
  });

});

describe('Structured process execution', () => {
  it('passes argument boundaries exactly without invoking a shell', async () => {
    const expected = ['value with spaces', 'quote "inside"', ''];
    const args = ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...expected];
    const result = await new Promise((resolve, reject) => {
      executeStructured(process.execPath, args, {
        timeoutMs: 5000, maxOutputBytes: 4096, env: process.env, cwd: process.cwd(),
      }, (error, output) => error ? reject(error) : resolve(output));
    });
    expect(JSON.parse(result.stdout.toString('utf8'))).toEqual(expected);
    expect(result.exitCode).toBe(0);
  });
});

describe('Structured task validation', () => {
  const validTask = {
    environment_id: 'a7e8f74f-9459-4ad0-9a68-2dce2c4a0f40',
    script_path: '/opt/etl/main.py',
    working_directory: '/opt/etl',
    arguments: ['--date', '2026-11', 'value with spaces', ''],
    timeout_ms: 60000,
    environment_variables: {},
  };

  it('accepts JSON argument arrays and rejects shell-like or unrestricted inputs', () => {
    expect(validateStructuredTask(validTask, 120000).arguments).toEqual(validTask.arguments);
    expect(() => validateStructuredTask({ ...validTask, script_path: '/opt/../etc/passwd' }, 120000)).toThrow();
    expect(() => validateStructuredTask({ ...validTask, arguments: '--date 2026-11' }, 120000)).toThrow();
    expect(() => validateStructuredTask({ ...validTask, environment_variables: { PYTHONPATH: '/tmp' } }, 120000)).toThrow();
    expect(() => validateStructuredTask({ ...validTask, timeout_ms: 120001 }, 120000)).toThrow();
  });
});

describe('Structured execution policy', () => {
  it('fails closed for missing agents and unvalidated container environments', () => {
    expect(() => prepareStructuredExecution({ structured_execution: {} }, {
      id: 'host-env', enabled: true, targetId: 'ubuntu-local', validationStatus: 'valid',
    })).toThrow(expect.objectContaining({ statusCode: 503, code: 'EXECUTOR_UNAVAILABLE' }));
    expect(() => prepareStructuredExecution({ structured_execution: {} }, {
      id: 'container-env', enabled: true, targetId: 'container-local', validationStatus: 'pending',
    })).toThrow(expect.objectContaining({ statusCode: 409, code: 'ENVIRONMENT_NOT_VALIDATED' }));
    expect(() => prepareStructuredExecution({ structured_execution: {} }, {
      id: 'native-env', enabled: true, targetId: 'native-local', validationStatus: 'valid',
    })).toThrow(expect.objectContaining({ statusCode: 503 }));
    probeExecutionEnvironment({ targetId: 'ubuntu-local' }, (error) => {
      expect(error).toMatchObject({ statusCode: 503, code: 'EXECUTOR_UNAVAILABLE' });
    });
  });
});

describe('Native trusted group paths', () => {
  let policy;
  let files;
  let options;
  let environment;
  let job;

  beforeEach(() => {
    files = new Map();
    function entry(filename, mode, uid = 0, gid = 0, kind = 'directory') {
      files.set(filename, {
        mode, uid, gid, dev: 1, ino: files.size + 1, size: 10, mtimeMs: 1,
        isDirectory: () => kind === 'directory', isFile: () => kind === 'file',
        isSymbolicLink: () => kind === 'link',
      });
    }
    ['/', '/opt', '/usr', '/usr/bin', '/usr/local', '/usr/local/libexec'].forEach((name) => entry(name, 0o755));
    ['/opt/etl', '/opt/etl/venv', '/opt/etl/venv/bin', '/opt/etl/jobs'].forEach((name) => entry(name, 0o2775, 1001, 1003));
    entry('/opt/etl/venv/bin/python', 0o777, 1001, 1003, 'link');
    entry('/usr/bin/python3.12', 0o755, 0, 0, 'file');
    entry('/usr/local/libexec/exec-wrapper', 0o755, 0, 0, 'file');
    entry('/opt/etl/jobs/main.py', 0o664, 1001, 1003, 'file');
    const fakeFs = {
      constants: fs.constants,
      realpathSync(filename) {
        if (!files.has(filename)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return filename === '/opt/etl/venv/bin/python' ? '/usr/bin/python3.12' : filename;
      },
      statSync(filename) {
        const stat = files.get(filename);
        if (stat?.denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (!stat) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return stat;
      },
      lstatSync(filename) { return this.statSync(filename); },
      accessSync(filename) { this.statSync(filename); },
    };
    const context = {
      module: { exports: {} },
      process: { platform: 'linux', env: {}, getuid: () => 1001 },
      setTimeout, clearTimeout,
      require(name) {
        if (name === 'fs') return fakeFs;
        if (name === 'path') return path.posix;
        if (name === './agent-cgroups') return {
          prepareNativeCgroupRoot: () => '/sys/fs/cgroup/test.service',
          CgroupManager: class { constructor(settings) { this.root = settings.root; } },
        };
        if (name === 'child_process') return {
          spawn() {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            setImmediate(() => { child.stdout.emit('data', Buffer.from('Python 3.12\n')); child.emit('close', 0); });
            return child;
          },
        };
        return require(name);
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/structured-execution.js'), 'utf8'), context);
    policy = context.module.exports;
    options = {
      trustedOwnerUids: '1001', trustedGroupGids: '1003', groupWritableRoots: '/opt/etl',
      scriptRoots: '/opt/etl', executables: '/usr/bin/python3.12',
      wrapperPath: '/usr/local/libexec/exec-wrapper', maximumTimeoutMs: 10000,
    };
    environment = {
      id: 'env', enabled: true, validationStatus: 'valid', targetId: 'native-local',
      executablePath: '/opt/etl/venv/bin/python', runtimeType: 'python',
    };
    job = { structured_execution: { script_path: '/opt/etl/jobs/main.py', arguments: [], timeout_ms: 10000 } };
  });

  it('accepts an explicitly trusted shared venv and script for Native Linux in validation and dispatch', async () => {
    const plan = policy.prepareStructuredExecution(job, environment, options);
    expect(plan).toMatchObject({
      executable: '/opt/etl/venv/bin/python', args: ['/opt/etl/jobs/main.py'], cwd: '/opt/etl/jobs',
      cgroupManager: { root: '/sys/fs/cgroup/test.service' },
    });
    const result = await new Promise((resolve, reject) => policy.probeExecutionEnvironment(
      environment, (error, output) => error ? reject(error) : resolve(output), options,
    ));
    expect(result.runtimeVersion).toBe('Python 3.12');
  });

  it('uses the composed run-parameter arguments instead of the stored ones when supplied', () => {
    const parameterised = { structured_execution: { ...job.structured_execution, arguments: ['--verbose'] } };
    expect(policy.prepareStructuredExecution(parameterised, environment, options).args)
      .toEqual(['/opt/etl/jobs/main.py', '--verbose']);
    expect(policy.prepareStructuredExecution(parameterised, environment, {
      ...options, arguments: ['--verbose', '--date', '2026-11-15', '--delete'],
    }).args).toEqual(['/opt/etl/jobs/main.py', '--verbose', '--date', '2026-11-15', '--delete']);
    expect(() => policy.prepareStructuredExecution(parameterised, environment, { ...options, arguments: '--delete' }))
      .toThrow('Structured task arguments are invalid');
    expect(() => policy.prepareStructuredExecution(parameterised, environment, { ...options, arguments: ['a\0b'] }))
      .toThrow('Structured task arguments are invalid');
  });

  it('says which path is missing or not accessible, without the path itself', () => {
    const failure = (changes, target = environment) => {
      try {
        policy.prepareStructuredExecution({ structured_execution: { ...job.structured_execution, ...changes } }, target, options);
      } catch (error) {
        return { message: error.message, code: error.code, statusCode: error.statusCode };
      }
      return null;
    };
    expect(failure({ script_path: '/opt/etl/jobs/other.py' })).toEqual({
      message: 'The script path does not exist', code: 'SCRIPT_PATH_NOT_FOUND', statusCode: 422,
    });
    expect(failure({ script_path: '/opt/etl/jobs/main.py /var/backups --days 14' })).toEqual({
      message: 'The script path does not exist. It seems to include arguments; add each one with "Add argument"',
      code: 'SCRIPT_PATH_NOT_FOUND', statusCode: 422,
    });
    expect(failure({ working_directory: '/opt/etl/missing' })).toMatchObject({
      message: 'The working directory does not exist', code: 'WORKING_DIRECTORY_NOT_FOUND',
    });
    expect(failure({}, { ...environment, executablePath: '/opt/etl/venv/bin/python4' })).toMatchObject({ code: 'RUNTIME_PATH_NOT_FOUND' });
    expect(failure({ script_path: '/opt/etl/jobs' })).toMatchObject({ message: 'The script path is not a file' });
    files.get('/opt/etl/jobs/main.py').denied = true;
    expect(failure({})).toMatchObject({ message: 'The service account cannot access the script path', code: 'SCRIPT_PATH_NOT_ACCESSIBLE' });
  });

  it('names the fields that start or end with a space', () => {
    const browser = { $: () => {}, document: { addEventListener() {}, getElementById: () => null } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), browser);
    browser.i18n = require('../config/i18n').dictionaries.en;
    const named = (...values) => [...browser.fieldsWithOuterSpace(...values)];
    expect(named('/opt/app/main.py', '/opt/app', ['/var/backups', '--days', 'two words', ''])).toEqual([]);
    expect(named('/opt/app/main.py ', '', [' /var/backups', '--days', '14\t']))
      .toEqual(['Script path', 'Argument 1', 'Argument 3']);
    expect(named('/opt/app/main.py', '/opt/app ', [' '])).toEqual([browser.i18n.workingDirectory, 'Argument 1']);
  });

  it('recognises arguments after the script by the same rule in the form and on the server', () => {
    const browser = { $: () => {}, document: { addEventListener() {}, getElementById: () => null } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), browser);
    const { scriptPathHasArguments } = require('../config/structured-tasks');
    for (const [value, expected] of [
      ['/opt/app/main.py /var/backups --days 14', true], ['/opt/app/main.py 14', true], ['/opt/app/tool --verbose', true],
      ['/opt/app/main.py', false], ['/opt/my scripts/main.py', false], ['/opt/app-2/tool', false], ['', false],
    ]) {
      expect(scriptPathHasArguments(value), value).toBe(expected);
      expect(browser.scriptPathHasArguments(value), value).toBe(expected);
    }
  });

  it('keeps group-write rejected by default and never applies the exception to container-local', () => {
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, trustedGroupGids: '', groupWritableRoots: '',
    })).toThrow('unsafe permissions');
    expect(() => policy.prepareStructuredExecution(job, { ...environment, targetId: 'container-local' }, options))
      .toThrow('unsafe permissions');
  });

  it.each(['/opt/etl', '/opt/etl/venv/bin', '/opt/etl/jobs/main.py'])('rejects untrusted group-write at %s', (filename) => {
    files.get(filename).gid = 1004;
    expect(() => policy.prepareStructuredExecution(job, environment, options)).toThrow(/unsafe.*permissions/);
  });

  it.each(['/opt/etl', '/opt/etl/venv/bin', '/opt/etl/jobs/main.py'])('always rejects world-write at %s', (filename) => {
    files.get(filename).mode |= 0o002;
    expect(() => policy.prepareStructuredExecution(job, environment, options)).toThrow(/unsafe.*permissions/);
  });

  it('does not exempt paths outside the group-write roots or bypass owner and executable allowlists', () => {
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, groupWritableRoots: '/opt/etl/jobs',
    })).toThrow('unsafe permissions');
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, trustedOwnerUids: '',
    })).toThrow('unsafe permissions');
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, executables: '/usr/local/libexec/exec-wrapper',
    })).toThrow('executable allowlist');
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, scriptRoots: '/opt/etl/venv',
    })).toThrow('outside the configured roots');
  });

  it('does not treat a similarly prefixed sibling directory as a trusted root', () => {
    files.set('/opt/etl-other', files.get('/opt/etl/jobs'));
    files.set('/opt/etl-other/main.py', files.get('/opt/etl/jobs/main.py'));
    expect(() => policy.prepareStructuredExecution({
      structured_execution: { ...job.structured_execution, script_path: '/opt/etl-other/main.py' },
    }, environment, { ...options, scriptRoots: '/opt/etl,/opt/etl-other' })).toThrow('unsafe permissions');
  });

  it.each([
    { trustedGroupGids: 'etl-team' }, { trustedGroupGids: '1003,,1004' },
    { trustedGroupGids: '-1' }, { trustedGroupGids: '9007199254740992' },
    { trustedGroupGids: '' }, { groupWritableRoots: '' }, { groupWritableRoots: '/' },
    { groupWritableRoots: '/opt/etl/../etl' }, { groupWritableRoots: '/missing' },
  ])('fails closed for invalid group configuration %j', (changes) => {
    expect(() => policy.prepareStructuredExecution(job, environment, { ...options, ...changes }))
      .toThrow(expect.objectContaining({ statusCode: 503, code: 'EXECUTOR_POLICY_INVALID' }));
  });

  it('requires canonical directory roots rather than executable symlinks', () => {
    expect(() => policy.prepareStructuredExecution(job, environment, {
      ...options, groupWritableRoots: '/opt/etl/venv/bin/python',
    })).toThrow('existing canonical directories');
  });
});

describe('Local agent request authentication', () => {
  it('authenticates the exact body and rejects stale signed requests', () => {
    const secret = Buffer.alloc(32, 19);
    const body = JSON.stringify({ operation: 'health', protocol_version: 1 });
    const signed = signAgentRequest(secret, body, 100000, 'a7e8f74f-9459-4ad0-9a68-2dce2c4a0f40');
    const headers = { timestamp: String(signed.timestamp), nonce: signed.nonce, signature: signed.signature };
    expect(verifyAgentRequest(secret, body, headers, { now: 100001 })).toBe(true);
    expect(verifyAgentRequest(secret, `${body} `, headers, { now: 100001 })).toBe(false);
    expect(verifyAgentRequest(secret, body, headers, { now: 140001 })).toBe(false);
  });

  it('sends signed requests over a local socket without a TCP listener', async () => {
    const secret = Buffer.alloc(32, 27);
    const socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\crontab-ui-agent-test-${crypto.randomUUID()}`
      : path.join(os.tmpdir(), `crontab-ui-agent-test-${crypto.randomUUID()}.sock`);
    const server = require('http').createServer((incoming, response) => {
      const chunks = [];
      incoming.on('data', (chunk) => chunks.push(chunk));
      incoming.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const headers = {
          timestamp: incoming.headers['x-agent-timestamp'],
          nonce: incoming.headers['x-agent-nonce'],
          signature: incoming.headers['x-agent-signature'],
        };
        const authenticated = verifyAgentRequest(secret, body, headers);
        response.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(authenticated ? { status: 'online', transport: 'local-socket' } : { error: 'invalid' }));
      });
    });
    try {
      await new Promise((resolve) => server.listen(socketPath, resolve));
      const client = new LocalAgentClient({ secret, socketPath });
      await expect(client.health()).resolves.toMatchObject({ status: 'online', transport: 'local-socket' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
    }
  });

  it('reconciles a lost submit response by operation ID without resubmitting', async () => {
    const secret = Buffer.alloc(32, 31);
    const socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\crontab-ui-agent-reconcile-${crypto.randomUUID()}`
      : path.join(os.tmpdir(), `crontab-ui-agent-reconcile-${crypto.randomUUID()}.sock`);
    const operationId = crypto.randomUUID();
    let submits = 0;
    const server = require('http').createServer((incoming, response) => {
      const chunks = [];
      incoming.on('data', (chunk) => chunks.push(chunk));
      incoming.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const authenticated = verifyAgentRequest(secret, body, {
          timestamp: incoming.headers['x-agent-timestamp'],
          nonce: incoming.headers['x-agent-nonce'],
          signature: incoming.headers['x-agent-signature'],
        });
        if (!authenticated) return response.writeHead(401).end();
        if (incoming.url === '/v1/submit-execution') {
          submits += 1;
          response.socket.destroy();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ operation_id: operationId, status: 'completed', exit_code: 0 }));
      });
    });
    try {
      await new Promise((resolve) => server.listen(socketPath, resolve));
      const client = new LocalAgentClient({ secret, socketPath });
      const result = await client.submitExecution({ operation_id: operationId });
      expect(result).toMatchObject({ accepted: true, existing: true, execution: { status: 'completed' } });
      expect(submits).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
    }
  });

  it('reconciles an HTTP 503 after persistence without submitting twice', async () => {
    const secret = Buffer.alloc(32, 37);
    const socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\crontab-ui-agent-503-${crypto.randomUUID()}`
      : path.join(os.tmpdir(), `crontab-ui-agent-503-${crypto.randomUUID()}.sock`);
    const operationId = crypto.randomUUID();
    let submits = 0;
    const server = require('http').createServer((incoming, response) => {
      const chunks = [];
      incoming.on('data', (chunk) => chunks.push(chunk));
      incoming.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const authenticated = verifyAgentRequest(secret, body, {
          timestamp: incoming.headers['x-agent-timestamp'],
          nonce: incoming.headers['x-agent-nonce'],
          signature: incoming.headers['x-agent-signature'],
        });
        if (!authenticated) return response.writeHead(401).end();
        if (incoming.url === '/v1/submit-execution') {
          submits += 1;
          response.writeHead(503, { 'Content-Type': 'application/json' });
          return response.end(JSON.stringify({ error: 'EXECUTOR_START_FAILED', message: 'start failed' }));
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ operation_id: operationId, status: 'failed', error_code: 'EXECUTOR_START_FAILED' }));
      });
    });
    try {
      await new Promise((resolve) => server.listen(socketPath, resolve));
      const client = new LocalAgentClient({ secret, socketPath });
      const result = await client.submitExecution({ operation_id: operationId });
      expect(result).toMatchObject({ accepted: true, existing: true, execution: { status: 'failed' } });
      expect(submits).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
    }
  });
});

describe('Local agent UDS service', () => {
  it('authenticates health requests and rejects replayed nonces', async () => {
    const secret = Buffer.alloc(32, 41);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-agent-service-'));
    const socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\crontab-ui-agent-service-${crypto.randomUUID()}`
      : path.join(directory, 'agent.sock');
    const store = new LocalAgentStore({ filename: path.join(directory, 'agent.db') });
    const policy = { agent_id: 'ubuntu-local', max_concurrent: 1, environments: {} };
    const agent = createAgentServer({
      cgroups: { create() {}, kill() {}, remove() {} },
      logDirectory: path.join(directory, 'logs'),
      policy,
      secret,
      socketPath,
      store,
      wrapperPath: '/unused',
    });
    const server = agent.listen();
    const nonce = crypto.randomUUID();
    const timestamp = Date.now();
    const body = '{}';
    const signature = signAgentRequest(secret, body, timestamp, nonce).signature;

    function signedRequest(pathname) {
      return new Promise((resolve, reject) => {
        const request = require('http').request({
          socketPath,
          path: pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Agent-Timestamp': String(timestamp),
            'X-Agent-Nonce': nonce,
            'X-Agent-Signature': signature,
          },
        }, (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        request.once('error', reject);
        request.end(body);
      });
    }

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      await expect(signedRequest('/v1/health')).resolves.toMatchObject({ status: 200, body: { status: 'online' } });
      await expect(signedRequest('/v1/health')).resolves.toMatchObject({ status: 409, body: { error: 'AGENT_REPLAY_REJECTED' } });
    } finally {
      await new Promise((resolve) => agent.close(resolve));
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])('waits for cgroup cleanup after a log stream error (cleanup failure=%s)', async (cleanupFails) => {
    const secret = Buffer.alloc(32, 53);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-agent-stream-'));
    const socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\crontab-ui-agent-stream-${crypto.randomUUID()}`
      : path.join(directory, 'agent.sock');
    const store = new LocalAgentStore({ filename: path.join(directory, 'agent.db') });
    const operationId = crypto.randomUUID();
    const policy = {
      agent_id: 'ubuntu-local', max_concurrent: 1, max_timeout_ms: 60000,
      max_output_bytes: 4096, log_retention_days: 30,
      environments: {
        'python-etl-main': {
          revision: 1, runtime_type: 'python', executable: '/opt/python',
          executable_realpath: '/usr/bin/python3', executable_owner_uids: [0],
          tasks: {
            'task-1': {
              script_path: '/opt/jobs/task.py', working_directory: '/opt/jobs',
              script_owner_uids: [0], working_directory_owner_uids: [0],
              argument_patterns: ['^--date$', '^\\d{4}-\\d{2}$'], max_timeout_ms: 60000,
            },
          },
        },
      },
    };
    const child = new EventEmitter();
    child.pid = Number.MAX_SAFE_INTEGER;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const streams = [];
    const cgroupEvents = [];
    let finishCleanup;
    const agent = createAgentServer({
      cgroups: {
        root: '/cgroup',
        create() { return { name: 'execution-test', directory: '/cgroup/execution-test' }; },
        kill() { cgroupEvents.push('kill'); },
        remove() {
          cgroupEvents.push('remove');
          return new Promise((resolve, reject) => {
            finishCleanup = () => cleanupFails
              ? reject(Object.assign(new Error('cleanup denied'), { code: 'CGROUP_CLEANUP_FAILED' }))
              : resolve(true);
          });
        },
      },
      createWriteStream() {
        const stream = new EventEmitter();
        stream.closed = false;
        stream.destroyed = false;
        stream.writableFinished = false;
        stream.write = () => true;
        stream.end = () => {
          stream.writableFinished = true;
          stream.closed = true;
          stream.emit('finish');
        };
        stream.destroy = () => { stream.destroyed = true; stream.closed = true; };
        streams.push(stream);
        return stream;
      },
      fileStat(filename) { return { path: filename, realPath: filename, fingerprint: 'f'.repeat(64) }; },
      logDirectory: path.join(directory, 'logs'),
      policy,
      secret,
      socketPath,
      spawnProcess() { return child; },
      store,
      wrapperPath: '/unused',
      killGraceMs: 10,
    });
    const server = agent.listen();
    const body = JSON.stringify({
      operation_id: operationId, task_id: 'task-1', environment_code: 'python-etl-main', environment_revision: 1,
      script_path: '/opt/jobs/task.py', working_directory: '/opt/jobs', arguments: ['--date', '2026-11'], timeout_ms: 60000,
    });
    const signed = signAgentRequest(secret, body);

    function submit() {
      return new Promise((resolve, reject) => {
        const request = require('http').request({
          socketPath, path: '/v1/submit-execution', method: 'POST',
          headers: {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
            'X-Agent-Timestamp': String(signed.timestamp), 'X-Agent-Nonce': signed.nonce,
            'X-Agent-Signature': signed.signature,
          },
        }, (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        request.once('error', reject);
        request.end(body);
      });
    }

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      await expect(submit()).resolves.toMatchObject({ status: 202, body: { accepted: true } });
      streams[0].emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cgroupEvents).toContain('kill');
      child.emit('close', 1, null);
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.getOperation(operationId).status).toBe('running');
      expect(cgroupEvents).toContain('remove');
      finishCleanup();
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.getOperation(operationId)).toMatchObject({
        status: 'failed', errorCode: cleanupFails ? 'CGROUP_CLEANUP_FAILED' : 'OUTPUT_PERSISTENCE_FAILED',
      });
      if (cleanupFails) {
        expect(fs.readFileSync(path.join(directory, 'logs', 'agent-audit.jsonl'), 'utf8'))
          .toContain('"operation":"execution_cgroup_cleanup_failed"');
      }
    } finally {
      await new Promise((resolve) => agent.close(resolve));
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Local agent execution policy', () => {
  const policy = {
    version: 1,
    agent_id: 'ubuntu-local',
    max_concurrent: 2,
    max_timeout_ms: 1800000,
    max_output_bytes: 1048576,
    log_retention_days: 30,
    memory_max_bytes: 536870912,
    cpu_quota_percent: 100,
    pids_max: 64,
    environments: {
      'python-etl-main': {
        revision: 1,
        runtime_type: 'python',
        executable: '/opt/etl/venv/bin/python',
        executable_realpath: '/usr/bin/python3.12',
        executable_owner_uids: [0],
        tasks: {
          'task-1': {
            script_path: '/opt/etl/jobs/monthly.py',
            working_directory: '/opt/etl/jobs',
            script_owner_uids: [0],
            working_directory_owner_uids: [0],
            argument_patterns: ['^--date$', '^\\d{4}-\\d{2}$'],
            max_timeout_ms: 900000,
          },
        },
      },
    },
  };

  it('requires an exact task mapping, runtime revision and approved argv', () => {
    validateAgentPolicy(policy);
    const requestBody = {
      environment_code: 'python-etl-main', environment_revision: 1, task_id: 'task-1',
      script_path: '/opt/etl/jobs/monthly.py', working_directory: '/opt/etl/jobs',
      arguments: ['--date', '2026-11'], timeout_ms: 60000,
    };
    expect(resolveTask(policy, requestBody).task.script_path).toBe(requestBody.script_path);
    expect(() => resolveTask(policy, { ...requestBody, task_id: 'other' })).toThrow();
    expect(() => resolveTask(policy, { ...requestBody, environment_revision: 2 })).toThrow();
    expect(() => resolveTask(policy, { ...requestBody, arguments: ['--delete', '2026-11'] })).toThrow();
    expect(() => resolveTask(policy, { ...requestBody, executable: '/bin/sh' })).toThrow();
  });
});

describe('Local agent durable state', () => {
  it('persists nonces, idempotent operations and unknown state across restart', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-agent-store-'));
    const filename = path.join(directory, 'agent.db');
    let store = new LocalAgentStore({ filename });
    const operation = {
      operationId: 'a7e8f74f-9459-4ad0-9a68-2dce2c4a0f40', fingerprint: 'f'.repeat(64),
      taskId: 'task-1', environmentCode: 'python-etl-main', environmentRevision: 1, maxConcurrent: 2, now: 100,
    };
    try {
      expect(store.recordNonce(operation.operationId, 100)).toBe(true);
      expect(store.recordNonce(operation.operationId, 101)).toBe(false);
      expect(store.acceptOperation(operation)).toMatchObject({ existing: false });
      expect(store.acceptOperation(operation)).toMatchObject({ existing: true });
      expect(() => store.acceptOperation({ ...operation, fingerprint: 'a'.repeat(64) })).toThrow(expect.objectContaining({ statusCode: 409 }));
      expect(store.setRunning(operation.operationId, { pid: 123, stdoutPath: '/opaque/out', stderrPath: '/opaque/err' })).toBe(true);
      store.close();
      store = new LocalAgentStore({ filename });
      expect(store.markActiveUnknown(200)).toBe(1);
      expect(store.getOperation(operation.operationId)).toMatchObject({ status: 'unknown', terminationReason: 'agent_restart' });
      expect(store.acceptOperation(operation)).toMatchObject({ existing: true, execution: { status: 'unknown' } });
      expect(store.pruneCompleted(1000)).toBe(0);
      expect(store.getOperation(operation.operationId)).toMatchObject({ status: 'unknown' });
    } finally {
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Execution environment API', () => {
  it('registers native-local separately and leaves execution unavailable without host policy', async () => {
    const originalRoots = process.env.STRUCTURED_EXECUTION_ROOTS;
    const originalExecutables = process.env.STRUCTURED_EXECUTION_EXECUTABLES;
    const originalWrapper = process.env.STRUCTURED_EXECUTION_CGROUP_WRAPPER;
    delete process.env.STRUCTURED_EXECUTION_ROOTS;
    delete process.env.STRUCTURED_EXECUTION_EXECUTABLES;
    delete process.env.STRUCTURED_EXECUTION_CGROUP_WRAPPER;
    try {
      const created = await request(app).post('/api/execution-environments').send({
        code: `native-python-${crypto.randomUUID().slice(0, 8)}`,
        name: 'Python nativo de teste', runtime_type: 'python', target_id: 'native-local',
        executable_path: '/opt/etl/main-env/bin/python', default_working_directory: '/opt/etl',
      }).expect(201);
      expect((await request(app).get('/api/execution-targets').expect(200)).body)
        .toContainEqual(expect.objectContaining({ id: 'native-local', type: 'native_local' }));
      await request(app).post(`/api/execution-environments/${created.body.id}/validate`).send({})
        .expect(503).expect(({ body }) => expect(body.validation_status).toBe('unavailable'));
    } finally {
      if (originalRoots === undefined) delete process.env.STRUCTURED_EXECUTION_ROOTS;
      else process.env.STRUCTURED_EXECUTION_ROOTS = originalRoots;
      if (originalExecutables === undefined) delete process.env.STRUCTURED_EXECUTION_EXECUTABLES;
      else process.env.STRUCTURED_EXECUTION_EXECUTABLES = originalExecutables;
      if (originalWrapper === undefined) delete process.env.STRUCTURED_EXECUTION_CGROUP_WRAPPER;
      else process.env.STRUCTURED_EXECUTION_CGROUP_WRAPPER = originalWrapper;
    }
  });

  it('creates, updates, disables, validates and lists a catalog entry without running it', async () => {
    const page = await request(app).get('/execution-environments').expect(200);
    expect(page.text).toContain('id="execution-environments-table"');
    expect(page.text).toContain('data-environment-tab="review"');
    expect(page.text).toContain('id="environment-confirm-modal"');

    const code = `python-${crypto.randomUUID().slice(0, 8)}`;
    const created = await request(app).post('/api/execution-environments').send({
      code, name: 'Python ETL de teste', runtime_type: 'python', target_id: 'ubuntu-local',
      executable_path: '/opt/etl/main-env/bin/python',
    }).expect(201);
    const { id } = created.body;
    expect(created.body).toMatchObject({ code, revision: 1, validation_status: 'pending' });

    const taskPayload = {
      _id: '-1', process_code: 'TEST-STRUCTURED-CATALOG', name: 'Structured catalog task', schedule: '0 2 * * *', logging: false, mailing: {},
      execution_mode: 'structured',
      structured_execution: {
        environment_id: id, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
        arguments: ['--date', '2026-11', ''], timeout_ms: 60000, environment_variables: {},
      },
    };
    await request(app).post('/save').send(taskPayload).expect(200);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    const structuredJob = jobs.find((job) => job.name === taskPayload.name);
    expect(structuredJob).toMatchObject({ execution_mode: 'structured', structured_execution: taskPayload.structured_execution });
    expect(structuredJob.command).toBeUndefined();
    expect((await request(app).get(`/api/execution-environments/${id}/tasks`).expect(200)).body)
      .toContainEqual(expect.objectContaining({
        id: structuredJob._id,
        process_code: 'TEST-STRUCTURED-CATALOG',
        name: taskPayload.name,
        schedule: taskPayload.schedule,
        stopped: false,
      }));
    await request(app).post('/runjob').send({ _id: structuredJob._id }).expect(503);
    const scheduledError = await new Promise((resolve) => crontab.runjob(structuredJob._id, (_error, _result) => resolve(_error)));
    expect(scheduledError).toMatchObject({ statusCode: 503, code: 'EXECUTOR_UNAVAILABLE' });
    expect(crontab.getExecutionPanel(structuredJob).history).toHaveLength(0);
    await request(app).post('/remove').send({ _id: structuredJob._id }).expect(200);

    const update = await request(app).patch(`/api/execution-environments/${id}`).send({
      revision: 1, executable_path: '/opt/etl/main-env/bin/python3',
    }).expect(200);
    expect(update.body).toMatchObject({ revision: 2, validation_status: 'pending' });
    await request(app).patch(`/api/execution-environments/${id}`).send({ revision: 1, name: 'stale' }).expect(409);
    await request(app).post(`/api/execution-environments/${id}/disable`).send({ revision: 2 }).expect(200);
    await request(app).post(`/api/execution-environments/${id}/enable`).send({ revision: 3 }).expect(200);
    await request(app).post(`/api/execution-environments/${id}/validate`).send({}).expect(503);

    const listed = await request(app).get('/api/execution-environments?target_id=ubuntu-local').expect(200);
    expect(listed.body.items.some((environment) => environment.id === id)).toBe(true);
    const validations = await request(app).get(`/api/execution-environments/${id}/validations`).expect(200);
    expect(validations.body[0]).toMatchObject({ status: 'unavailable', actor: 'local' });
    expect((await request(app).get('/api/execution-targets').expect(200)).body).toHaveLength(3);
  });

  it('deletes an environment only after all linked tasks are removed', async () => {
    const code = `python-delete-${crypto.randomUUID().slice(0, 8)}`;
    const created = await request(app).post('/api/execution-environments').send({
      code, name: 'Temporary Python environment', runtime_type: 'python', target_id: 'ubuntu-local',
      executable_path: '/opt/etl/main-env/bin/python',
    }).expect(201);
    const taskPayload = {
      _id: '-1', process_code: 'TEST-ENV-DELETION', name: 'Environment deletion dependency', schedule: '0 3 * * *', logging: false, mailing: {},
      execution_mode: 'structured',
      structured_execution: {
        environment_id: created.body.id, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
        arguments: [], timeout_ms: 60000, environment_variables: {},
      },
    };
    await request(app).post('/save').send(taskPayload).expect(200);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    const linkedTask = jobs.find((job) => job.name === taskPayload.name);
    await request(app).delete(`/api/execution-environments/${created.body.id}`)
      .send({ revision: created.body.revision + 1 }).expect(409);
    await request(app).delete(`/api/execution-environments/${created.body.id}`)
      .send({ revision: created.body.revision }).expect(409);
    await request(app).post('/remove').send({ _id: linkedTask._id }).expect(200);
    await request(app).delete(`/api/execution-environments/${created.body.id}`)
      .send({ revision: created.body.revision }).expect(204);
    await request(app).get(`/api/execution-environments/${created.body.id}`).expect(404);
  });

  it('denies catalog writes to authenticated viewers', async () => {
    const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
    const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ viewer: 'viewer-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ viewer: 'viewer' });
    try {
      const protectedApp = createApp();
      const client = request.agent(protectedApp);
      await client.post('/login').send({ username: 'viewer', password: 'viewer-secret' }).expect(302);
      await client.post('/api/execution-environments').send({}).expect(403);
    } finally {
      if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
      else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
      if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
      else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    }
  });
});

describe('Crontab UI', () => {
  describe('Publication status tooltips', () => {
    it.each([
      ['en', true, false, 'job-state-published', 'publishedToService'],
      ['pt', true, false, 'job-state-published', 'publishedToService'],
      ['en', false, false, 'job-state-local', 'localOnly'],
      ['pt', false, false, 'job-state-local', 'localOnly'],
      ['en', true, true, 'job-state-local', 'localOnly'],
      ['pt', true, true, 'job-state-local', 'localOnly'],
    ])('renders an icon-only translated status for %s, saved=%s, review=%s', (locale, saved, needsPublishReview, stateClass, labelKey) => {
      const source = fs.readFileSync(path.join(__dirname, '../views/index.ejs'), 'utf8');
      const start = source.indexOf('<div class="job-name-row">');
      const template = source.slice(start, source.indexOf('</div>', start) + '</div>'.length);
      const { translate } = require('../config/i18n');
      const label = translate(locale, labelKey);
      const html = require('ejs').render(template, {
        crontab: { saved, needsPublishReview, name: 'Tráfego Mediador - Fraude' },
        t: (key) => translate(locale, key),
      });
      expect(html).toContain('<div class="job-name-row">');
      expect(html).toContain('<strong>Tráfego Mediador - Fraude</strong>');
      expect(html.indexOf(stateClass)).toBeLessThan(html.indexOf('<strong>'));
      expect(html).toContain(`job-state-icon ${stateClass}`);
      expect(html).toContain(`title="${label}"`);
      expect(html).toContain(`aria-label="${label}"`);
      expect(html).toContain('role="img" tabindex="0"');
      expect(html).toContain('data-bs-toggle="tooltip" data-bs-placement="top"');
      expect(html).toContain('aria-hidden="true"></i></span>');
      expect(html).not.toContain(`>${label}</span>`);
    });
  });

  describe('Task list filters', () => {
    const source = fs.readFileSync(path.join(__dirname, '../views/index.ejs'), 'utf8');

    it.each([
      [null, 'never'], [{ status: 'completed' }, 'success'], [{ status: 'running' }, 'running'],
      [{ status: 'blocked' }, 'blocked'], [{ status: 'failed' }, 'error'], [{ status: 'timeout' }, 'error'],
      [{ status: 'interrupted' }, 'error'],
    ])('classifies the last run %j as %s', (lastRun, expected) => {
      const line = source.split('\n').find((entry) => entry.includes('function lastResult'));
      const html = require('ejs').render(`${line}<%= lastResult(job) %>`, { job: { lastRun } });
      expect(html.trim()).toBe(expected);
    });

    it('exposes translated last-run, schedule and publication filters', () => {
      const { dictionaries } = require('../config/i18n');
      const keys = ['filterLastRun', 'filterSchedule', 'filterPublication', 'filterAll', 'filterSuccess', 'filterError',
        'filterNeverRun', 'filterEnabled', 'filterPublished', 'filterClear', 'dataSearch', 'dataPageSize'];
      Object.values(dictionaries).forEach((dictionary) => keys.forEach((key) => expect(dictionary[key]).toBeTruthy()));
      ['result', 'state', 'publication'].forEach((name) => expect(source).toContain(`data-job-filter="${name}"`));
      expect(source).toContain('data-last-result="<%= lastResult(crontab) %>"');
    });

    it('accepts a task search passed by dashboard links and exposes the active filter reset', () => {
      const script = fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8');
      expect(script).toContain("taskSearchParams.get('q')");
      expect(script).toContain("row.dataset.id !== taskFilterId");
      expect(script).toContain('mainTable.search(initialTaskFilter).draw()');
      expect(script).toContain("mainTable.on('search.dt', updateFilterReset)");
      expect(script).toContain("url.searchParams.delete('task')");
      expect(script).toContain("url.searchParams.delete('q')");
      expect(script).toContain('refreshTaskRunStates(mainTable)');
      expect(script).toContain("row.dataset.dependencyState !== 'blocked' && row.dataset.lastResult !== 'blocked'");
      expect(script).toContain('updateTaskRunState(jobId, run)');
      expect(script).toContain("job.lastRun.trigger === 'manual'");
      expect(script).toContain('trackManualRun(item.id, item.last_run.operationId');
    });
  });

  describe('Cron schedule tooltip', () => {
    it('hides the human description in the table and exposes it through a keyboard-focusable tooltip', () => {
      const source = fs.readFileSync(path.join(__dirname, '../views/index.ejs'), 'utf8');
      const start = source.indexOf('<td class="schedule-cell">');
      const end = source.indexOf('</td>', start) + '</td>'.length;
      const { translate } = require('../config/i18n');
      const html = require('ejs').render(source.slice(start, end), {
        crontab: {
          schedule: '0 0 1-7 * 6', human: 'At 12:00 AM, between day 1 and 7 of the month, and on Saturday',
          next: '2026-10-10T00:00:00.000Z',
        },
        t: (key) => translate('en', key),
      });

      expect(html).toContain('0 0 1-7 * 6</span>');
      expect(html).toContain('data-bs-toggle="tooltip"');
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('At 12:00 AM, between day 1 and 7 of the month, and on Saturday');
      expect(html).not.toContain('<small');
    });
  });

  describe('Execution history pagination', () => {
    function createPanel() {
      const elements = {};
      const createElement = () => ({
        children: [],
        classList: { remove() {} },
        appendChild(child) { this.children.push(child); },
        set textContent(value) { this.children = []; this.text = value; },
        get textContent() { return this.text; },
      });
      const state = { options: [], initialized: false, destroyed: 0 };
      const jquery = () => ({
        DataTable(options) {
          if (options) { state.options.push(options); state.initialized = true; }
          return { destroy() { state.initialized = false; state.destroyed += 1; } };
        },
      });
      jquery.fn = { dataTable: { isDataTable: () => state.initialized } };
      const context = {
        $: jquery,
        document: {
          addEventListener() {},
          createElement,
          getElementById(id) { elements[id] ||= createElement(); return elements[id]; },
        },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), context);
      context.i18n = require('../config/i18n').dictionaries.en;
      return { context, elements, state };
    }

    function history(count) {
      return Array.from({ length: count }, (_, index) => ({
        completedAt: 1_700_000_000_000 - index * 60_000,
        trigger: 'scheduled', status: 'completed', durationMs: index + 1, exitCode: 0,
      }));
    }

    it('paginates recent executions with translated counts and preserves server order', () => {
      const { context, elements, state } = createPanel();
      context.renderExecutions({ history: history(11), consecutiveFailures: 0 });
      const options = state.options[0];
      expect(options).toMatchObject({ pageLength: 5, lengthMenu: [5, 10, 25, 50], searching: false, ordering: false });
      expect(options.language.info).toBe('Showing _START_ to _END_ of _TOTAL_ executions');
      expect(elements['executions-body'].children.map((row) => row.children[3].textContent))
        .toEqual(Array.from({ length: 11 }, (_, index) => `${index + 1} ms`));
      let hidden;
      let pages = 3;
      const pager = { classList: { toggle(_name, value) { hidden = value; } } };
      const api = { table: () => ({ container: () => ({ querySelector: () => pager }) }), page: { info: () => ({ pages }) } };
      options.drawCallback.call({ api: () => api });
      expect(hidden).toBe(false);
      pages = 1;
      options.drawCallback.call({ api: () => api });
      expect(hidden).toBe(true);
      expect(elements['executions-empty'].hidden).toBe(true);
    });

    it('resets the table between tasks and removes pagination for empty history', () => {
      const { context, elements, state } = createPanel();
      context.renderExecutions({ history: history(11), consecutiveFailures: 0 });
      context.i18n = require('../config/i18n').dictionaries.pt;
      context.renderExecutions({ history: history(1), consecutiveFailures: 0 });
      expect(state.destroyed).toBe(1);
      expect(state.options[1].language.info).toBe('A mostrar _START_ a _END_ de _TOTAL_ execuções');
      expect(elements['executions-body'].children).toHaveLength(1);
      context.renderExecutions({ history: [], consecutiveFailures: 0 });
      expect(state.destroyed).toBe(2);
      expect(state.initialized).toBe(false);
      expect(state.options).toHaveLength(2);
      expect(elements['executions-body'].children).toHaveLength(0);
      expect(elements['executions-empty'].hidden).toBe(false);
    });

    it('shows an active execution as running from its start time', () => {
      const { context, elements } = createPanel();
      context.renderExecutions({
        lastRun: { status: 'running', startedAt: 1_700_000_000_000 },
        history: [],
        consecutiveFailures: 0,
      });
      expect(elements['executions-summary'].children[3].textContent)
        .toBe(new Date(1_700_000_000_000).toLocaleString());
      expect(elements['executions-summary'].children[5].textContent).toBe('Running');
    });

    it('shows effective timeout and runner identity, without inventing legacy metadata', () => {
      const { context, elements } = createPanel();
      const runs = history(2);
      runs[0].runtime = { timeoutMs: 7200000, version: '0.5.2', hostname: 'worker-1', pid: 123, codeHash: 'a'.repeat(64) };
      context.renderExecutions({ history: runs, consecutiveFailures: 0 });
      const rows = elements['executions-body'].children;
      expect(rows[0].children[5].textContent).toBe('120m 0s');
      expect(rows[0].children[6].textContent).toBe('—');
      expect(rows[0].children[7].textContent).toContain('0.5.2 @ worker-1 (PID 123)');
      expect(rows[0].children[7].title).toBe('SHA-256: ' + 'a'.repeat(64));
      expect(rows[1].children[5].textContent).toBe('unavailable');
      runs[0].runtime.timeoutMs = 0;
      context.renderExecutions({ history: runs, consecutiveFailures: 0 });
      expect(elements['executions-body'].children[0].children[5].textContent).toBe('Unlimited');
    });
  });

  describe('Crontab inspection controls', () => {
    it('defaults to installed, ignores stale responses and clears data on failure', () => {
      const elements = {};
      const requests = [];
      const jquery = () => {};
      jquery.get = (url, success) => {
        const pending = { url, success };
        requests.push(pending);
        return { fail(handler) { pending.fail = handler; } };
      };
      const context = {
        $: jquery,
        document: { addEventListener() {}, getElementById(id) {
          elements[id] ||= { textContent: '', classList: { toggle() {} }, setAttribute() {} };
          return elements[id];
        } },
        bootstrap: { Modal: { getOrCreateInstance: () => ({ show() {} }) } },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), context);
      context.i18n = require('../config/i18n').dictionaries.en;
      context.routes = { installed_crontab: '/installed', preview_crontab: '/intended' };
      context.previewCrontab();
      expect(requests[0].url).toBe('/installed');
      requests[0].success({ content: '# installed', confirmed: false });
      expect(elements['preview-crontab-status'].textContent).toBe('Scheduler reload not confirmed');
      context.previewCrontab('intended');
      context.previewCrontab();
      requests[1].success('# stale intended');
      expect(elements['preview-crontab-content'].textContent).toBe('');
      requests[2].success({ content: '# installed again', confirmed: true });
      expect(elements['preview-crontab-content'].textContent).toBe('# installed again');
      context.previewCrontab();
      requests[3].fail();
      expect(elements['preview-crontab-content'].textContent).toBe('');
      expect(elements['copy-crontab'].disabled).toBe(true);
      expect(elements['preview-crontab-status'].textContent).toBe('The installed schedule could not be read.');
    });
  });

  describe('Execution runtime migration', () => {
    it('preserves legacy history and round-trips optional runtime metadata after reopening', () => {
      const file = path.join(testDbPath, 'runtime-migration.db');
      let datastore = new SqliteDatastore({ filename: file });
      const run = { operationId: 'legacy-runtime', jobId: 'runtime-job', trigger: 'scheduled', status: 'completed', startedAt: 1, completedAt: 2 };
      try {
        datastore.createExecution(run);
        datastore.database.exec('ALTER TABLE executions DROP COLUMN runtime_metadata');
        datastore.close();
        datastore = new SqliteDatastore({ filename: file });
        expect(datastore.listExecutions(run.jobId, 10)[0].runtime).toBeNull();
        const runtime = { timeoutMs: 0, version: '0.5.2', hostname: 'test-host', pid: 42, codeHash: 'b'.repeat(64) };
        datastore.createExecution({ ...run, operationId: 'current-runtime', completedAt: 3, runtime });
        datastore.close();
        datastore = new SqliteDatastore({ filename: file });
        expect(datastore.listExecutions(run.jobId, 10)[0].runtime).toEqual(runtime);
        expect(datastore.listLatestExecutions()[0].runtime).toEqual(runtime);
      } finally {
        datastore.close();
        fs.rmSync(file, { force: true });
      }
    });

    it('aggregates dashboard executions only for the requested tasks and period', () => {
      const file = path.join(testDbPath, `dashboard-executions-${crypto.randomUUID()}.db`);
      const datastore = new SqliteDatastore({ filename: file });
      try {
        datastore.createExecution({
          operationId: 'dashboard-success', jobId: 'dashboard-visible', trigger: 'scheduled',
          status: 'completed', startedAt: 19_990, completedAt: 20_000, durationMs: 1000,
        });
        datastore.createExecution({
          operationId: 'dashboard-failure', jobId: 'dashboard-visible', trigger: 'manual',
          status: 'failed', startedAt: 19_000, completedAt: 19_500, durationMs: 2000,
        });
        datastore.createExecution({
          operationId: 'dashboard-hidden', jobId: 'dashboard-hidden', trigger: 'scheduled',
          status: 'completed', startedAt: 20_100, completedAt: 20_200, durationMs: 9000,
        });
        datastore.createExecution({
          operationId: 'dashboard-old', jobId: 'dashboard-visible', trigger: 'scheduled',
          status: 'completed', startedAt: 1, completedAt: 2, durationMs: 5000,
        });
        datastore.createExecution({
          operationId: 'dashboard-recovery', jobId: 'dashboard-failing', trigger: 'scheduled',
          status: 'completed', startedAt: 20_300, completedAt: 20_400,
        });
        datastore.createExecution({
          operationId: 'dashboard-regression', jobId: 'dashboard-failing', trigger: 'scheduled',
          status: 'failed', startedAt: 20_500, completedAt: 20_600,
        });
        datastore.createExecution({
          operationId: 'dashboard-manual', jobId: 'dashboard-manual-only', trigger: 'manual',
          status: 'completed', startedAt: 20_700, completedAt: 20_800,
        });
        datastore.createExecution({
          operationId: 'dashboard-blocked', jobId: 'dashboard-blocked-only', trigger: 'manual',
          status: 'blocked', startedAt: 20_900, completedAt: 20_900,
        });
        expect(datastore.getExecutionDashboard(['dashboard-visible'], 10_000, 1)).toEqual({
          total: 2,
          completed: 1,
          failed: 1,
          averageDurationMs: 1500,
          recent: [expect.objectContaining({ operationId: 'dashboard-success', jobId: 'dashboard-visible' })],
        });
        expect(datastore.countConsecutiveFailuresByJob(
          ['dashboard-visible', 'dashboard-hidden', 'dashboard-failing'],
        )).toEqual({ 'dashboard-failing': 1 });
        expect(datastore.listLatestStartedExecutionsAfter(
          ['dashboard-visible', 'dashboard-hidden', 'dashboard-manual-only', 'dashboard-blocked-only'], 10_000,
        )).toEqual({
          'dashboard-visible': expect.objectContaining({ operationId: 'dashboard-success' }),
          'dashboard-hidden': expect.objectContaining({ operationId: 'dashboard-hidden' }),
          'dashboard-manual-only': expect.objectContaining({ operationId: 'dashboard-manual' }),
        });
        expect(datastore.listLatestExecutionAttemptsAfter(
          ['dashboard-blocked-only'], 10_000,
        )).toEqual({
          'dashboard-blocked-only': expect.objectContaining({
            operationId: 'dashboard-blocked', status: 'blocked',
          }),
        });
      } finally {
        datastore.close();
        fs.rmSync(file, { force: true });
      }
    });
  });

  describe('Execution environment schema migration', () => {
    it('adds the versioned catalog schema without changing existing jobs', () => {
      const filename = path.join(testDbPath, `environment-migration-${crypto.randomUUID()}.db`);
      const legacy = new Database(filename);
      const job = { _id: 'legacy-job', name: 'Legacy', command: 'echo legacy', schedule: '* * * * *' };
      legacy.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at INTEGER NOT NULL)');
      legacy.prepare('INSERT INTO jobs (id, document, created_at) VALUES (?, ?, ?)')
        .run(job._id, JSON.stringify(job), 1);
      legacy.close();

      const datastore = new SqliteDatastore({ filename });
      try {
        expect(datastore.getAllData()).toEqual([job]);
        expect(datastore.database.prepare('SELECT version FROM schema_migrations').all())
          .toEqual([
            { version: '0001_execution_environments' },
            { version: '0002_native_local_target' },
            { version: '0003_sqlite_users' },
            { version: '0004_execution_run_parameters' },
            { version: '0005_process_dependencies' },
            { version: '0006_execution_process_code' },
          ]);

        expect(datastore.listExecutionTargets().map((target) => [target.id, target.healthStatus]))
          .toEqual([
            ['container-local', 'unknown'],
            ['native-local', 'unknown'],
            ['ubuntu-local', 'unavailable'],
          ]);
      } finally {
        datastore.close();
        fs.rmSync(filename, { force: true });
      }
    });

    it('adds native-local to an existing catalog without losing environments or foreign keys', () => {
      const filename = path.join(testDbPath, `native-target-migration-${crypto.randomUUID()}.db`);
      const environmentId = crypto.randomUUID();
      const now = Date.now();
      const legacy = new Database(filename);
      legacy.exec(`
        CREATE TABLE jobs (id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
        CREATE TABLE execution_targets (
          id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('container','local_agent')),
          enabled INTEGER NOT NULL DEFAULT 1, capabilities_json TEXT NOT NULL DEFAULT '{}',
          health_status TEXT NOT NULL DEFAULT 'unknown', agent_version TEXT, last_seen_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE execution_environments (
          id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          runtime_type TEXT NOT NULL CHECK(runtime_type IN ('python','node','bash','binary')),
          target_id TEXT NOT NULL REFERENCES execution_targets(id), executable_path TEXT NOT NULL,
          default_working_directory TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1,
          validation_status TEXT NOT NULL DEFAULT 'pending', runtime_version TEXT, validated_at INTEGER,
          revision INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_environments_target ON execution_environments(target_id);
        CREATE INDEX idx_environments_enabled ON execution_environments(enabled);
        CREATE TABLE environment_validation_history (
          id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES execution_environments(id),
          actor TEXT NOT NULL, status TEXT NOT NULL, message TEXT, runtime_version TEXT, validated_at INTEGER NOT NULL
        );
      `);
      legacy.prepare(`INSERT INTO schema_migrations (version, applied_at) VALUES ('0001_execution_environments', ?)`).run(now);
      legacy.prepare(`
        INSERT INTO execution_targets (id, code, name, type, created_at, updated_at)
        VALUES ('container-local', 'container-local', 'Container', 'container', ?, ?),
               ('ubuntu-local', 'ubuntu-local', 'Ubuntu', 'local_agent', ?, ?)
      `).run(now, now, now, now);
      legacy.prepare(`
        INSERT INTO execution_environments (
          id, code, name, runtime_type, target_id, executable_path, created_by, updated_by, created_at, updated_at
        ) VALUES (?, 'python-etl-main', 'Python ETL', 'python', 'ubuntu-local', '/opt/etl/python', 'admin', 'admin', ?, ?)
      `).run(environmentId, now, now);
      legacy.close();

      const datastore = new SqliteDatastore({ filename });
      try {
        expect(datastore.getExecutionEnvironment(environmentId)).toMatchObject({
          id: environmentId, code: 'python-etl-main', targetId: 'ubuntu-local',
        });
        expect(datastore.listExecutionTargets().map((target) => target.id)).toContain('native-local');
        expect(datastore.database.pragma('foreign_key_check')).toEqual([]);
      } finally {
        datastore.close();
        fs.rmSync(filename, { force: true });
      }
    });

    it('creates, filters and updates environments with optimistic revisions', async () => {
      const filename = path.join(testDbPath, `environment-crud-${crypto.randomUUID()}.db`);
      const datastore = new SqliteDatastore({ filename });
      try {
        const environment = datastore.createExecutionEnvironment({
          id: crypto.randomUUID(), code: 'python-etl-main', name: 'Python ETL', runtimeType: 'python',
          targetId: 'ubuntu-local', executablePath: '/opt/etl/python', defaultWorkingDirectory: '/opt/etl',
          description: 'ETL runtime', enabled: true, actor: 'admin', now: Date.now(),
        });
        expect(environment).toMatchObject({ code: 'python-etl-main', revision: 1, validationStatus: 'pending' });
        expect(datastore.listExecutionEnvironments({ targetId: 'ubuntu-local' })).toHaveLength(1);
        expect(datastore.updateExecutionEnvironment(environment.id, 1, { executablePath: '/opt/etl/python3' }, 'admin'))
          .toMatchObject({ revision: 2, validationStatus: 'pending', executablePath: '/opt/etl/python3' });
        expect(datastore.updateExecutionEnvironment(environment.id, 1, { name: 'stale' }, 'admin')).toBeNull();
        const job = {
          _id: 'structured-backup-job', name: 'Structured backup', schedule: '0 2 * * *',
          execution_mode: 'structured',
          structured_execution: {
            environment_id: environment.id, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
            arguments: ['--date', '2026-11'], timeout_ms: 60000, environment_variables: {},
          },
        };
        await new Promise((resolve, reject) => datastore.insert(job, (error) => error ? reject(error) : resolve()));
        const backup = path.join(testDbPath, `environment-backup-${crypto.randomUUID()}.db`);
        datastore.snapshotTo(backup);
        const restored = new SqliteDatastore({ filename: backup });
        try {
          expect(restored.getExecutionEnvironment(environment.id)).toMatchObject({
            code: 'python-etl-main', revision: 2, executablePath: '/opt/etl/python3',
          });
          expect(restored.getAllData()).toEqual([job]);
        } finally {
          restored.close();
          fs.rmSync(backup, { force: true });
        }
        expect(() => datastore.deleteExecutionEnvironment(environment.id, 2))
          .toThrow(expect.objectContaining({ statusCode: 409, code: 'EXECUTION_ENVIRONMENT_IN_USE' }));
        await new Promise((resolve, reject) => datastore.remove({ _id: job._id }, {}, (error) => (
          error ? reject(error) : resolve()
        )));
        datastore.addEnvironmentValidation(environment.id, {
          actor: 'admin', status: 'valid', message: 'Valid', runtimeVersion: '3.13',
        });
        expect(datastore.deleteExecutionEnvironment(environment.id, 2)).toBe(true);
        expect(datastore.getExecutionEnvironment(environment.id)).toBeNull();
        expect(datastore.listEnvironmentValidations(environment.id)).toEqual([]);
      } finally {
        datastore.close();
        fs.rmSync(filename, { force: true });
      }
    });
  });

  describe('SQLite user management store', () => {
    it.each([
      [{ active: false }, { active: false }],
      [{ role: 'viewer' }, { role: 'viewer' }],
      [{ active: false }, { role: 'viewer' }],
    ])('protects the last admin across concurrent connections (%j, %j)', async (firstChange, secondChange) => {
      const filename = path.join(testDbPath, `concurrent-users-${crypto.randomUUID()}.db`);
      const store = new SqliteDatastore({ filename });
      const passwordHash = await hashPassword('concurrent admin password');
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      ids.forEach((id, index) => store.createUser({
        id, username: `concurrent.admin.${index}`, passwordHash, role: 'admin',
        active: true, actor: 'migration', now: Date.now(),
      }));
      store.close();
      const workers = [];
      try {
        const script = `
          const { SqliteDatastore } = require(${JSON.stringify(require.resolve('../lib/database'))});
          const store = new SqliteDatastore({ filename: process.argv[1] });
          process.once('message', () => {
            try {
              const user = store.updateUser(process.argv[2], 1, JSON.parse(process.argv[3]), 'other.admin');
              process.send({ outcome: 'updated', active: user.active, role: user.role });
            } catch (error) {
              process.send({ outcome: error.code, message: error.message });
            } finally {
              store.close();
              process.disconnect();
            }
          });
          process.send({ ready: true });
        `;
        [firstChange, secondChange].forEach((change, index) => {
          const child = spawn(process.execPath, ['-e', script, filename, ids[index], JSON.stringify(change)], {
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          });
          let result;
          let stderr = '';
          child.stderr.on('data', (data) => { stderr += data; });
          const ready = new Promise((resolve, reject) => {
            child.on('message', (message) => { if (message.ready) resolve(); else result = message; });
            child.once('error', reject);
            child.once('exit', () => reject(new Error(`Worker exited before ready: ${stderr}`)));
          });
          const done = new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code) => code === 0 ? resolve(result) : reject(new Error(stderr)));
          });
          workers.push({ child, ready, done });
        });
        await Promise.all(workers.map((worker) => worker.ready));
        workers.forEach((worker) => worker.child.send('go'));
        const results = await Promise.all(workers.map((worker) => worker.done));
        expect(results.map((result) => result.outcome).sort()).toEqual(['LAST_ADMIN_REQUIRED', 'updated']);
        store.open();
        expect(store.countActiveAdministrators()).toBe(1);
      } finally {
        workers.forEach(({ child }) => { if (child.exitCode === null) child.kill(); });
        await Promise.allSettled(workers.map((worker) => worker.done));
        store.close();
        fs.rmSync(filename, { force: true });
      }
    });

    it('never lists password hashes, revokes sessions on access changes and protects the last admin', async () => {
      const filename = path.join(testDbPath, `users-${crypto.randomUUID()}.db`);
      const store = new SqliteDatastore({ filename });
      const adminHash = await hashPassword('admin password');
      const operatorHash = await hashPassword('operator password');
      const adminId = crypto.randomUUID();
      const operatorId = crypto.randomUUID();
      const now = Date.now();
      try {
        store.createUser({
          id: adminId, username: 'admin', passwordHash: adminHash, role: 'admin', active: true, actor: 'migration', now,
        });
        store.createUser({
          id: operatorId, username: 'etl.operator', passwordHash: operatorHash, role: 'operator', active: true, actor: 'admin', now,
        });
        expect(store.listUsers()).not.toContainEqual(expect.objectContaining({ passwordHash: expect.any(String) }));
        store.createSession({ id: 'admin-session-0123456789', user: 'admin', issuedAt: now, expiresAt: now + 60000 });
        store.createSession({ id: 'operator-session-1234567', user: 'etl.operator', issuedAt: now, expiresAt: now + 60000 });

        expect(() => store.updateUser(adminId, 1, { active: false })).toThrow(expect.objectContaining({
          statusCode: 409, code: 'LAST_ADMIN_REQUIRED',
        }));
        expect(() => store.updateUser(adminId, 1, { role: 'viewer' })).toThrow(expect.objectContaining({
          statusCode: 409, code: 'LAST_ADMIN_REQUIRED',
        }));
        expect(store.updateUser(operatorId, 1, { role: 'viewer' })).toMatchObject({ role: 'viewer', revision: 2 });
        expect(store.getSession('operator-session-1234567').revokedAt).not.toBeNull();
        expect(store.updateUser(operatorId, 1, { active: false })).toBeNull();

        const newPasswordHash = await hashPassword('replacement password');
        expect(store.updateUser(operatorId, 2, { passwordHash: newPasswordHash })).toMatchObject({ revision: 3 });
        expect(store.updateUser(operatorId, 3, { active: false })).toMatchObject({ active: false, revision: 4 });
        expect(store.createAuthenticatedUserSession(operatorId, {
          id: 'late-session-0123456789', user: 'etl.operator', issuedAt: now + 1, expiresAt: now + 60001,
        })).toBe(false);
        store.createSession({ id: 'recovery-session-0123456', user: 'admin', issuedAt: now, expiresAt: now + 60000 });
        const recoveryHash = await hashPassword('recovered administrator password');
        expect(store.recoverAdministrator({ id: crypto.randomUUID(), username: 'admin', passwordHash: recoveryHash }))
          .toMatchObject({ role: 'admin', active: true });
        expect(store.getSession('recovery-session-0123456').revokedAt).not.toBeNull();
        expect(store.getUserAuthentication('admin').passwordHash).toBe(recoveryHash);
      } finally {
        store.close();
        fs.rmSync(filename, { force: true });
      }
    });
  });

  describe('User backup recovery', () => {
    it('keeps local passwords, roles and sessions when restoring a legacy backup without users', async () => {
      const backup = `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.db`;
      const backupFile = path.join(crontab.db_folder, backup);
      const username = `legacy.admin.${crypto.randomUUID().slice(0, 8)}`;
      const passwordHash = await hashPassword('local admin remains unchanged');
      const account = crontab.users.create({
        id: crypto.randomUUID(), username, passwordHash, role: 'admin',
        active: true, actor: 'migration', now: Date.now(),
      });
      const sessionId = `legacy-session-${crypto.randomUUID()}`;
      crontab.sessions.create({
        id: sessionId, user: username, issuedAt: Date.now(), expiresAt: Date.now() + 60000,
      });
      createDatabaseFile(backupFile, []);
      const legacy = new Database(backupFile);
      legacy.exec('DROP TABLE users');
      legacy.close();
      try {
        await new Promise((resolve, reject) => crontab.restore(backup, (error) => error ? reject(error) : resolve()));
        expect(crontab.users.getByUsername(username)).toMatchObject({
          id: account.id, role: 'admin', active: true, revision: 1,
        });
        expect(crontab.users.getAuthentication(username).passwordHash).toBe(passwordHash);
        expect(crontab.sessions.get(sessionId)).toMatchObject({ user: username, revokedAt: null });
      } finally {
        fs.rmSync(backupFile, { force: true });
      }
    });

    it('restores SQLite accounts and revokes sessions from the replaced account set', async () => {
      const originalBackups = new Set(crontab.get_backup_names());
      const suffix = crypto.randomUUID().slice(0, 8);
      const now = Date.now();
      const adminName = `restore.admin.${suffix}`;
      const viewerName = `restore.viewer.${suffix}`;
      const laterName = `later.user.${suffix}`;
      const adminHash = await hashPassword('restore admin password');
      const viewerHash = await hashPassword('restore viewer password');
      crontab.users.create({
        id: crypto.randomUUID(), username: adminName, passwordHash: adminHash,
        role: 'admin', active: true, actor: 'migration', now,
      });
      crontab.users.create({
        id: crypto.randomUUID(), username: viewerName, passwordHash: viewerHash,
        role: 'viewer', active: true, actor: adminName, now,
      });
      const sessionId = `restore-session-${suffix}-123456`;
      crontab.sessions.create({ id: sessionId, user: viewerName, issuedAt: now, expiresAt: now + 60000 });
      const backup = await new Promise((resolve, reject) => {
        crontab.backup((error, name) => error ? reject(error) : resolve(name));
      });

      try {
        crontab.users.create({
          id: crypto.randomUUID(), username: laterName, passwordHash: await hashPassword('later user password'),
          role: 'executor', active: true, actor: adminName, now: Date.now(),
        });
        crontab.sessions.create({
          id: `later-session-${suffix}-123456`, user: laterName, issuedAt: Date.now(), expiresAt: Date.now() + 60000,
        });
        await new Promise((resolve, reject) => crontab.restore(backup, (error) => error ? reject(error) : resolve()));

        expect(crontab.users.getByUsername(adminName)).toMatchObject({ role: 'admin', active: true });
        expect(crontab.users.getByUsername(viewerName)).toMatchObject({ role: 'viewer', active: true });
        expect(crontab.users.getByUsername(laterName)).toBeNull();
        expect(crontab.sessions.get(sessionId)).toBeNull();
        expect(crontab.sessions.get(`later-session-${suffix}-123456`)).toBeNull();
      } finally {
        crontab.get_backup_names().filter((name) => !originalBackups.has(name)).forEach((name) => {
          fs.rmSync(path.join(crontab.db_folder, name), { force: true });
        });
      }
    });
  });

  describe('Legacy user provider migration', () => {
    it('imports environment credentials as scrypt hashes once and is idempotent', async () => {
      const filename = path.join(testDbPath, `user-migration-${crypto.randomUUID()}.db`);
      const store = new SqliteDatastore({ filename });
      const userStore = {
        getAuthentication: (username) => store.getUserAuthentication(username),
        import: (users) => store.importUsers(users),
        countActiveAdministrators: () => store.countActiveAdministrators(),
      };
      const environment = {
        BASIC_AUTH_USERS_JSON: JSON.stringify({ Administrator: 'legacy-password-123' }),
        AUTHZ_ROLE_MAP_JSON: JSON.stringify({ administrator: 'admin' }),
      };
      try {
        expect(await migrateLegacyUsers(userStore, environment)).toEqual({ imported: 1, existing: 0 });
        const account = store.getUserAuthentication('administrator');
        expect(account).toMatchObject({ username: 'administrator', role: 'admin', active: true });
        expect(account.passwordHash).toMatch(/^scrypt:/);
        expect(account.passwordHash).not.toContain('legacy-password-123');
        expect(await migrateLegacyUsers(userStore, environment)).toEqual({ imported: 0, existing: 1 });
        expect(store.listUsers()).toHaveLength(1);
        environment.BASIC_AUTH_USERS_JSON = JSON.stringify({
          administrator: store.getUserAuthentication('administrator').passwordHash,
        });
        expect(await migrateLegacyUsers(userStore, environment)).toEqual({ imported: 0, existing: 1 });
      } finally {
        store.close();
        fs.rmSync(filename, { force: true });
      }
    });

    it('rejects external password hash formats instead of importing them as literal passwords', async () => {
      const store = {
        getAuthentication: () => null,
        import: () => { throw new Error('must not write invalid migration'); },
        countActiveAdministrators: () => 0,
      };
      const environment = {
        BASIC_AUTH_USERS_JSON: JSON.stringify({ admin: '$2b$12$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ' }),
        AUTHZ_ROLE_MAP_JSON: JSON.stringify({ admin: 'admin' }),
      };
      await expect(migrateLegacyUsers(store, environment)).rejects.toThrow('unsupported bcrypt password hash');
    });
  });

  describe('SQLite user predeploy validation', () => {
    it('requires an active SQLite administrator when AUTH_PROVIDER=sqlite', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-predeploy-users-'));
      const filename = path.join(directory, 'crontab.db');
      const store = new SqliteDatastore({ filename });
      const passwordHash = await hashPassword('predeploy admin password');
      store.createUser({
        id: crypto.randomUUID(), username: 'admin', passwordHash, role: 'admin', active: true,
        actor: 'migration', now: Date.now(),
      });
      store.close();
      const script = path.join(__dirname, '..', 'scripts', 'predeploy-check.js');
      const baseEnvironment = {
        ...process.env,
        AUTH_PROVIDER: 'sqlite',
        CRON_DB_PATH: directory,
        CSRF_SECRET: '12345678901234567890123456789012',
        ALLOW_HTTP: 'true',
      };
      try {
        const valid = spawnSync(process.execPath, [script], { env: baseEnvironment, encoding: 'utf8' });
        expect(valid.status).toBe(0);
        const database = new Database(filename);
        database.prepare("UPDATE users SET is_active = 0 WHERE role = 'admin'").run();
        database.close();
        const invalid = spawnSync(process.execPath, [script], { env: baseEnvironment, encoding: 'utf8' });
        expect(invalid.status).toBe(1);
        expect(invalid.stderr).toContain('active SQLite administrator');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  describe('Execution state machine', () => {
    const { isValidTransition, resolveTerminalState } = require('../config/execution-states');

    it('allows only forward transitions and never leaves a terminal state', () => {
      expect(isValidTransition('pending', 'running')).toBe(true);
      expect(isValidTransition('running', 'timeout')).toBe(true);
      expect(isValidTransition('completed', 'failed')).toBe(false);
      expect(isValidTransition('interrupted', 'completed')).toBe(false);
      expect(isValidTransition('running', 'bogus')).toBe(false);
    });

    it('maps termination reasons to distinct terminal states', () => {
      expect(resolveTerminalState(null, { exitCode: 0 })).toBe('completed');
      expect(resolveTerminalState(new Error('x'), { exitCode: 1 })).toBe('failed');
      expect(resolveTerminalState(new Error('x'), { terminationReason: 'timeout' })).toBe('timeout');
      expect(resolveTerminalState(new Error('x'), { terminationReason: 'cancelled' })).toBe('cancelled');
      expect(resolveTerminalState(new Error('x'), { terminationReason: 'service_restart' })).toBe('interrupted');
    });

    it('completes a manual run once and does not overwrite an interrupted run', () => {
      const store = new SqliteDatastore({ filename: path.join(testDbPath, `states-${crypto.randomUUID()}.db`) });
      try {
        store.createManualRun({ operationId: 'a', jobId: 'job', actor: 'u1', status: 'running', startedAt: 1 });
        expect(store.findActiveManualRun('job')).toBe('a');
        expect(store.listActiveRuns(['job'])).toEqual({
          job: expect.objectContaining({ operationId: 'a', status: 'running' }),
        });
        expect(store.completeManualRun('a', 'timeout', 2, {})).toBe(true);
        expect(store.completeManualRun('a', 'completed', 3, {})).toBe(false);
        expect(store.getManualRun('a').status).toBe('timeout');
        expect(store.findActiveManualRun('job')).toBeNull();

        store.createManualRun({ operationId: 'b', jobId: 'job', actor: 'u1', status: 'running', startedAt: 4 });
        expect(store.recoverManualRuns(5)).toBe(1);
        expect(store.completeManualRun('b', 'completed', 6, {})).toBe(false);
        expect(store.getManualRun('b').status).toBe('interrupted');
      } finally {
        store.close();
      }
    });
  });

  describe('Consecutive execution failures', () => {
    it('counts failures after the latest success when completion timestamps tie', () => {
      const store = new SqliteDatastore({ filename: path.join(testDbPath, `failure-order-${crypto.randomUUID()}.db`) });
      const base = { jobId: 'failure-order-job', trigger: 'scheduled', startedAt: 1, completedAt: 100 };
      try {
        store.createExecution({ ...base, operationId: 'failure-before-success', status: 'failed' });
        store.createExecution({ ...base, operationId: 'success', status: 'completed', startedAt: 2 });
        store.createExecution({ ...base, operationId: 'failure-after-success', status: 'failed', startedAt: 3 });
        expect(store.countConsecutiveFailures(base.jobId)).toBe(1);
      } finally {
        store.close();
      }
    });
  });

  describe('SQLite primary-key operations', () => {
    it('finds, updates and removes targeted job ids without changing other documents', async () => {
      const filename = path.join(testDbPath, `primary-key-${crypto.randomUUID()}.db`);
      const datastore = new SqliteDatastore({ filename });
      const jobs = [
        { _id: 'first', name: 'first', created: 1 },
        { _id: 'second', name: 'second', created: 2 },
      ];
      try {
        await Promise.all(jobs.map((job) => new Promise((resolve, reject) => datastore.insert(job, (error) => (error ? reject(error) : resolve())))));
        const found = await new Promise((resolve, reject) => datastore.find({ _id: 'first' }).exec((error, docs) => (error ? reject(error) : resolve(docs))));
        expect(found).toEqual([jobs[0]]);
        await new Promise((resolve, reject) => datastore.update({ _id: { $in: ['first'] } }, { $set: { name: 'updated' } }, { multi: true }, (error) => (error ? reject(error) : resolve())));
        await new Promise((resolve, reject) => datastore.remove({ _id: 'second' }, {}, (error) => (error ? reject(error) : resolve())));
        expect(datastore.getAllData()).toEqual([{ ...jobs[0], name: 'updated' }]);
      } finally {
        datastore.close();
        fs.rmSync(filename, { force: true });
      }
    });
  });

  describe('Audit write retry', () => {
    it('documents the bounded synchronous retry for transient Windows log locks', () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'crontab.js'), 'utf8');
      expect(source).toContain('const auditWriteAttempts = 3;');
      expect(source).toContain('const auditRetryDelayMs = 25;');
      expect(source).toContain('at most two times (50 ms total)');
    });
  });

  describe('GET /', () => {
    it('should return the main page', async () => {
      const res = await request(app).get('/tasks');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Crontab UI');
      expect(res.text).toContain('Scheduled tasks');
      expect(res.text).toContain('Create first task');
      expect(res.text).toContain('id="job-schedule-description"');
      expect(res.text).toContain('vendor/cronstrue/cronstrue-i18n.min.js');
      expect(res.text).toContain('src="/js/theme.js"');
      expect(res.text).toContain('src="/js/script.js"');
      expect(res.text).toContain('id="theme-toggle"');
      expect(res.text).toContain('https://github.com/Kowts/crontab-ui');
      expect(res.text).toContain('rel="noopener noreferrer"');
      expect(res.text).toContain('id="environment-display"');
      expect(res.text).toContain('for="job-minute">Minute</label>');
      expect(res.text).toContain('data-schedule="0 0 1 1 *"');
      expect(res.text).toContain('Yearly');
      expect(res.text).toContain('id="import-modal"');
      expect(res.text).toContain('id="import_file"');
      expect(res.text).toContain('id="import-preview-modal"');
      const indexTemplate = fs.readFileSync(path.join(__dirname, '..', 'views', 'index.ejs'), 'utf8');
      expect(indexTemplate).toContain('data-bs-toggle="tooltip"');
      expect(indexTemplate).toContain('class="action-label"><%= t(\'run\') %></span>');
      expect((res.text.match(/data-action="new-job"/g) || []).length).toBe(2);
    });

    it('serves static assets without consuming the application rate-limit quota', async () => {
      const res = await request(app).get('/js/theme.js');
      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBeUndefined();
    });

    it('reloads the task list after a successful configuration import', () => {
      const clientScript = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'script.js'), 'utf8');
      expect(clientScript).toContain("getModal('import-modal').hide()");
      expect(clientScript).toContain('window.location.reload()');
      expect(clientScript).toContain("new URL(importForm.getAttribute('action'), window.location.origin)");
      expect(clientScript).toContain('function closeImportModal(callback)');
      expect(clientScript).toContain('function renderImportPreview(summary)');
      expect(clientScript).toContain('importRequest(true).then(function(summary)');
    });
  });

  describe('Interface language', () => {
    it('uses English by default and Portuguese when the locale cookie is set', async () => {
      const english = await request(app).get('/tasks');
      const portuguese = await request(app).get('/tasks').set('Cookie', 'crontab_ui_locale=pt');
      expect(english.text).toContain('Scheduled tasks');
      expect(portuguese.text).toContain('Tarefas agendadas');
      expect(english.text).toContain('Switch to dark theme');
      expect(portuguese.text).toContain('Mudar para tema escuro');
    });

    it('persists a supported locale in an HttpOnly cookie', async () => {
      const res = await request(app).post('/locale').send({ locale: 'pt' });
      expect(res.status).toBe(204);
      expect(res.headers['set-cookie'].join(';')).toContain('crontab_ui_locale=pt');
      expect(res.headers['set-cookie'].join(';')).toContain('HttpOnly');
    });

    it('exposes root-relative locale routes to the browser', async () => {
      const res = await request(app).get('/tasks');
      expect(res.text).toContain('"locale":"/locale"');
    });
  });

  describe('Descrição de horários cron', () => {
    it('produz uma descrição em português para uma expressão válida', () => {
      expect(cronstrue.toString('0 2 * * *', {
        locale: 'pt_PT', use24HourTimeFormat: true, verbose: true
      })).toContain('02:00');
    });
  });

  describe('POST /save', () => {
    it('should create a new job', async () => {
      const res = await request(app)
        .post('/save')
        .send({
          _id: -1,
          name: 'test-job',
          command: 'echo hello',
          schedule: '* * * * *',
          logging: 'false',
          mailing: {},
        });
      expect(res.status).toBe(200);
    });

    it('should show the new job on the main page', async () => {
      const res = await request(app).get('/tasks');
      expect(res.status).toBe(200);
      expect(res.text).toContain('test-job');
      expect(res.text).toContain('echo hello');
      expect(res.text).toContain('Local change — not published');
      expect(res.text).toContain('Owner: local');
      expect(res.text).toContain('Can manage and run');
      expect(res.text).toContain('Saving changes locally does not publish them to the service crontab.');
    });

    it('uses distinct controls for manual execution and schedule deactivation', async () => {
      const res = await request(app).get('/tasks');
      expect(res.text).toContain('title="Run now without publishing"');
      expect(res.text).toContain('title="Disable scheduled task"');
      expect(res.text).toContain('class="bi bi-stop-fill"');
      expect(res.text).not.toContain('class="bi bi-pause-fill"');
    });
  });

  describe('Execution panel', () => {
    function createJob(name, command) {
      return new Promise((resolve, reject) => {
        crontab.create_new(name, command, '*/5 * * * *', false, {}, {}, (error, job) => {
          if (error) reject(error);
          else resolve(job);
        });
      });
    }

    function runJob(job) {
      return new Promise((resolve) => crontab.runjob(job._id, {}, (error) => resolve(error)));
    }

    function setCommand(job, command) {
      return new Promise((resolve, reject) => crontab.update(job._id, {
        name: job.name, command, schedule: job.schedule, logging: false, mailing: {},
      }, (error) => (error ? reject(error) : resolve())));
    }

    it('reports a task that never ran instead of failing the panel', async () => {
      const job = await createJob('panel-empty', 'echo panel-empty');
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ jobId: job._id, lastRun: null, lastSuccess: null, consecutiveFailures: 0, history: [] });
      expect(res.body.nextRun).toEqual(expect.any(String));
    });

    it('records duration and exit code of a successful run', async () => {
      const job = await createJob('panel-success', 'echo panel-success');
      expect(await runJob(job)).toBeFalsy();
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.body.lastRun).toMatchObject({ status: 'completed', exitCode: 0, trigger: 'scheduled' });
      expect(res.body.lastRun.durationMs).toBeGreaterThanOrEqual(0);
      expect(res.body.lastSuccess).toMatchObject({ status: 'completed', exitCode: 0 });
      expect(res.body.consecutiveFailures).toBe(0);
      expect(res.body.history).toHaveLength(1);
    });

    it('renders the last run and keeps task management actions in the ellipsis menu', async () => {
      const job = await createJob('panel-listing', 'echo panel-listing');
      expect(await runJob(job)).toBeFalsy();
      const execution = crontab.getLatestExecutions().find((item) => item.jobId === job._id);
      const res = await request(app).get('/tasks');

      expect(res.status).toBe(200);
      expect(res.text).toContain('Dashboard');
      expect(res.text).toContain('Runs in 24 hours');
      expect(res.text).toContain('Recent activity');
      expect(res.text).toContain('Upcoming executions');
      expect(res.text).toContain('<th>Last run</th>');
      expect(res.text).toContain(`datetime="${new Date(execution.startedAt).toISOString()}"`);
      expect(res.text).toContain('class="bi bi-three-dots"');
      expect(res.text).toContain('data-action="edit"');
      expect(res.text).toContain('<i class="bi bi-pencil me-2" aria-hidden="true"></i>Edit');
      expect(res.text).toContain('data-action="duplicate"');
      expect(res.text).toContain('<i class="bi bi-copy me-2" aria-hidden="true"></i>Duplicate');
      expect(res.text).toContain('data-action="cleanup-logs"');
      expect(res.text).toContain('Clean up logs');
      expect(res.text).toContain('data-action="delete-job"');
      expect(res.text).toContain('<i class="bi bi-trash me-2" aria-hidden="true"></i>Delete');
      const publishButton = res.text.indexOf('data-action="set-crontab"');
      const importMenu = res.text.indexOf('data-bs-toggle="dropdown" aria-expanded="false">Import / Export</button>');
      const footer = res.text.indexOf('class="jobs-footer"');
      expect(publishButton).toBeGreaterThanOrEqual(0);
      expect(publishButton).toBeLessThan(importMenu);
      expect(publishButton).toBeLessThan(footer);
      const script = fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8');
      const tableColumns = script.match(/columns:\s*\[([^\]]*)\]/);
      expect(tableColumns[1].match(/\{[^}]*\}|null/g)).toHaveLength(8);
      expect(tableColumns[1]).toMatch(/null,\s*\{ visible: false \},\s*null/);
      expect(script).toMatch(/stateLoadParams:\s*function\(_settings, state\)\s*\{\s*if \(state\.columns && state\.columns\[2\]\) state\.columns\[2\]\.visible = false;/);
      expect(tableColumns[1]).toMatch(/\{\s*orderable:\s*true,\s*type:\s*'num'\s*\},\s*\{\s*orderable:\s*true,\s*type:\s*'num'\s*\}/);
      expect(res.text).toMatch(/data-order="\d+"/);
    });

    it('serves the dashboard and task list as separate pages', async () => {
      const dashboard = await request(app).get('/').expect(200);
      expect(dashboard.text).toContain('Dashboard');
      expect(dashboard.text).toContain('Recent activity');
      expect(dashboard.text).toContain('Scheduled without a run today');
      expect(dashboard.text).toContain('class="dashboard-panel dashboard-not-run-today"');
      expect(dashboard.text).not.toContain('id="main_table"');
      expect(dashboard.text).not.toContain('id="jobs-heading"');
      expect(dashboard.text).not.toContain('id="environment-heading"');
      expect(dashboard.text).not.toContain('data-action="new-job"');
      expect(dashboard.text).toContain('href="/tasks">Tasks</a>');
      expect(dashboard.text).not.toContain('href="/#jobs-heading"');
      expect(dashboard.text).toContain('vendor/run-parameter-rules.js');
      expect(dashboard.text).toContain('id="crontabs-state"');
      expect(dashboard.text).toContain('id="run-parameters-modal"');

      const tasks = await request(app).get('/tasks').expect(200);
      expect(tasks.text).toContain('Scheduled tasks');
      expect(tasks.text).toContain('id="jobs-heading"');
      expect(tasks.text).not.toContain('class="dashboard-section"');
    });

    it('removes a task from the daily missing-run list after a manual execution starts', async () => {
      const job = await createJob('dashboard-manual-recovery', 'echo dashboard-manual-recovery');
      const started = await new Promise((resolve, reject) => {
        crontab.startManualRun(job._id, { actor: 'dashboard-tester' }, (error, run) => (
          error ? reject(error) : resolve(run)
        ));
      });
      for (let attempt = 0; attempt < 100 && crontab.getManualRun(started.operationId)?.status === 'running'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(crontab.getManualRun(started.operationId).status).toBe('completed');

      const original = crontab.crontabs;
      crontab.crontabs = (callback) => callback([job]);
      try {
        const dashboard = await request(app).get('/').expect(200);
        const section = dashboard.text.match(
          /<article\b[^>]*\bid="dashboard-pending"[^>]*>[\s\S]*?<\/article>/,
        )?.[0] || '';
        expect(section).toContain('Every active task scheduled for today has started.');
        expect(section).not.toContain(job.name);
        const refreshed = await request(app).get('/dashboard/pending').expect(200);
        expect(refreshed.body.html).toContain('Every active task scheduled for today has started.');
        expect(refreshed.body.html).not.toContain(job.name);
      } finally {
        crontab.crontabs = original;
      }
    });

    it('serves all pending tasks across pages and clamps the page when scheduled runs start', async () => {
      const jobs = Array.from({ length: 16 }, (_, index) => {
        const suffix = String(index + 1).padStart(2, '0');
        return { _id: `pending-page-${suffix}`, name: `Pending task ${suffix}`, schedule: '* * * * *' };
      });
      const active = {};
      const originalCrontabs = crontab.crontabs;
      const originalActiveRuns = crontab.listActiveRuns;
      crontab.crontabs = (callback) => callback(jobs);
      crontab.listActiveRuns = () => active;
      try {
        const first = await request(app).get('/').expect(200);
        expect(first.text).toContain('1–8 of 16');
        expect(first.text).toContain('data-pending-page="2"');
        const initialSecond = await request(app).get('/?pendingPage=2').expect(200);
        expect(initialSecond.text).toContain('9–16 of 16');

        const second = await request(app).get('/dashboard/pending?pendingPage=2').expect(200);
        expect(second.headers['cache-control']).toBe('no-store');
        expect(second.body.page).toBe(2);
        expect(second.body.jobs.map((job) => job._id)).toEqual(jobs.slice(8).map((job) => job._id));
        expect(second.body.html).toContain('9–16 of 16');
        expect(second.body.html).not.toContain('Pending task 08');

        jobs.slice(8).forEach((job) => {
          active[job._id] = { trigger: 'scheduled', status: 'running', startedAt: Date.now() };
        });
        const refreshed = await request(app).get('/dashboard/pending?pendingPage=2').expect(200);
        expect(refreshed.body.page).toBe(1);
        expect(refreshed.body.jobs.map((job) => job._id)).toEqual(jobs.slice(0, 8).map((job) => job._id));
        expect(refreshed.body.html).toContain('<h2>8</h2>');
        expect(refreshed.body.html).not.toContain('dashboard-pending-pager');
      } finally {
        crontab.crontabs = originalCrontabs;
        crontab.listActiveRuns = originalActiveRuns;
      }
    });

    it('links dashboard task rows to the task list with an encoded name filter', async () => {
      const original = crontab.crontabs;
      crontab.crontabs = (callback) => callback([{
        _id: 'dashboard-filtered-task',
        name: 'Reports & Runner',
        command: 'echo reports',
        schedule: '* * * * *',
        stopped: false,
        saved: true,
      }]);
      try {
        const dashboard = await request(app).get('/').expect(200);
        const links = dashboard.text.match(
          /href="\/tasks\?q=Reports%20%26%20Runner[^"]*task=dashboard-filtered-task"/g,
        ) || [];
        expect(dashboard.text).toContain('class="dashboard-task-link"');
        expect(links.length).toBeGreaterThanOrEqual(2);
        expect(dashboard.text).toContain(
          'data-action="run" data-id="dashboard-filtered-task"',
        );
        expect(dashboard.text).toContain('class="btn btn-sm btn-run dashboard-task-run"');
      } finally {
        crontab.crontabs = original;
      }
    });

    it('explains dependency-blocked tasks that remain in the daily pending list', async () => {
      const original = crontab.crontabs;
      const originalLatest = crontab.listLatestExecutionAttemptsAfter;
      const originalDependencyState = crontab.getDependencyState;
      crontab.crontabs = (callback) => callback([{
        _id: 'dashboard-blocked-task',
        name: 'Blocked dashboard task',
        command: 'echo blocked',
        schedule: '0 1 * * *',
        stopped: false,
        saved: true,
        permissions: { execute: true, write: true },
        dependencyState: {
          blocked: true,
          reason: {
            code: 'DEPENDENCY_NO_RESULT',
            message: 'There is no eligible terminal result for the required task.',
          },
        },
      }]);
      crontab.listLatestExecutionAttemptsAfter = () => ({});
      crontab.getDependencyState = () => ({
        blocked: true,
        reason: {
          code: 'DEPENDENCY_NO_RESULT',
          message: 'There is no eligible terminal result for the required task.',
        },
      });
      try {
        const dashboard = await request(app).get('/').expect(200);
        expect(dashboard.text).toContain('Blocked dashboard task');
        expect(dashboard.text).toContain('Blocked: There is no eligible terminal result for the required task.');
        expect(dashboard.text).toContain('class="is-blocked"');
      } finally {
        crontab.crontabs = original;
        crontab.listLatestExecutionAttemptsAfter = originalLatest;
        crontab.getDependencyState = originalDependencyState;
      }
    });

    it('renders the weekly calendar and rejects invalid dates', async () => {
      const original = crontab.crontabs;
      crontab.crontabs = (callback) => callback([
        { _id: 'calendar-visible', name: '<Morning>', schedule: '0 9 * * *', saved: true },
        { _id: 'calendar-unpublished', name: 'Unpublished calendar task', schedule: '0 9 * * *', saved: false },
      ]);
      try {
        const page = await request(app).get('/calendar?date=2026-12-15').expect(200);
        expect(page.text).toContain('&lt;Morning&gt;');
        expect(page.text).not.toContain('Unpublished calendar task');
        expect(page.text).toContain('7 expected runs');
        expect(page.text).toContain('/calendar?date=2026-12-07');
        expect(page.text).toContain('/calendar?date=2026-12-21');
        await request(app).get('/calendar?date=2026-02-30').expect(400);
        const portuguese = await request(app).get('/calendar?date=2026-12-15')
          .set('Cookie', 'crontab_ui_locale=pt').expect(200);
        expect(portuguese.text).toContain('7 execuções previstas');
      } finally {
        crontab.crontabs = original;
      }
    });

    it('distinguishes due and future scheduled occurrences for the day', () => {
      const now = new Date(2026, 0, 15, 13, 0, 0);
      const before = new Date(2026, 0, 15, 10, 0, 0);
      const active = { schedule: '0 12 * * *', stopped: false };
      expect(crontab.getScheduledDayState(active, before)).toEqual({
        scheduledAt: new Date(2026, 0, 15, 12, 0, 0).toISOString(),
        overdue: false,
      });
      expect(crontab.getScheduledDayState(active, now)).toEqual({
        scheduledAt: new Date(2026, 0, 15, 12, 0, 0).toISOString(),
        overdue: true,
      });
      expect(crontab.getScheduledDayState({ schedule: '@reboot', stopped: false }, now)).toBeNull();
      expect(crontab.getScheduledDayState({ schedule: active.schedule, stopped: true }, now)).toBeNull();
      expect(crontab.getScheduledDayState({ schedule: '0 12 16 1 *', stopped: false }, now)).toBeNull();
    });

    it('renders an interrupted scheduled run with restart-specific wording', () => {
      const template = fs.readFileSync(path.join(__dirname, '../views/dashboard.ejs'), 'utf8');
      expect(template).toContain("execution.status === 'interrupted' ? 'terminated_service_restart'");
      const { dictionaries: translations } = require('../config/i18n');
      expect(translations.en.dashboardLatestInterrupted).toContain('service restart');
      expect(translations.pt.dashboardLatestInterrupted).toContain('reinício do serviço');
    });

    it('sorts the task list by last run and last modified timestamps', async () => {
      const older = await createJob('sort-older', 'echo sort-older');
      const newer = await createJob('sort-newer', 'echo sort-newer');
      expect(await runJob(newer)).toBeFalsy();
      const executions = crontab.getLatestExecutions();
      const newerRun = executions.find((item) => item.jobId === newer._id);
      expect(newerRun).toBeTruthy();
      const res = await request(app).get('/tasks');

      expect(res.status).toBe(200);
      expect(res.text).toContain(`data-order="${newerRun.startedAt}"`);
      // The task without runs sorts with epoch 0, below any real execution timestamp.
      expect(res.text).toContain('data-order="0"');
      const olderJob = await new Promise((resolve) => crontab.get_crontab(older._id, (_error, job) => resolve(job)));
      const newerJob = await new Promise((resolve) => crontab.get_crontab(newer._id, (_error, job) => resolve(job)));
      const olderTimestamp = Date.parse(olderJob.timestamp);
      const newerTimestamp = Date.parse(newerJob.timestamp);
      expect(olderTimestamp).toBeGreaterThan(0);
      expect(newerTimestamp).toBeGreaterThan(0);
      expect(res.text).toContain(`data-order="${olderTimestamp}"`);
      expect(res.text).toContain(`data-order="${newerTimestamp}"`);
    });

    it('keeps the last successful run and counts failures while it cannot find one', async () => {
      const job = await createJob('panel-regression', 'echo panel-regression');
      await runJob(job);
      await setCommand(job, 'exit 3');
      await runJob(job);
      await runJob(job);
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.body.lastRun).toMatchObject({ status: 'failed', exitCode: 3 });
      expect(res.body.consecutiveFailures).toBe(2);
      expect(res.body.lastSuccess.exitCode).toBe(0);
    });

    it('resets the failure count as soon as a task succeeds again', async () => {
      const job = await createJob('panel-recovered', 'echo panel-recovered');
      await runJob(job);
      await setCommand(job, 'exit 1');
      await runJob(job);
      await runJob(job);
      await setCommand(job, 'echo panel-recovered');
      await runJob(job);
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.body.consecutiveFailures).toBe(0);
      expect(res.body.lastRun.status).toBe('completed');
    });

    it('records a cancelled run as a failure of the task, not as a success', async () => {
      const job = await createJob('panel-cancelled', `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`);
      const started = await new Promise((resolve) => {
        crontab.startManualRun(job._id, { actor: 'panel-tester' }, (error, run) => resolve(run));
      });
      expect(started.status).toBe('running');
      const activeTasks = await request(app).get('/api/tasks').expect(200);
      expect(activeTasks.body.items.find((item) => item.id === job._id).last_run)
        .toMatchObject({ operationId: started.operationId, status: 'running' });
      const activePanel = await request(app).get('/executions').query({ id: job._id }).expect(200);
      expect(activePanel.body.lastRun)
        .toMatchObject({ operationId: started.operationId, status: 'running' });
      await crontab.cancelManualRun(started.operationId, { actor: 'panel-tester' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.body.lastRun).toMatchObject({ status: 'cancelled', trigger: 'manual', actor: 'panel-tester' });
      expect(res.body.consecutiveFailures).toBe(1);
    });

    it('exposes a scheduled execution while its process is active', async () => {
      const job = await createJob(
        'panel-scheduled-running',
        `"${process.execPath}" -e "setTimeout(() => {}, 750)"`,
      );
      let completion;
      const completed = new Promise((resolve) => { completion = resolve; });
      crontab.runjob(job._id, { actor: 'scheduler-test' }, (error) => completion(error));
      for (let attempt = 0; attempt < 100 && !crontab.listActiveRuns([job._id])[job._id]; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const active = crontab.listActiveRuns([job._id])[job._id];
      expect(active).toMatchObject({ jobId: job._id, status: 'running' });
      const activeTasks = await request(app).get('/api/tasks').expect(200);
      expect(activeTasks.body.items.find((item) => item.id === job._id).last_run)
        .toMatchObject({ operationId: active.operationId, status: 'running' });
      const original = crontab.crontabs;
      crontab.crontabs = (callback) => callback([job]);
      try {
        const dashboard = await request(app).get('/').expect(200);
        const section = dashboard.text.match(
          /<article\b[^>]*\bid="dashboard-pending"[^>]*>[\s\S]*?<\/article>/,
        )?.[0] || '';
        expect(section).toContain('Every active task scheduled for today has started.');
        expect(section).not.toContain(job.name);
      } finally {
        crontab.crontabs = original;
      }
      expect(await completed).toBeFalsy();
      expect(crontab.listActiveRuns([job._id])[job._id]).toBeUndefined();
    });

    it('does not expose the command or any output through the panel', async () => {
      const job = await createJob('panel-secret', 'echo panel-secret-token');
      await runJob(job);
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.text).not.toContain('panel-secret-token');
      expect(res.body).not.toHaveProperty('command');
    });

    it('rejects an unknown task and a malformed identifier', async () => {
      expect((await request(app).get('/executions').query({ id: 'does-not-exist' })).status).toBe(404);
      expect((await request(app).get('/executions').query({ id: '../secret' })).status).toBe(400);
    });

    it('reports no next run for a paused task', async () => {
      const job = await createJob('panel-paused', 'echo panel-paused');
      await new Promise((resolve, reject) => crontab.status(job._id, true, (error) => (error ? reject(error) : resolve())));
      const res = await request(app).get('/executions').query({ id: job._id });
      expect(res.body.nextRun).toBeNull();
      expect(res.body.stopped).toBe(true);
    });
  });

  describe('Asynchronous manual execution', () => {
    it('returns an operation ID immediately and exposes the task name with its status', async () => {
      const job = await new Promise((resolve, reject) => {
        crontab.create_new('async-run', 'echo async-run', '* * * * *', false, {}, {}, (error, created) => {
          if (error) reject(error);
          else resolve(created);
        });
      });
      const started = await request(app).post('/runjob').send({ _id: job._id });
      expect(started.status).toBe(202);
      expect(started.body.operationId).toMatch(/^[a-f0-9-]{36}$/);
      const status = await request(app).get('/runjob/status').query({ operationId: started.body.operationId });
      expect(status.status).toBe(200);
      expect(['running', 'completed']).toContain(status.body.status);
      expect(status.body.jobName).toBe('async-run');
    });

    it('persists manual-run state and limits concurrent runs per actor', async () => {
      const createJob = (name) => new Promise((resolve, reject) => {
        crontab.create_new(name, `"${process.execPath}" -e "setTimeout(() => {}, 500)"`, '* * * * *', false, {}, {}, (error, job) => {
          if (error) reject(error);
          else resolve(job);
        });
      });
      const start = (job, actor) => new Promise((resolve) => {
        crontab.startManualRun(job._id, { actor }, (error, run) => resolve({ error, run }));
      });
      const firstJob = await createJob('manual-run-alice');
      const secondJob = await createJob('manual-run-bob');
      const first = await start(firstJob, 'alice');
      const second = await start(secondJob, 'bob');
      const duplicate = await start(firstJob, 'alice');

      expect(first.error).toBeNull();
      expect(second.error).toBeNull();
      expect(first.run).toMatchObject({ actor: 'alice', status: 'running' });
      expect(second.run).toMatchObject({ actor: 'bob', status: 'running' });
      expect(crontab.getManualRun(first.run.operationId)).toMatchObject({ operationId: first.run.operationId, actor: 'alice' });
      expect(duplicate.error).toMatchObject({ statusCode: 409 });

      crontab.cancelManualRun(first.run.operationId, { actor: 'alice' });
      crontab.cancelManualRun(second.run.operationId, { actor: 'bob' });
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 1000;
        const waitForCompletion = () => {
          const runs = [first.run.operationId, second.run.operationId].map(crontab.getManualRun);
          if (runs.every((run) => run.status !== 'running')) return resolve();
          if (Date.now() >= deadline) return reject(new Error('Manual runs did not stop in time'));
          return setTimeout(waitForCompletion, 25);
        };
        waitForCompletion();
      });
    });

    it('does not interrupt an active manual execution when a scheduled runner starts', async () => {
      const create = (name, command) => new Promise((resolve, reject) => crontab.create_new(
        name, command, '* * * * *', false, {}, {},
        (error, job) => error ? reject(error) : resolve(job)
      ));
      const manual = await create('manual-recovery-isolation', `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`);
      const scheduled = await create('scheduled-recovery-isolation', 'echo scheduled-recovery-isolation');
      const started = await new Promise((resolve, reject) => crontab.startManualRun(
        manual._id, { actor: 'recovery-isolation' }, (error, run) => error ? reject(error) : resolve(run)
      ));
      try {
        const runner = spawnSync(process.execPath, [path.join(__dirname, '../bin/crontab-ui-runner.js'), scheduled._id], {
          env: { ...process.env, CRON_DB_PATH: testDbPath }, encoding: 'utf8', timeout: 10000,
        });
        expect(runner.status).toBe(0);
        expect(crontab.getManualRun(started.operationId).status).toBe('running');
        const duplicate = await new Promise(resolve => crontab.startManualRun(
          manual._id, { actor: 'recovery-isolation' }, error => resolve(error)
        ));
        expect(duplicate).toMatchObject({ statusCode: 409 });
        const panel = await request(app).get('/executions').query({ id: scheduled._id });
        expect(panel.body.lastRun).toMatchObject({ trigger: 'scheduled', status: 'completed' });
      } finally {
        await new Promise(resolve => crontab.shutdownManualRuns(resolve));
      }
    }, 25000);

    it('backs off manual run polling, honours Retry-After and pauses hidden tabs', () => {
      const delays = [];
      const timers = [];
      const responses = [
        { status: 'running' }, { status: 'running' }, { status: 429, retryAfter: '7' },
        { status: 'running' }, { status: 'completed', jobName: 'Import <ETL> & Reports' },
      ];
      let requests = 0;
      const listeners = {};
      const jquery = () => {};
      jquery.get = () => {
        requests += 1;
        const response = responses.shift();
        return {
          done(callback) {
            if (response.status !== 429) callback(response);
            return { fail(callback) {
              if (response.status === 429) callback({ status: 429, getResponseHeader: () => response.retryAfter });
            } };
          },
        };
      };
      const auditLink = {
        hidden: true,
        setAttribute(name, value) { this[name] = value; },
        removeAttribute(name) { delete this[name]; },
      };
      const elements = { 'info-audit-link': auditLink };
      const document = {
        hidden: false,
        addEventListener(name, callback) { listeners[name] = callback; },
        removeEventListener(name) { delete listeners[name]; },
        querySelector: () => null,
        getElementById(id) {
          elements[id] ||= {};
          return elements[id];
        },
      };
      const context = {
        $: jquery, document, sessionStorage: { setItem() {}, removeItem() {} },
        bootstrap: { Modal: { getOrCreateInstance: () => ({ show() {} }) } },
        setTimeout(callback, delay) { delays.push(delay); timers.push(callback); },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), context);
      context.i18n = require('../config/i18n').dictionaries.en;
      context.routes = { run_status: '/runjob/status', audit_operation: '/cron/audit/operation' };
      context.trackManualRun('test-job', '7d0c3a1e-5b2f-4c8d-9e6a-112233445566');
      timers.shift()();
      timers.shift()();
      document.hidden = true;
      timers.shift()();
      expect(requests).toBe(3);
      document.hidden = false;
      listeners.visibilitychange();
      timers.shift()();

      expect(delays).toEqual([1500, 2250, 7000, 3375]);
      expect(requests).toBe(5);
      expect(elements['info-title'].textContent).toBe(context.i18n.runComplete);
      expect(elements['info-body'].textContent).toBe('Task “Import <ETL> & Reports” finished. Audit operation ID: 7d0c3a1e-5b2f-4c8d-9e6a-112233445566');
      expect(auditLink.hidden).toBe(false);
      expect(auditLink.href).toBe('/cron/audit/operation?operationId=7d0c3a1e-5b2f-4c8d-9e6a-112233445566');
      context.errorMessageBox('Unrelated failure', 'unrelated-operation');
      expect(auditLink.hidden).toBe(true);
      expect(auditLink.href).toBeUndefined();
      context.errorMessageBox('Run failed', 'bb547d75-1d2e-4f3a-9b8c-0123456789ab');
      expect(auditLink.hidden).toBe(false);
      expect(auditLink.href).toBe('/cron/audit/operation?operationId=bb547d75-1d2e-4f3a-9b8c-0123456789ab');
      context.errorMessageBox('Invalid note', '');
      expect(auditLink.hidden).toBe(true);
      const now = Date.parse('Sun, 20 Dec 2026 01:27:48 GMT');
      expect(context.retryAfterDelayMs('Sun, 20 Dec 2026 01:28:08 GMT', now)).toBe(20000);
      expect(context.retryAfterDelayMs('not a date', now)).toBe(30000);
    });

    it('restores active manual run controls from server state and clears them on completion', () => {
      let cancelButton = null;
      const makeElement = () => ({
        dataset: {},
        children: [],
        classList: { add() {}, remove() {} },
        setAttribute() {},
        addEventListener() {},
        remove() { if (this === cancelButton) cancelButton = null; },
        replaceChildren(...children) { this.children = children; },
      });
      const button = makeElement();
      button.after = (created) => { cancelButton = created; };
      button.parentNode = {
        querySelector: () => cancelButton,
      };
      const context = {
        document: {
          addEventListener() {},
          querySelector: () => button,
          createElement: makeElement,
        },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), context);
      context.i18n = require('../config/i18n').dictionaries.en;
      context.crontabs = [];
      context.updateTaskRunState('test-job', {
        operationId: 'active-operation',
        status: 'running',
        trigger: 'manual',
      });
      expect(button.disabled).toBe(true);
      expect(button.dataset.activeOperation).toBe('active-operation');
      expect(cancelButton.dataset.cancelRunJob).toBe('test-job');
      expect(cancelButton.dataset.operationId).toBe('active-operation');

      context.updateTaskRunState('test-job', {
        operationId: 'active-operation',
        status: 'completed',
        trigger: 'manual',
      });
      expect(button.disabled).toBe(false);
      expect(button.dataset.activeOperation).toBeUndefined();
      expect(cancelButton).toBeNull();
    });

    it.each([
      ['en', 'Nightly import', 'Nightly import', 'service recovery'],
      ['pt', 'Importação nocturna', 'Importação nocturna', 'recuperação do serviço'],
      ['pt', undefined, 'test-job', 'recuperação do serviço'],
    ])('presents an interrupted manual run as an error in %s (name: %s)', (locale, jobName, taskLabel, recoveryText) => {
      const elements = {};
      const jquery = () => {};
      jquery.get = () => ({ done(callback) {
        callback({ status: 'interrupted', jobName, result: { terminationReason: 'service_restart' } });
        return { fail() {} };
      } });
      const context = {
        $: jquery, sessionStorage: { setItem() {}, removeItem() {} },
        document: { addEventListener() {}, querySelector: () => null, getElementById(id) {
          if (id === 'info-audit-link') return null;
          elements[id] ||= {};
          return elements[id];
        } },
        bootstrap: { Modal: { getOrCreateInstance: () => ({ show() {} }) } },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/script.js'), 'utf8'), context);
      context.i18n = require('../config/i18n').dictionaries[locale];
      context.routes = { run_status: '/runjob/status' };
      context.trackManualRun('test-job', 'interrupted-test-operation');
      expect(elements['info-title'].textContent).toBe(context.i18n.error);
      expect(elements['info-body'].textContent).toContain('interrupted-test-operation');
      expect(elements['info-body'].textContent).toContain(taskLabel);
      expect(elements['info-body'].textContent).toContain(recoveryText);
    });

    it('marks unfinished persisted manual runs as interrupted during recovery', async () => {
      const job = await new Promise((resolve, reject) => {
        crontab.create_new('manual-run-recovery', `"${process.execPath}" -e "setTimeout(() => {}, 1000)"`, '* * * * *', false, {}, {}, (error, created) => {
          if (error) reject(error);
          else resolve(created);
        });
      });
      const started = await new Promise((resolve, reject) => {
        crontab.startManualRun(job._id, { actor: 'recovery-user' }, (error, run) => (error ? reject(error) : resolve(run)));
      });

      expect(crontab.recoverManualRuns()).toBe(1);
      expect(crontab.getManualRun(started.operationId)).toMatchObject({
        status: 'interrupted',
        result: { terminationReason: 'service_restart' },
      });
      crontab.shutdownManualRuns();
    });

    it('does not throw when completing a manual run after the database is closed', () => {
      const operationId = 'regression-test-operation';
      // Simula SqliteDatastore com base de dados fechada (this.database === null),
      // que ocorre após crontab.close_db() durante encerramento do serviço.
      const closedDatastore = { database: null };
      const bound = SqliteDatastore.prototype.completeManualRun.bind(closedDatastore);
      expect(() => bound(operationId, 'completed', Date.now(), { exitCode: 0 })).not.toThrow();
    });

    it('stores execution output in the managed log directory instead of CRON_PATH', async () => {
      const job = await new Promise((resolve, reject) => {
        crontab.create_new('managed-output', `"${process.execPath}" -e "process.stdout.write('managed-output')"`, '* * * * *', false, {}, {}, (error, created) => {
          if (error) reject(error);
          else resolve(created);
        });
      });
      const error = await new Promise((resolve) => crontab.runjob(job._id, (runError) => resolve(runError)));
      expect(error).toBeNull();
      expect(fs.readFileSync(path.join(crontab.output_folder, `${job._id}.stdout`), 'utf8')).toBe('managed-output');
      expect(fs.existsSync(path.join(testDbPath, `${job._id}.stdout`))).toBe(false);
    });

    it('does not expose service secrets to scheduled commands', async () => {
      const originalSecret = process.env.CRON_UI_EXECUTION_SECRET;
      const originalAllowlist = process.env.TASK_ENV_ALLOWLIST;
      const originalEnvironment = fs.existsSync(crontab.env_file) ? fs.readFileSync(crontab.env_file, 'utf8') : null;
      process.env.CRON_UI_EXECUTION_SECRET = 'must-not-reach-task';
      process.env.TASK_ENV_ALLOWLIST = 'SAFE_VALUE';
      fs.writeFileSync(crontab.env_file, 'SAFE_VALUE=allowed\nCRON_UI_EXECUTION_SECRET=must-not-reach-task');
      try {
        const job = await new Promise((resolve, reject) => {
          crontab.create_new('isolated-environment', `"${process.execPath}" -e "process.stdout.write((process.env.SAFE_VALUE || 'missing') + ':' + (process.env.CRON_UI_EXECUTION_SECRET || 'not-exposed'))"`, '* * * * *', false, {}, {}, (error, created) => {
            if (error) reject(error);
            else resolve(created);
          });
        });
        const error = await new Promise((resolve) => crontab.runjob(job._id, (runError) => resolve(runError)));
        expect(error).toBeNull();
        expect(fs.readFileSync(path.join(crontab.output_folder, `${job._id}.stdout`), 'utf8')).toBe('allowed:not-exposed');
      } finally {
        if (originalSecret === undefined) delete process.env.CRON_UI_EXECUTION_SECRET;
        else process.env.CRON_UI_EXECUTION_SECRET = originalSecret;
        if (originalAllowlist === undefined) delete process.env.TASK_ENV_ALLOWLIST;
        else process.env.TASK_ENV_ALLOWLIST = originalAllowlist;
        if (originalEnvironment === null) fs.rmSync(crontab.env_file, { force: true });
        else fs.writeFileSync(crontab.env_file, originalEnvironment);
      }
    });
  });

  describe('Mail profile validation', () => {
    it('should reject an unknown server-side mail profile', async () => {
      const res = await request(app).post('/save').send({
        _id: -1, name: 'invalid-profile', command: 'echo hello',
        schedule: '* * * * *', logging: false, mailing: { profileId: 'unknown' },
      });
      expect(res.status).toBe(400);
    });

    it('should accept a configured mail profile without exposing its credentials', async () => {
      const res = await request(app).post('/save').send({
        _id: -1, name: 'valid-profile', command: 'echo hello',
        schedule: '* * * * *', logging: false, mailing: { profileId: 'operations' },
      });
      expect(res.status).toBe(200);
      const page = await request(app).get('/tasks');
      expect(page.text).toContain('"profileId":"operations"');
      expect(page.text).not.toContain('mailer:password');
    });

    it('defaults a selected mail profile to notifications on failure', async () => {
      const res = await request(app).post('/save').send({
        _id: -1, name: 'failure-only-profile', command: 'echo hello',
        schedule: '* * * * *', logging: false, mailing: { profileId: 'operations' },
      });
      expect(res.status).toBe(200);
      const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
      expect(jobs.find((job) => job.name === 'failure-only-profile').mailing).toEqual({ profileId: 'operations', policy: 'onFailure' });
    });

    it('rejects an invalid mail notification policy', async () => {
      const res = await request(app).post('/save').send({
        _id: -1, name: 'invalid-policy', command: 'echo hello',
        schedule: '* * * * *', logging: false, mailing: { profileId: 'operations', policy: 'sometimes' },
      });
      expect(res.status).toBe(400);
    });

    it('renders only safe mail profile ids for task notifications', async () => {
      const page = await request(app).get('/tasks');
      expect(page.text).toContain('id="job-mail-profile"');
      expect(page.text).toContain('<option value="operations">operations</option>');
      expect(page.text).toContain('No email notification');
      expect(page.text).not.toContain('mailer:password');
      const clientScript = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'script.js'), 'utf8');
      expect(clientScript).toContain("$('#job-mail-profile').val(job.mailing && job.mailing.profileId ? job.mailing.profileId : '');");
      expect(clientScript).toContain("$('#job-mail-policy').val(job.mailing && job.mailing.policy ? job.mailing.policy : 'onFailure');");
      expect(clientScript).toContain("var profileId = $('#job-mail-profile').val();");
    });

    it('sends mail only for the configured execution outcome', () => {
      expect(crontab.should_send_mail({ profileId: 'operations' }, true)).toBe(true);
      expect(crontab.should_send_mail({ profileId: 'operations' }, false)).toBe(false);
      expect(crontab.should_send_mail({ profileId: 'operations', policy: 'onSuccess' }, true)).toBe(false);
      expect(crontab.should_send_mail({ profileId: 'operations', policy: 'onSuccess' }, false)).toBe(true);
      expect(crontab.should_send_mail({ profileId: 'operations', policy: 'always' }, true)).toBe(true);
      expect(crontab.should_send_mail({}, true)).toBe(false);
    });
  });

  describe('POST /stop and /start', () => {
    let jobId;

    beforeAll(async () => {
      const res = await request(app).get('/tasks');
      const match = res.text.match(/stopJob\('([^']+)'\)/);
      jobId = match ? match[1] : null;
    });

    it('should stop a job', async () => {
      if (!jobId) return;
      const res = await request(app)
        .post('/stop')
        .send({ _id: jobId });
      expect(res.status).toBe(200);
    });

    it('should start a job', async () => {
      if (!jobId) return;
      const res = await request(app)
        .post('/start')
        .send({ _id: jobId });
      expect(res.status).toBe(200);
    });
  });

  describe('GET /backup', () => {
    it('should create a backup', async () => {
      const res = await request(app).post('/backup');
      expect(res.status).toBe(200);
      const latest = crontab.get_backup_names()[0];
      expect(isSqliteFile(path.join(testDbPath, latest))).toBe(true);
    });
  });

  describe('GET /export', () => {
    it('should export the database', async () => {
      const res = await request(app).get('/export');
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain('crontab.db');
    });
  });

  describe('POST /save (duplicate)', () => {
    it('should duplicate an existing job', async () => {
      const page = await request(app).get('/tasks');
      const match = page.text.match(/duplicateJob\('([^']+)'\)/);
      const jobId = match ? match[1] : null;
      if (!jobId) return;

      const jobMatch = page.text.match(/test-job/);
      expect(jobMatch).not.toBeNull();

      const res = await request(app)
        .post('/save')
        .send({
          _id: -1,
          name: 'test-job (copy)',
          command: 'echo hello',
          schedule: '* * * * *',
          logging: 'false',
          mailing: {},
        });
      expect(res.status).toBe(200);

      const afterPage = await request(app).get('/tasks');
      expect(afterPage.text).toContain('test-job (copy)');
    });
  });

  describe('GET /preview_crontab', () => {
    beforeAll(async () => {
      await new Promise((resolve, reject) => crontab.create_new(
        'preview-fixture', 'echo preview-fixture', '* * * * *', false, {}, {},
        error => error ? reject(error) : resolve()
      ));
    });

    it('should return the crontab preview as plain text', async () => {
      const res = await request(app).get('/preview_crontab');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.text).toContain('crontab-ui-runner.js');
    });

    it('should delegate scheduled execution to the bounded runner', async () => {
      const res = await request(app).get('/preview_crontab');
      expect(res.text).toContain('crontab-ui-runner.js');
    });

    it('should only include active (non-stopped) jobs', async () => {
      const page = await request(app).get('/tasks');
      const match = page.text.match(/stopJob\('([^']+)'\)/);
      if (!match) return;

      await request(app).post('/stop').send({ _id: match[1] });

      const res = await request(app).get('/preview_crontab');
      const lines = res.text.trim().split('\n').filter((l) => l.includes('echo hello'));
      const activePage = await request(app).get('/tasks');
      const activeCount = (activePage.text.match(/stopJob\('/g) || []).length;
      expect(lines.length).toBe(activeCount);

      await request(app).post('/start').send({ _id: match[1] });
    });
  });

  describe('GET /installed_crontab', () => {
    it('returns the installed schedule rather than regenerating a preview', async () => {
      const installed = { content: '* * * * * COMMAND_TIMEOUT_MS=300000 old-runner\n', source: 'system', confirmed: true };
      const isolatedApp = createApp({ readInstalledCrontab: callback => callback(null, installed) });
      const response = await request(isolatedApp).get('/installed_crontab');
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual(installed);
    });

    it('reads the native scheduler through the bounded crontab reader', async () => {
      const result = await new Promise((resolve, reject) => crontab.get_installed_crontab(
        (error, value) => error ? reject(error) : resolve(value),
        callback => callback(null, '# actual native schedule\n')
      ));
      expect(result).toEqual({ content: '# actual native schedule\n', source: 'system', confirmed: true });
    });

    it('only confirms a Docker schedule when the acknowledgement matches its contents', async () => {
      const originalDocker = process.env.CRON_IN_DOCKER;
      const originalUser = process.env.CRON_USER;
      process.env.CRON_IN_DOCKER = 'true';
      process.env.CRON_USER = 'installed-test';
      const file = path.join(testDbPath, 'installed-test');
      const stateFile = crontab.scheduler_reload_state_file(file);
      const content = '# installed Docker schedule\n';
      const read = () => new Promise((resolve, reject) => crontab.get_installed_crontab(
        (error, value) => error ? reject(error) : resolve(value)
      ));
      try {
        fs.writeFileSync(file, content);
        expect(await read()).toEqual({ content, source: 'docker', confirmed: false });
        fs.writeFileSync(stateFile, JSON.stringify({ digest: 'stale' }));
        expect((await read()).confirmed).toBe(false);
        fs.writeFileSync(stateFile, JSON.stringify({ digest: crypto.createHash('sha256').update(content).digest('hex') }));
        expect((await read()).confirmed).toBe(true);
      } finally {
        if (originalDocker === undefined) delete process.env.CRON_IN_DOCKER;
        else process.env.CRON_IN_DOCKER = originalDocker;
        if (originalUser === undefined) delete process.env.CRON_USER;
        else process.env.CRON_USER = originalUser;
        fs.rmSync(file, { force: true });
        fs.rmSync(stateFile, { force: true });
      }
    });
  });

  describe('GET /diagnostics', () => {
    it('returns aggregated web and scheduler health diagnostics', async () => {
      const res = await request(app).get('/diagnostics');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.body.status).toBe('ok');
      expect(res.body.version).toBe(require('../package.json').version);
      expect(res.body).toMatchObject({ commit: expect.any(String), image: expect.any(String) });
      expect(typeof res.body.hostname).toBe('string');
      expect(Number.isInteger(res.body.pid)).toBe(true);
      expect(typeof res.body.timestamp).toBe('string');
      expect(res.body.scheduler).toMatchObject({ mode: 'native', running: null, monitored: false });
      expect(res.body.web).toEqual({ status: 'ok' });
    });

    it('reports the scheduler separately from the web process', () => {
      const { schedulerHealth } = require('../lib/scheduler-health');
      const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'));
      try {
        fs.mkdirSync(path.join(proc, '42'));
        fs.writeFileSync(path.join(proc, '42', 'cmdline'), '/usr/bin/supercronic\0-quiet\0/etc/crontabs/node');
        expect(schedulerHealth({ inDocker: true, procRoot: proc }).running).toBe(true);
        fs.rmSync(path.join(proc, '42'), { recursive: true });
        const stopped = schedulerHealth({ inDocker: true, procRoot: proc, readReloadState: () => ({ digest: 'x' }) });
        expect(stopped).toMatchObject({ mode: 'docker', running: false, lastReload: { digest: 'x' } });
        expect(schedulerHealth({ inDocker: true, procRoot: path.join(proc, 'missing') }).running).toBeNull();
      } finally {
        fs.rmSync(proc, { recursive: true, force: true });
      }
    });
  });

  describe('Input validation', () => {
    it('should reject an invalid cron schedule on job creation', async () => {
      const res = await request(app).post('/save').send({
        _id: -1, name: 'invalid-cron-save', command: 'echo hello',
        schedule: 'not-a-cron', logging: false, mailing: {},
      });
      expect(res.status).toBe(400);
    });

    it('should render persisted HTML as text instead of executable markup', async () => {
      const payload = '<img src=x onerror=alert(1)>';
      const saved = await request(app).post('/save').send({
        _id: -1, name: payload, command: payload,
        schedule: '* * * * *', logging: false, mailing: {},
      });
      expect(saved.status).toBe(200);
      const page = await request(app).get('/tasks');
      expect(page.text).not.toContain(payload);
      expect(page.text).toContain('\\u003cimg src=x onerror=alert(1)\\u003e');
    });

    it('should reject path traversal in db param', async () => {
      const res = await request(app).get('/restore?db=../../etc/passwd');
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Invalid backup parameter');
    });

    it('should reject invalid characters in id param', async () => {
      const res = await request(app).get('/logger?id=../../../etc/passwd');
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Invalid id parameter');
    });

    it('should reject non-backup files in recovery routes', async () => {
      const res = await request(app).get('/restore?db=crontab.db');
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Invalid backup parameter');
    });

    it('should allow valid id param', async () => {
      const res = await request(app).get('/logger?id=abc123_test-id');
      expect(res.status).toBe(200);
    });

    it('should reject an invalid job id in a mutating route', async () => {
      const res = await request(app).post('/runjob').send({ _id: '../bad' });
      expect(res.status).toBe(400);
      expect(res.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/);
    });

    it('should reject an environment payload containing a NUL byte', async () => {
      const res = await request(app).post('/crontab').send({ env_vars: 'PATH=/bin\0BAD=1' });
      expect(res.status).toBe(400);
    });

    it.each(['export PATH=/bin', 'PATH=$(whoami)', 'PATH=`whoami`', 'PATH=/bin;id', 'PATH=/bin&&id', 'PATH=/bin|id', 'lowercase=/bin'])('rejects shell syntax or invalid environment names', async (env_vars) => {
      const res = await request(app).post('/crontab').send({ env_vars });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /remove', () => {
    let jobId;

    beforeAll(async () => {
      const res = await request(app).get('/tasks');
      const match = res.text.match(/deleteJob\('([^']+)'\)/);
      jobId = match ? match[1] : null;
    });

    it('should remove a job', async () => {
      if (!jobId) return;
      const res = await request(app)
        .post('/remove')
        .send({ _id: jobId });
      expect(res.status).toBe(200);
    });

    it('should remove the duplicated job too', async () => {
      const page = await request(app).get('/tasks');
      const match = page.text.match(/deleteJob\('([^']+)'\)/);
      if (!match) return;
      const res = await request(app)
        .post('/remove')
        .send({ _id: match[1] });
      expect(res.status).toBe(200);
    });
  });

  describe('POST /cleanup-logs', () => {
    it("removes this task's error and output logs, including rotations", async () => {
      const id = `cleanup-${crypto.randomUUID()}`;
      const otherId = `other-${crypto.randomUUID()}`;
      const logFolder = path.join(testDbPath, 'logs');
      const files = [
        `${id}.log`, `${id}.stdout.log`, `${id}.log.1`, `${id}.stdout.log.2`,
        `${otherId}.log`,
      ];
      try {
        files.forEach((file) => fs.writeFileSync(path.join(logFolder, file), 'test log'));
        const res = await request(app).post('/cleanup-logs').send({ _id: id });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id, deleted: 4 });
        files.slice(0, 4).forEach((file) => expect(fs.existsSync(path.join(logFolder, file))).toBe(false));
        expect(fs.existsSync(path.join(logFolder, files[4]))).toBe(true);
      } finally {
        files.forEach((file) => fs.rmSync(path.join(logFolder, file), { force: true }));
      }
    });

    it('rejects invalid task ids', async () => {
      const res = await request(app).post('/cleanup-logs').send({ _id: '../outside' });
      expect(res.status).toBe(400);
    });

    it('requires a task id', async () => {
      const res = await request(app).post('/cleanup-logs').send({});
      expect(res.status).toBe(400);
    });
  });

  describe('GET /logger', () => {
    it('should return no errors message when no log exists', async () => {
      const res = await request(app).get('/logger?id=nonexistent');
      expect(res.status).toBe(200);
      expect(res.text).toContain('No errors logged yet');
    });

    it('should return text/plain content type when no log exists', async () => {
      const res = await request(app).get('/logger?id=nonexistent');
      expect(res.headers['content-type']).toContain('text/plain');
    });

    it('should return text/plain and no-store when log file exists', async () => {
      const logFile = path.join(testDbPath, 'logs', 'testlog.log');
      fs.writeFileSync(logFile, 'some error output\n');
      const res = await request(app).get('/logger?id=testlog');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.text).toContain('some error output');
      fs.unlinkSync(logFile);
    });
  });

  describe('GET /stdout', () => {
    it('should return no errors message when no log exists', async () => {
      const res = await request(app).get('/stdout?id=nonexistent');
      expect(res.status).toBe(200);
      expect(res.text).toContain('No errors logged yet');
    });

    it('should return text/plain content type when no log exists', async () => {
      const res = await request(app).get('/stdout?id=nonexistent');
      expect(res.headers['content-type']).toContain('text/plain');
    });

    it('should return text/plain and no-store when stdout log exists', async () => {
      const logFile = path.join(testDbPath, 'logs', 'teststdout.stdout.log');
      fs.writeFileSync(logFile, 'some stdout output\n');
      const res = await request(app).get('/stdout?id=teststdout');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.text).toContain('some stdout output');
      fs.unlinkSync(logFile);
    });
  });

  describe('POST /import_crontab', () => {
    it('waits for the complete system import before returning its result', async () => {
      const originalImport = crontab.import_crontab;
      let completed = false;
      crontab.import_crontab = (callback) => setTimeout(() => {
        completed = true;
        callback(null, { imported: 2, unchanged: 1 });
      }, 25);

      try {
        const res = await request(app).post('/import_crontab');
        expect(res.status).toBe(200);
        expect(completed).toBe(true);
        expect(res.body).toEqual({ imported: 2, unchanged: 1 });
      } finally {
        crontab.import_crontab = originalImport;
      }
    });

    it('imports valid entries atomically, creates a backup, and skips duplicates', async () => {
      const backupsBefore = crontab.get_backup_names().length;
      const result = await new Promise((resolve, reject) => {
        crontab.import_crontab((error, summary) => {
          if (error) return reject(error);
          return resolve(summary);
        }, (callback) => callback(null, [
          '# system crontab',
          '*/5 * * * * echo imported-job',
          '@reboot echo boot-job',
          'MAILTO=ops@example.test',
          '*/5 * * * * echo imported-job',
          'invalid cron line',
        ].join('\n')));
      });

      expect(result).toMatchObject({ imported: 2, unchanged: 1 });
      expect(crontab.get_backup_names().length).toBe(backupsBefore + 1);
      const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
      expect(jobs.filter((job) => job.command === 'echo imported-job')).toHaveLength(1);
      expect(jobs.some((job) => job.command === 'echo boot-job' && job.schedule === '@reboot')).toBe(true);
    });

    it('rejects a concurrent system import while the first operation owns the database lock', async () => {
      let releaseFirstImport;
      const firstImport = new Promise((resolve, reject) => {
        crontab.import_crontab((error) => (error ? reject(error) : resolve()), (callback) => {
          releaseFirstImport = callback;
        });
      });
      const conflict = await new Promise((resolve) => {
        crontab.import_crontab((error) => resolve(error), (callback) => callback(null, ''));
      });
      expect(conflict).toBeInstanceOf(Error);
      expect(conflict.statusCode).toBe(409);

      releaseFirstImport(null, '');
      await firstImport;
    });
  });

  describe('POST /import (auto-backup)', () => {
    function createCandidate(name, documents) {
      const candidate = path.join(testDbPath, name);
      createDatabaseFile(candidate, documents);
      const content = fs.readFileSync(candidate);
      fs.rmSync(candidate, { force: true });
      return content;
    }

    function createJob(name, command) {
      return new Promise((resolve, reject) => crontab.create_new(
        name, command, '* * * * *', false, {}, {}, (error, job) => (error ? reject(error) : resolve(job))
      ));
    }

    it('should create a backup before importing a db file', async () => {
      // small delay so backup filename (based on date) doesn't collide
      await new Promise((r) => setTimeout(r, 1100));
      const backupsBefore = fs.readdirSync(testDbPath)
        .filter((f) => f.startsWith('backup'));
      const dbContent = fs.readFileSync(path.join(testDbPath, 'crontab.db'));
      await request(app)
        .post('/import')
        .attach('import_file', dbContent, 'crontab.db');
      const backupsAfter = fs.readdirSync(testDbPath)
        .filter((f) => f.startsWith('backup'));
      expect(backupsAfter.length).toBe(backupsBefore.length + 1);
    });

    it('rejects multiple uploaded files and preserves the active database', async () => {
      const before = fs.readFileSync(path.join(testDbPath, 'crontab.db'), 'utf8');
      const response = await request(app)
        .post('/import')
        .attach('import_file', Buffer.from(''), 'first.db')
        .attach('import_file', Buffer.from(''), 'second.db');

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('A single .db import file is required');
      expect(fs.readFileSync(path.join(testDbPath, 'crontab.db'), 'utf8')).toBe(before);
      expect(fs.readdirSync(testDbPath).some((file) => file.startsWith('.import-'))).toBe(false);
    });

    it('previews a merge without changing tasks, then keeps existing tasks and skips exact duplicates', async () => {
      const suffix = crypto.randomUUID();
      const existing = await createJob(`merge-existing-${suffix}`, `echo existing-${suffix}`);
      const candidate = createCandidate(`merge-${suffix}.db`, [
        { _id: 'duplicate', name: existing.name, command: existing.command, schedule: existing.schedule },
        { _id: 'conflict', name: existing.name, command: `echo conflict-${suffix}`, schedule: '* * * * *' },
        { _id: 'new', name: `merge-new-${suffix}`, command: `echo new-${suffix}`, schedule: '*/5 * * * *' },
      ]);
      const before = await new Promise((resolve) => crontab.crontabs(resolve));

      const preview = await request(app).post('/import')
        .field('mode', 'merge').field('dryRun', 'true')
        .attach('import_file', candidate, 'candidate.db');
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ preview: true, mode: 'merge', incoming: 3, added: 2, skipped: 1, conflicts: 1 });
      expect((await new Promise((resolve) => crontab.crontabs(resolve))).length).toBe(before.length);

      const applied = await request(app).post('/import')
        .field('mode', 'merge').field('dryRun', 'false')
        .attach('import_file', candidate, 'candidate.db');
      expect(applied.status).toBe(200);
      expect(applied.body).toMatchObject({ preview: false, mode: 'merge', added: 2, skipped: 1, conflicts: 1 });
      const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
      expect(jobs.filter((job) => job.command === existing.command)).toHaveLength(1);
      expect(jobs.some((job) => job.command === `echo conflict-${suffix}`)).toBe(true);
      expect(jobs.some((job) => job.command === `echo new-${suffix}`)).toBe(true);
    });

    it('replaces tasks only when the explicit replace mode is selected', async () => {
      const suffix = crypto.randomUUID();
      const existing = await createJob(`replace-existing-${suffix}`, `echo replace-existing-${suffix}`);
      const candidate = createCandidate(`replace-${suffix}.db`, [{
        _id: 'replacement', name: `replacement-${suffix}`, command: `echo replacement-${suffix}`,
        schedule: '* * * * *',
      }]);
      const applied = await request(app).post('/import')
        .field('mode', 'replace').field('dryRun', 'false')
        .attach('import_file', candidate, 'candidate.db');

      expect(applied.status).toBe(200);
      expect(applied.body).toMatchObject({ mode: 'replace', incoming: 1, replaced: expect.any(Number) });
      const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
      expect(jobs.some((job) => job._id === existing._id)).toBe(false);
      expect(jobs.some((job) => job.command === `echo replacement-${suffix}`)).toBe(true);
    });
  });

  describe('Command textarea', () => {
    it('should render a textarea for the command field', async () => {
      const res = await request(app).get('/tasks');
      expect(res.text).toContain('<textarea');
      expect(res.text).toContain('id="job-command"');
    });
  });

  describe('Database import normalisation', () => {
    function normalise(file) {
      return new Promise((resolve, reject) => crontab.normalise_database(file, (error) => {
        if (error) reject(error);
        else resolve();
      }));
    }

    function records(file) {
      return readJobsFromFile(file);
    }

    function writeCandidate(name, documents) {
      const file = path.join(testDbPath, name);
      fs.writeFileSync(file, documents.map((document) => JSON.stringify(document)).join('\n'));
      return file;
    }

    it('normalises a valid record, removes hooks and regenerates imported ids', async () => {
      const file = writeCandidate('normalise-valid.db', [{
        _id: 'externally-controlled-id', name: 'imported', command: 'echo imported',
        schedule: '* * * * *', stopped: false, logging: 'true', mailing: {},
        hook: 'touch /tmp/should-not-run', timestamp: 'old', created: 1, saved: true,
      }]);
      await normalise(file);
      expect(isSqliteFile(file)).toBe(true);
      const [job] = records(file);
      expect(job._id).not.toBe('externally-controlled-id');
      expect(job.hook).toBeUndefined();
      expect(job.command).toBe('echo imported');
      expect(job.logging).toBe(true);
    });

    it('accepts an empty datastore', async () => {
      const file = writeCandidate('normalise-empty.db', []);
      await normalise(file);
      expect(records(file)).toEqual([]);
    });

    it('preserves execution environments and structured task references', async () => {
      const file = path.join(testDbPath, `normalise-structured-${crypto.randomUUID()}.db`);
      createDatabaseFile(file, []);
      let datastore = new SqliteDatastore({ filename: file });
      const environment = datastore.createExecutionEnvironment({
        id: crypto.randomUUID(), code: 'python-etl-main', name: 'Python ETL', runtimeType: 'python',
        targetId: 'ubuntu-local', executablePath: '/opt/etl/python', defaultWorkingDirectory: '/opt/etl',
        description: '', enabled: true, actor: 'admin', now: Date.now(),
      });
      const job = {
        _id: 'structured-import-job', name: 'Structured import', schedule: '0 2 * * *',
        execution_mode: 'structured',
        structured_execution: {
          environment_id: environment.id, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
          arguments: ['--month', '2026-11'], timeout_ms: 60000, environment_variables: {},
        },
      };
      await new Promise((resolve, reject) => datastore.insert(job, (error) => error ? reject(error) : resolve()));
      datastore.close();

      await normalise(file);
      datastore = new SqliteDatastore({ filename: file });
      try {
        expect(datastore.getExecutionEnvironment(environment.id)).toMatchObject({ code: 'python-etl-main' });
        expect(datastore.getAllData()).toEqual([expect.objectContaining({
          execution_mode: 'structured',
          structured_execution: job.structured_execution,
        })]);
      } finally {
        datastore.close();
        fs.rmSync(file, { force: true });
      }
    });

    async function writeStructuredCandidate(targetId, runParameters) {
      const file = path.join(testDbPath, `normalise-run-parameters-${crypto.randomUUID()}.db`);
      createDatabaseFile(file, []);
      const datastore = new SqliteDatastore({ filename: file });
      const environment = datastore.createExecutionEnvironment({
        id: crypto.randomUUID(), code: `python-${crypto.randomUUID().slice(0, 8)}`, name: 'Python ETL', runtimeType: 'python',
        targetId, executablePath: '/opt/etl/python', defaultWorkingDirectory: '/opt/etl',
        description: '', enabled: true, actor: 'admin', now: Date.now(),
      });
      const job = {
        _id: `run-parameters-${crypto.randomUUID().slice(0, 8)}`, name: 'Parameterised import', schedule: '0 2 * * *',
        execution_mode: 'structured',
        structured_execution: {
          environment_id: environment.id, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
          arguments: ['--verbose'], timeout_ms: 60000, environment_variables: {}, run_parameters: runParameters,
        },
      };
      await new Promise((resolve, reject) => datastore.insert(job, (error) => error ? reject(error) : resolve()));
      datastore.close();
      return file;
    }

    it('preserves and normalises run parameters of an imported structured task', async () => {
      const file = await writeStructuredCandidate('container-local', [
        { name: 'date', flag: '--date', type: 'date', label: 'Processing date' },
      ]);
      try {
        await normalise(file);
        expect(records(file)[0].structured_execution.run_parameters).toEqual([{
          name: 'date', flag: '--date', type: 'date', label: 'Processing date', help: null, required: false,
          confirm: false, min_role: 'executor', style: 'separate', min: null, max: null, default: null,
        }]);
      } finally {
        fs.rmSync(file, { force: true });
      }
    });

    it('rejects imported run parameters that are invalid or target the Ubuntu agent', async () => {
      const invalid = await writeStructuredCandidate('container-local', [
        { name: 'verbose', flag: '--verbose', type: 'flag', label: 'Verbose' },
      ]);
      const agent = await writeStructuredCandidate('ubuntu-local', [
        { name: 'date', flag: '--date', type: 'date', label: 'Processing date' },
      ]);
      try {
        await expect(normalise(invalid)).rejects.toThrow(/fixed arguments/);
        await expect(normalise(agent)).rejects.toThrow(/not supported by this execution target/);
      } finally {
        fs.rmSync(invalid, { force: true });
        fs.rmSync(agent, { force: true });
      }
    });

    it('adds native-local when normalising a catalog from the previous v0.7 schema', async () => {
      const file = path.join(testDbPath, `normalise-pre-native-${crypto.randomUUID()}.db`);
      createDatabaseFile(file, []);
      const previous = new Database(file);
      previous.prepare("DELETE FROM execution_targets WHERE id = 'native-local'").run();
      previous.close();

      await normalise(file);
      const datastore = new SqliteDatastore({ filename: file });
      try {
        expect(datastore.listExecutionTargets().map((target) => target.id)).toContain('native-local');
        expect(datastore.listExecutionTargets().find((target) => target.id === 'native-local'))
          .toMatchObject({ type: 'native_local', healthStatus: 'unavailable' });
      } finally {
        datastore.close();
        fs.rmSync(file, { force: true });
      }
    });

    it('migrates an existing NeDB database to SQLite while retaining the legacy source', () => {
      const folder = path.join(testDbPath, `legacy-migration-${Date.now()}`);
      const file = path.join(folder, 'crontab.db');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        _id: 'legacy-task', name: 'legacy task', command: 'echo legacy', schedule: '* * * * *',
        stopped: false, logging: false, mailing: {}, created: 1, saved: false,
      }));

      const legacyDatabase = new SqliteDatastore({ filename: file });
      expect(isSqliteFile(file)).toBe(true);
      expect(legacyDatabase.getAllData()).toEqual([expect.objectContaining({ _id: 'legacy-task', command: 'echo legacy' })]);
      legacyDatabase.close();
      expect(fs.readdirSync(folder).some((name) => name.startsWith('crontab.db.legacy-nedb-'))).toBe(true);
    });

    it.each([
      ['truncated NeDB', '{"name":'],
      ['invalid cron', JSON.stringify({ _id: 'invalid-cron', name: 'bad', command: 'echo bad', schedule: 'not-a-cron' })],
      ['command object', JSON.stringify({ _id: 'invalid-command', name: 'bad', command: { run: 'echo bad' }, schedule: '* * * * *' })],
      ['environment object', JSON.stringify({ _id: 'invalid-env', name: 'bad', command: 'echo bad', schedule: '* * * * *', env_vars: {} })],
      ['unexpected property', JSON.stringify({ _id: 'invalid-extra', name: 'bad', command: 'echo bad', schedule: '* * * * *', unknown: true })],
    ])('rejects %s without replacing the active database', async (_label, content) => {
      const candidate = path.join(testDbPath, `normalise-invalid-${Date.now()}.db`);
      fs.writeFileSync(candidate, content);
      await expect(normalise(candidate)).rejects.toThrow();
    });

    it('rejects a multi-record candidate when any record is invalid', async () => {
      const file = writeCandidate('normalise-partial.db', [
        { _id: 'valid-record', name: 'valid', command: 'echo valid', schedule: '* * * * *' },
        { _id: 'invalid-record', name: 'invalid', command: {}, schedule: '* * * * *' },
      ]);
      await expect(normalise(file)).rejects.toThrow('invalid command');
    });

    it('keeps the active database when an uploaded candidate is invalid', async () => {
      await request(app).post('/save').send({
        _id: -1, name: 'import-rollback-sentinel', command: 'echo preserved',
        schedule: '* * * * *', logging: false, mailing: {},
      });
      const invalid = Buffer.from(JSON.stringify({ _id: 'invalid-upload', name: 'bad', command: {}, schedule: '* * * * *' }));
      const response = await request(app).post('/import').attach('import_file', invalid, 'invalid.db');
      expect(response.status).toBe(500);
      const page = await request(app).get('/tasks');
      expect(page.text).toContain('import-rollback-sentinel');
      expect(page.text).toContain('echo preserved');
    });
  });

  describe('Backup recovery', () => {
    it.each(['en', 'pt'])('renders a readable, escaped backup preview in %s for both execution modes', async (locale) => {
      const { dictionaries, translate } = require('../config/i18n');
      const html = await require('ejs').renderFile(path.join(__dirname, '..', 'views', 'restore.ejs'), {
        locale,
        t: (key, values) => translate(locale, key, values),
        routes: JSON.stringify(require('../routes').routes),
        crontabs: JSON.stringify([
          { _id: 'legacy-preview', name: '<img src=x onerror=alert(1)>', command: 'echo <unsafe>', schedule: '* * * * *', stopped: true, timestamp: '2026-11-16T23:48:37Z' },
          { _id: 'structured-preview', name: 'Structured preview', execution_mode: 'structured',
            structured_execution: { script_path: '/opt/probes/check.py', arguments: ['<argument>'] },
            schedule: '0 0 1 1 *', stopped: false, timestamp: '2026-11-16T23:48:37Z' },
        ]),
        backups: [], db: 'backup-preview.db', currentRole: 'admin',
        currentPage: 'backups', authProvider: 'env', authEnabled: false,
        csrfToken: '', mailProfileIds: [], messages: JSON.stringify(dictionaries[locale]),
      });
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).toContain('echo &lt;unsafe&gt;');
      expect(html).toContain('/opt/probes/check.py');
      expect(html).toContain('&lt;argument&gt;');
      expect(html).toContain(translate(locale, 'disabled'));
      expect(html).toContain(translate(locale, 'active'));
      expect(html).toContain(translate(locale, 'backupRestoreHint'));
      expect(html).toContain('datetime="2026-11-16T23:48:37.000Z"');
      expect(html).not.toContain('table-primary');
      expect(html).toContain('data-action="restore-backup" data-db="backup-preview.db"');
      expect(html).toContain('data-action="delete-backup" data-db="backup-preview.db"');
    });

    it('should restore a persisted job from a backup', async () => {
      await request(app).post('/save').send({
        _id: -1, name: 'recovery-job', command: 'echo recover',
        schedule: '* * * * *', logging: false, mailing: {},
      });
      const backupResponse = await request(app).post('/backup');
      expect(backupResponse.status).toBe(200);
      const backup = fs.readdirSync(testDbPath)
        .filter((file) => file.startsWith('backup-')).sort().at(-1);
      expect(backup).toBeTruthy();
      const preview = await request(app).get(`/restore?db=${encodeURIComponent(backup)}`);
      expect(preview.status).toBe(200);
      expect(preview.text).toContain('data-action="restore-backup"');
      expect(preview.text).toContain(`data-db="${backup}"`);
      expect(preview.text).toContain('href="/execution-environments"');
      expect(preview.text).toContain('<option value="operations">operations</option>');
      const restored = await request(app).post(`/restore_backup?db=${encodeURIComponent(backup)}`);
      expect(restored.status).toBe(200);
      const page = await request(app).get('/tasks');
      expect(page.text).toContain('recovery-job');
    });

    it('preserves task identity and ownership, but requires publication review after restoration', async () => {
      const suffix = crypto.randomUUID();
      const created = await new Promise((resolve, reject) => crontab.create_new(
        `recovery-metadata-${suffix}`, `echo recovery-metadata-${suffix}`, '* * * * *', false, {},
        { owner: 'restore-owner', createdBy: 'restore-creator' },
        (error, job) => (error ? reject(error) : resolve(job))
      ));
      await new Promise((resolve, reject) => crontab.set_crontab({}, (error) => (error ? reject(error) : resolve()), (_file, callback) => callback(null)));
      const beforeBackup = await new Promise((resolve) => crontab.get_crontab(created._id, (error, job) => resolve(job)));
      expect(beforeBackup.saved).toBe(true);

      await new Promise((resolve, reject) => crontab.backup((error) => (error ? reject(error) : resolve())));
      const backup = fs.readdirSync(testDbPath).filter((file) => file.startsWith('backup-')).sort().at(-1);
      await new Promise((resolve, reject) => crontab.remove(created._id, (error) => (error ? reject(error) : resolve())));
      await new Promise((resolve, reject) => crontab.restore(backup, (error) => (error ? reject(error) : resolve())));

      const restored = await new Promise((resolve) => crontab.get_crontab(created._id, (error, job) => resolve(job)));
      expect(restored).toMatchObject({
        _id: created._id, owner: 'restore-owner', createdBy: 'restore-creator', saved: true, needsPublishReview: true,
      });
      const page = await request(app).get('/tasks');
      expect(page.text).toContain('"needsPublishReview":true');
      expect(page.text).toContain('Review and publish');
    });
  });

  it('restores user hashes and revokes sessions from the replaced account set', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-user-restore-'));
    const sourceFile = path.join(directory, 'source.db');
    const activeFile = path.join(directory, 'active.db');
    const backupFile = path.join(directory, 'backup.db');
    createDatabaseFile(sourceFile, []);
    createDatabaseFile(activeFile, []);
    const source = new SqliteDatastore({ filename: sourceFile });
    const active = new SqliteDatastore({ filename: activeFile });
    try {
      const sourceHash = await hashPassword('restored administrator password');
      source.createUser({
        id: crypto.randomUUID(), username: 'restored.admin', passwordHash: sourceHash,
        role: 'admin', active: true, actor: 'migration', now: Date.now(),
      });
      const previousHash = await hashPassword('old administrator password');
      active.createUser({
        id: crypto.randomUUID(), username: 'old.admin', passwordHash: previousHash,
        role: 'admin', active: true, actor: 'migration', now: Date.now(),
      });
      active.createSession({
        id: 'old-admin-session-123456', user: 'old.admin', issuedAt: Date.now(), expiresAt: Date.now() + 60000,
      });
      source.snapshotTo(backupFile);

      active.replaceDocuments([], active.getExecutionCatalog(), readUsersFromFile(backupFile));
      expect(active.getUserByUsername('restored.admin')).toMatchObject({ role: 'admin', active: true });
      expect(active.getUserByUsername('old.admin')).toBeNull();
      expect(active.getSession('old-admin-session-123456')).toBeNull();
      expect(active.getUserAuthentication('restored.admin').passwordHash).toBe(sourceHash);
    } finally {
      source.close();
      active.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

});

describe('Environment definitions', () => {
  it('parses multiple environment variables without shell evaluation', () => {
    expect(parseEnvironment('NAME=value\nOTHER=with spaces=and equals\nEMPTY=')).toEqual({
      NAME: 'value', OTHER: 'with spaces=and equals', EMPTY: '',
    });
  });

  it('preserves supported Unicode values', () => {
    expect(parseEnvironment('MESSAGE=olá Cabo Verde')).toEqual({ MESSAGE: 'olá Cabo Verde' });
  });
});

describe('Crontab publication', () => {
  function createJob(name, command) {
    return new Promise((resolve, reject) => crontab.create_new(
      name, command, '* * * * *', false, {}, {}, (error, job) => (error ? reject(error) : resolve(job))
    ));
  }

  function publish(environment, applyCrontab) {
    return new Promise((resolve, reject) => crontab.set_crontab(
      environment, (error) => (error ? reject(error) : resolve()), applyCrontab
    ));
  }

  it('uses a bounded command boundary and marks only the published snapshot as saved', async () => {
    const publishedJob = await createJob('publication-snapshot', 'echo publication-snapshot');
    let publishedFile;
    await publish({ PATH: '/usr/bin' }, (file, callback) => {
      publishedFile = file;
      createJob('publication-concurrent', 'echo publication-concurrent').then(() => callback(null));
    });

    expect(path.basename(publishedFile)).toBe('crontab');
    const publishedCrontab = fs.readFileSync(publishedFile, 'utf8');
    expect(publishedCrontab).toContain(`CRON_DB_PATH='${path.resolve(testDbPath)}' COMMAND_TIMEOUT_MS=`);
    expect(publishedCrontab).toContain(`COMMAND_TIMEOUT_MS=${require('../config/limits').useCommandTimeoutMs()}`);
    expect(publishedCrontab).toContain(publishedJob._id);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    expect(jobs.find((job) => job._id === publishedJob._id).saved).toBe(true);
    expect(jobs.find((job) => job.command === 'echo publication-concurrent').saved).toBe(false);
  });

  it('keeps the last valid schedule and leaves new tasks unpublished when applying fails', async () => {
    await createJob('publication-good', 'echo publication-good');
    let publishedFile;
    await publish({}, (file, callback) => { publishedFile = file; callback(null); });
    const before = fs.readFileSync(publishedFile, 'utf8');

    const rejected = await createJob('publication-rejected', 'echo publication-rejected');
    await expect(publish({}, (_file, callback) => callback(new Error('scheduler rejected the schedule'))))
      .rejects.toThrow('scheduler rejected the schedule');

    expect(fs.readFileSync(publishedFile, 'utf8')).toBe(before);
    expect(before).not.toContain(rejected._id);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    expect(jobs.find((job) => job._id === rejected._id).saved).toBe(false);
  });

  it('writes the Docker scheduler file for the unprivileged configured user', async () => {
    const previousDocker = process.env.CRON_IN_DOCKER;
    const previousUser = process.env.CRON_USER;
    process.env.CRON_IN_DOCKER = 'true';
    process.env.CRON_USER = 'node';
    let publishedFile;
    try {
      await publish({}, (file, callback) => { publishedFile = file; callback(null); });
      expect(path.basename(publishedFile)).toBe('node');
    } finally {
      if (previousDocker === undefined) delete process.env.CRON_IN_DOCKER;
      else process.env.CRON_IN_DOCKER = previousDocker;
      if (previousUser === undefined) delete process.env.CRON_USER;
      else process.env.CRON_USER = previousUser;
    }
  });

  it.each([[false, '5000'], [true, '5000'], [false, '0']])('preserves a custom database path in a fresh runner, Docker=%s, timeout=%s', (docker, timeoutMs) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "crontab runner '$`%-"));
    const projectRoot = path.resolve(__dirname, '..');
    const runnerPath = path.join(projectRoot, 'bin', 'crontab-ui-runner.js');
    const runtimeNames = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']);
    const runtimeEnvironment = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => runtimeNames.has(name.toUpperCase())));
    const guardPath = path.join(directory, 'runner-guard.js');
    fs.writeFileSync(guardPath, `if (require('path').resolve(process.env.CRON_DB_PATH || '.') !== ${JSON.stringify(directory)}) throw new Error('Runner database path mismatch');`);
    const publisherScript = `
      const fs = require('fs');
      const path = require('path');
      const crontab = require(${JSON.stringify(path.join(projectRoot, 'crontab.js'))});
      crontab.create_new('custom-database-runner', 'echo runner-db-path-ok', '* * * * *', false, {}, {}, (error, job) => {
        if (error) throw error;
        crontab.set_crontab({}, error => {
          if (error) throw error;
          const text = fs.readFileSync(path.join(crontab.db_folder, 'crontab-staging', ${JSON.stringify(docker ? 'node' : 'crontab')}), 'utf8');
          console.log('PUBLISHED ' + JSON.stringify({ jobId: job._id, text, publisherPid: process.pid }));
          crontab.close_db();
        }, (_file, done) => done(null));
      });
    `;
    try {
      const publisher = spawnSync(process.execPath, ['-e', publisherScript], {
        cwd: projectRoot,
        env: {
          ...runtimeEnvironment,
          CRON_DB_PATH: path.relative(projectRoot, directory),
          COMMAND_TIMEOUT_MS: timeoutMs,
          COMMAND_MAX_BUFFER: '2097152',
          ...(docker && { CRON_IN_DOCKER: 'true' }),
        },
        encoding: 'utf8', timeout: 10000,
      });
      expect(publisher.stderr).toBe('');
      expect(publisher.status).toBe(0);
      const published = JSON.parse(publisher.stdout.split(/\r?\n/)
        .find(line => line.startsWith('PUBLISHED ')).slice('PUBLISHED '.length));
      const quotedPath = "'" + directory.replace(/'/g, "'\\''") + "'";
      const expectedPath = docker ? quotedPath : quotedPath.replace(/%/g, '\\%');
      expect(published.text).toContain(`CRON_DB_PATH=${expectedPath} COMMAND_TIMEOUT_MS=${timeoutMs} COMMAND_MAX_BUFFER=2097152`);
      const runnerEnvironment = {
        ...runtimeEnvironment,
        NODE_OPTIONS: `--require=${JSON.stringify(guardPath)}`,
      };
      const command = published.text.trim().slice('* * * * * '.length);
      const runner = process.platform === 'win32'
        ? spawnSync(process.execPath, [runnerPath, published.jobId], {
          cwd: os.tmpdir(), env: { ...runnerEnvironment, CRON_DB_PATH: directory, COMMAND_TIMEOUT_MS: timeoutMs },
          encoding: 'utf8', timeout: 10000,
        })
        : spawnSync('/bin/sh', ['-c', docker ? command : command.replace(/\\%/g, '%')], {
          cwd: os.tmpdir(), env: runnerEnvironment, encoding: 'utf8', timeout: 10000,
        });
      expect(runner.stderr).toBe('');
      expect(runner.status).toBe(0);
      const datastore = new SqliteDatastore({ filename: path.join(directory, 'crontab.db') });
      try {
        expect(datastore.listExecutions(published.jobId, 10)).toEqual([
          expect.objectContaining({ trigger: 'scheduled', status: 'completed', exitCode: 0,
            runtime: expect.objectContaining({ timeoutMs: Number(timeoutMs), version: require('../package.json').version,
              hostname: os.hostname(), pid: expect.any(Number), codeHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
          }),
        ]);
        expect(datastore.listExecutions(published.jobId, 10)[0].runtime.pid).not.toBe(published.publisherPid);
        const audit = fs.readFileSync(path.join(directory, 'logs', 'operations.jsonl'), 'utf8')
          .trim().split(/\r?\n/).map(line => JSON.parse(line));
        const completed = audit.find(event => event.type === 'runjob' && event.status === 'completed');
        expect(completed.runtime).toEqual(datastore.listExecutions(published.jobId, 10)[0].runtime);
      } finally {
        datastore.close();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 25000);

  it('restores the environment and staged crontab when applying it fails', async () => {
    const stagedCrontab = path.join(testDbPath, 'crontab');
    const previousEnvironment = fs.existsSync(crontab.env_file) ? fs.readFileSync(crontab.env_file, 'utf8') : null;
    const previousCrontab = fs.existsSync(stagedCrontab) ? fs.readFileSync(stagedCrontab, 'utf8') : null;
    try {
      fs.writeFileSync(crontab.env_file, 'PATH=/before');
      fs.writeFileSync(stagedCrontab, '# previous crontab');

      await expect(publish({ PATH: '/after' }, (_file, callback) => callback(new Error('apply failed'))))
        .rejects.toThrow('apply failed');

      expect(fs.readFileSync(crontab.env_file, 'utf8')).toBe('PATH=/before');
      expect(fs.readFileSync(stagedCrontab, 'utf8')).toBe('# previous crontab');
    } finally {
      if (previousEnvironment === null) fs.rmSync(crontab.env_file, { force: true });
      else fs.writeFileSync(crontab.env_file, previousEnvironment);
      if (previousCrontab === null) fs.rmSync(stagedCrontab, { force: true });
      else fs.writeFileSync(stagedCrontab, previousCrontab);
    }
  });
});

describe('Bounded command execution', () => {
  function executeCommand(command, options) {
    return new Promise((resolve) => execute(command, options, (error, result) => resolve({ error, result })));
  }

  it('captures a normal command exit code', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "process.stdout.write('ok')"`, {
      timeoutMs: 5_000, maxOutputBytes: 1024,
    });
    expect(error).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('ok');
  });

  it('terminates a command that exceeds its timeout', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      timeoutMs: 50, maxOutputBytes: 1024, killGraceMs: 10,
    });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('timeout');
  });

  it('allows a command to finish when timeout is zero', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "setTimeout(() => process.stdout.write('done'), 150)"`, {
      timeoutMs: 0, maxOutputBytes: 1024,
    });
    expect(error).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(result.terminationReason).toBeNull();
    expect(result.stdout.toString()).toBe('done');
  });

  it('keeps cancellation available when timeout is zero', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      timeoutMs: 0, maxOutputBytes: 1024, killGraceMs: 10,
      onStart: (controller) => controller.cancel(),
    });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('cancelled');
  });

  it('classifies a service shutdown separately from user cancellation', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      timeoutMs: 0, maxOutputBytes: 1024, killGraceMs: 10,
      onStart: (controller) => controller.cancel('service_restart'),
    });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('service_restart');
  });

  it('keeps the output limit when timeout is zero', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "process.stdout.write('x'.repeat(4096))"`, {
      timeoutMs: 0, maxOutputBytes: 128,
    });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('output_limit');
    expect(result.stdout.length).toBeLessThanOrEqual(128);
  });

  it('terminates a command that exceeds the output limit', async () => {
    const { error, result } = await executeCommand(`"${process.execPath}" -e "process.stdout.write('x'.repeat(4096))"`, {
      timeoutMs: 5_000, maxOutputBytes: 128,
    });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('output_limit');
    expect(result.stdout.length).toBeLessThanOrEqual(128);
  });
});

describe('Process tree termination', () => {
  function executeCommand(command, options) {
    return new Promise((resolve) => execute(command, options, (error, result) => resolve({ error, result })));
  }

  it('terminates descendant processes when the parent is killed on timeout', async () => {
    const markerFile = path.join(os.tmpdir(), `ptree-${process.pid}-${Date.now()}.txt`);
    const markerPath = markerFile.replace(/\\/g, '/');
    const command = `"${process.execPath}" -e "const{spawn}=require('child_process');const fs=require('fs');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});fs.writeFileSync('${markerPath}',String(c.pid));setTimeout(()=>{},60000)"`;
    const { error, result } = await executeCommand(command, { timeoutMs: 200, maxOutputBytes: 1024, killGraceMs: 50 });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('timeout');

    await new Promise((resolve) => setTimeout(resolve, 500));

    let childPid;
    try {
      childPid = Number(fs.readFileSync(markerFile, 'utf8').trim());
    } catch (_e) {
      try { fs.unlinkSync(markerFile); } catch (_e2) { /* ignore */ }
      return;
    }
    try { fs.unlinkSync(markerFile); } catch (_e) { /* ignore */ }

    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch (_e) {
      alive = false;
    }
    expect(alive).toBe(false);
  }, 10_000);

  it('escalates to SIGKILL when a child ignores SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const command = `"${process.execPath}" -e "process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)"`;
    const { error, result } = await executeCommand(command, { timeoutMs: 100, maxOutputBytes: 1024, killGraceMs: 50 });
    expect(error).toBeTruthy();
    expect(result.terminationReason).toBe('timeout');
  }, 10_000);
});

describe('POST /save job identifier validation', () => {
  let jobId;

  function findJob(id) {
    return new Promise((resolve) => crontab.get_crontab(id, (error, job) => resolve(job)));
  }

  beforeAll(async () => {
    const response = await request(app).post('/save').send({
      _id: -1,
      name: 'id-validation-sentinel',
      command: 'echo unchanged',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    });
    expect(response.status).toBe(200);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    jobId = jobs.find((job) => job.name === 'id-validation-sentinel')._id;
  });

  it('creates a job when _id uses the numeric creation sentinel', async () => {
    const response = await request(app).post('/save').send({
      _id: -1,
      name: 'id-validation-create',
      command: 'echo created',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    });
    expect(response.status).toBe(200);
  });

  it('accepts the URL-encoded creation sentinel sent by the browser form', async () => {
    const response = await request(app).post('/save').type('form').send({
      _id: '-1',
      name: 'urlencoded-create',
      command: 'echo created-from-form',
      schedule: '* * * * *',
      logging: 'false',
    });
    expect(response.status).toBe(200);
  });

  it('updates a job when _id is a valid string', async () => {
    const response = await request(app).post('/save').send({
      _id: jobId,
      name: 'id-validation-sentinel',
      command: 'echo updated',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    });
    expect(response.status).toBe(200);
    expect((await findJob(jobId)).command).toBe('echo updated');
  });

  it.each([
    ['object', { $ne: null }],
    ['array', ['not-an-id']],
    ['$ne operator', { $ne: null }],
    ['$gt operator', { $gt: '' }],
    ['too long string', 'a'.repeat(65)],
    ['invalid characters', '../other-job'],
    ['null', null],
    ['undefined', undefined],
  ])('rejects an invalid _id: %s without changing an existing job', async (_label, invalidId) => {
    const payload = {
      name: 'tampered',
      command: 'echo tampered',
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    };
    if (invalidId !== undefined) payload._id = invalidId;

    const response = await request(app).post('/save').send(payload);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Invalid job id');
    const persisted = await findJob(jobId);
    expect(persisted.name).toBe('id-validation-sentinel');
    expect(persisted.command).toBe('echo updated');
  });
});

describe('Routes module', () => {
  it('should export routes with base_url prefix', () => {
    const { routes, base_url } = require('../routes');
    expect(routes.root).toBe(base_url + '/');
    expect(routes.save).toBe(base_url + '/save');
    expect(routes.backup).toBe(base_url + '/backup');
  });

  it('should export relative routes', () => {
    const { relative } = require('../routes');
    expect(relative.save).toBe('save');
    expect(relative.backup).toBe('backup');
  });
});

describe('Task execution environment isolation', () => {
  const originalAllowlist = process.env.TASK_ENV_ALLOWLIST;
  const originalCsrfSecret = process.env.CSRF_SECRET;
  const originalSafeValue = process.env.SAFE_VALUE;
  const originalCommandTimeout = process.env.COMMAND_TIMEOUT_MS;

  afterAll(() => {
    if (originalAllowlist === undefined) delete process.env.TASK_ENV_ALLOWLIST;
    else process.env.TASK_ENV_ALLOWLIST = originalAllowlist;
    if (originalCsrfSecret === undefined) delete process.env.CSRF_SECRET;
    else process.env.CSRF_SECRET = originalCsrfSecret;
    if (originalSafeValue === undefined) delete process.env.SAFE_VALUE;
    else process.env.SAFE_VALUE = originalSafeValue;
    if (originalCommandTimeout === undefined) delete process.env.COMMAND_TIMEOUT_MS;
    else process.env.COMMAND_TIMEOUT_MS = originalCommandTimeout;
  });

  it('passes only approved task variables and excludes service secrets', () => {
    process.env.TASK_ENV_ALLOWLIST = 'SAFE_VALUE';
    process.env.CSRF_SECRET = 'service-secret';
    const environment = buildTaskEnvironment({ SAFE_VALUE: 'available', CSRF_SECRET: 'attempted-override', OTHER: 'excluded' });
    expect(environment.SAFE_VALUE).toBe('available');
    expect(environment.CSRF_SECRET).toBeUndefined();
    expect(environment.OTHER).toBeUndefined();
  });

  it('rejects unsafe configuration names in TASK_ENV_ALLOWLIST', () => {
    process.env.TASK_ENV_ALLOWLIST = 'PATH,NODE_OPTIONS';
    expect(() => configuredTaskEnvironmentNames()).toThrow('safe uppercase environment variable names');
  });

  it('starts the container scheduler with the same restricted task environment', () => {
    process.env.TASK_ENV_ALLOWLIST = 'SAFE_VALUE,COMMAND_TIMEOUT_MS';
    process.env.SAFE_VALUE = 'allowed';
    process.env.COMMAND_TIMEOUT_MS = '900000';
    process.env.CSRF_SECRET = 'scheduler-secret';
    const environment = schedulerEnvironment();
    expect(environment).toMatchObject({
      SAFE_VALUE: 'allowed', COMMAND_TIMEOUT_MS: '900000', HOME: '/home/node', USER: 'node', LOGNAME: 'node',
    });
    expect(environment.CSRF_SECRET).toBeUndefined();
  });
});

describe('Docker scheduler reload confirmation', () => {
  it('does not confirm a newer schedule from a delayed read acknowledgement for the previous schedule', () => {
    let digest = 'initial';
    const acknowledgements = [];
    const signals = [];
    const coordinator = createReloadCoordinator({
      cronFile: '/scheduler/node',
      scheduler: { kill: (signal) => signals.push(signal) },
      readDigest: () => digest,
      writeState: (_file, acknowledgedDigest) => acknowledgements.push(acknowledgedDigest),
    });

    coordinator.confirmCrontabRead();
    digest = 'schedule-a';
    coordinator.recordFileChange();
    digest = 'schedule-b';
    coordinator.recordFileChange();

    // The first delayed acknowledgement belongs to schedule A, not the current file B.
    coordinator.confirmCrontabRead();
    expect(acknowledgements).toEqual(['initial', 'schedule-a']);
    expect(signals).toEqual(['SIGUSR2', 'SIGUSR2']);

    coordinator.confirmCrontabRead();
    expect(acknowledgements).toEqual(['initial', 'schedule-a', 'schedule-b']);
  });
});

describe('RBAC middleware', () => {
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;

  afterAll(() => {
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  function authorize(requiredRole, user) {
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin', operator: 'operator', viewer: 'viewer' });
    const response = { statusCode: 200, body: null };
    const res = {
      status(code) { response.statusCode = code; return this; },
      json(body) { response.body = body; return this; },
    };
    let called = false;
    requireRole(requiredRole)(
      { app: { locals: { authEnabled: true } }, auth: { user } },
      res,
      () => { called = true; },
    );
    return { called, response };
  }

  it('denies a viewer manual command execution', () => {
    const result = authorize('operator', 'viewer');
    expect(result.called).toBe(false);
    expect(result.response.statusCode).toBe(403);
  });

  it('permits an operator to execute commands but not administrative recovery', () => {
    expect(authorize('operator', 'operator').called).toBe(true);
    expect(authorize('admin', 'operator').response.statusCode).toBe(403);
  });

  it('requires an explicit role when authentication is enabled', () => {
    const result = authorize('viewer', 'unmapped');
    expect(result.called).toBe(false);
    expect(result.response.statusCode).toBe(403);
  });

  it('does not apply roles when authentication is disabled for loopback development', () => {
    process.env.AUTHZ_ROLE_MAP_JSON = '{}';
    let called = false;
    requireRole('admin')(
      { app: { locals: { authEnabled: false } }, auth: null },
      {},
      () => { called = true; },
    );
    expect(called).toBe(true);
  });
});

describe('Basic authentication users configuration', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
  });

  it('accepts a server-side map of multiple authenticated users', () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: 'secret-a', bob: 'secret-b' });
    expect(configuredUsers()).toEqual({ alice: 'secret-a', bob: 'secret-b' });
  });

  it('rejects an empty user map', () => {
    process.env.BASIC_AUTH_USERS_JSON = '{}';
    expect(() => configuredUsers()).toThrow('must contain non-empty');
  });

  it('accepts a stored digest and refuses a malformed one by name', async () => {
    const digest = await hashPassword('correct horse');
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: digest });
    expect(configuredUsers()).toEqual({ alice: digest });

    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: 'scrypt:nothex:alsonothex' });
    expect(() => configuredUsers()).toThrow('malformed password digest for user alice');
  });

  it('refuses a digest from another tool instead of storing it as a password', () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: '$2b$12$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ' });
    expect(() => configuredUsers()).toThrow('unsupported format for user alice: bcrypt digest');

    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$hash' });
    expect(() => configuredUsers()).toThrow('unsupported format for user alice: Argon2 digest');
  });

  it('still accepts an ordinary password that merely contains a dollar sign', () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ alice: 'custo$50', bob: 'a$b$c' });
    expect(configuredUsers()).toEqual({ alice: 'custo$50', bob: 'a$b$c' });
  });
});

describe('Password storage', () => {
  it('never stores the password itself in the digest', async () => {
    const digest = await hashPassword('correct horse battery staple');
    expect(digest).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(digest).not.toContain('correct horse');
    expect(isValidDigestFormat(digest)).toBe(true);
  });

  it('produces a different digest for the same password every time', async () => {
    const first = await hashPassword('same-password');
    const second = await hashPassword('same-password');
    expect(first).not.toBe(second);
    expect(await verifyPassword('same-password', first)).toBe(true);
    expect(await verifyPassword('same-password', second)).toBe(true);
  });

  it('verifies a digest against the right password only', async () => {
    const digest = await hashPassword('right-password');
    expect(await verifyPassword('right-password', digest)).toBe(true);
    expect(await verifyPassword('wrong-password', digest)).toBe(false);
    expect(await verifyPassword('', digest)).toBe(false);
  });

  it('keeps supporting a literal password for loopback development', async () => {
    expect(await verifyPassword('dev-secret', 'dev-secret')).toBe(true);
    expect(await verifyPassword('dev-secre', 'dev-secret')).toBe(false);
    expect(await verifyPassword('anything', undefined)).toBe(false);
  });

  it('reports a malformed digest as a failed sign-in rather than an error', async () => {
    expect(await verifyPassword('anything', 'scrypt:zz:zz')).toBe(false);
    expect(await verifyPassword('anything', 'scrypt:only-two-parts')).toBe(false);
    expect(await verifyPassword('anything', 'bcrypt:whatever')).toBe(false);
  });

  it('recognises a digest from another tool instead of treating it as a password', () => {
    expect(identifyForeignDigest('$2b$12$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ')).toBe('bcrypt');
    expect(identifyForeignDigest('$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$hash')).toBe('Argon2');
    expect(identifyForeignDigest('pbkdf2_sha256$100000$salt$hash')).toBe('PBKDF2');
    expect(identifyForeignDigest('sha256:deadbeef')).toBe('SHA or MD5 digest');
    expect(identifyForeignDigest('django_pbkdf2_sha256$1000$abc')).toBe('framework password hasher');
  });

  it('does not mistake an ordinary password for a digest', () => {
    for (const password of ['hunter2', 'Senh@Forte!2026', 'user:pass', 'custo$50', 'a$b$c', 'argonautico', 'md5sum']) {
      expect(identifyForeignDigest(password)).toBeNull();
    }
  });
});

describe('Environment limits', () => {
  // Every name this block writes must be restored, including the security limit: a mistuned value
  // left behind stops the next createApp from building, which reads as an unrelated failure.
  const names = [
    'EXECUTION_HISTORY_PER_JOB', 'COMMAND_TIMEOUT_MS', 'LOG_RETENTION_DAYS', 'BACKUP_RETENTION_COUNT',
    'LOGIN_RATE_LIMIT_MAX',
  ];
  const saved = {};

  beforeEach(() => { for (const name of names) saved[name] = process.env[name]; });
  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('falls back to the default for a value that is not a usable number', () => {
    process.env.EXECUTION_HISTORY_PER_JOB = 'abc';
    expect(useBoundedNumber('EXECUTION_HISTORY_PER_JOB', 200, 1, 10_000)).toBe(200);
    process.env.EXECUTION_HISTORY_PER_JOB = '0';
    expect(useBoundedNumber('EXECUTION_HISTORY_PER_JOB', 200, 1, 10_000)).toBe(200);
    process.env.EXECUTION_HISTORY_PER_JOB = '';
    expect(useBoundedNumber('EXECUTION_HISTORY_PER_JOB', 200, 1, 10_000)).toBe(200);
    delete process.env.EXECUTION_HISTORY_PER_JOB;
    expect(useBoundedNumber('EXECUTION_HISTORY_PER_JOB', 200, 1, 10_000)).toBe(200);
  });

  it('accepts a value inside the range', () => {
    process.env.EXECUTION_HISTORY_PER_JOB = '500';
    expect(useBoundedNumber('EXECUTION_HISTORY_PER_JOB', 200, 1, 10_000)).toBe(500);
  });

  it.each([
    ['0', 0], ['1000', 1000], ['7200000', 7200000], ['86400000', 86400000],
    ['999', 300000], ['-1', 300000], ['abc', 300000], ['', 300000], ['86400001', 300000],
  ])('reads command timeout %s as %s', (value, expected) => {
    process.env.COMMAND_TIMEOUT_MS = value;
    expect(useCommandTimeoutMs()).toBe(expected);
  });

  it('keeps the default command timeout when the setting is absent', () => {
    delete process.env.COMMAND_TIMEOUT_MS;
    expect(useCommandTimeoutMs()).toBe(300000);
  });

  it('refuses a mistuned security limit instead of silently weakening it', () => {
    process.env.LOGIN_RATE_LIMIT_MAX = '0';
    expect(() => requireBoundedNumber('LOGIN_RATE_LIMIT_MAX', 1, 1000)).toThrow('between 1 and 1000');
    process.env.LOGIN_RATE_LIMIT_MAX = '100000';
    expect(() => requireBoundedNumber('LOGIN_RATE_LIMIT_MAX', 1, 1000)).toThrow('between 1 and 1000');
  });
});

describe('Import and restore run state', () => {
  it('keeps local run history but drops state for tasks the new set does not contain', async () => {
    const kept = await new Promise((resolve, reject) => {
      crontab.create_new('kept-task', 'echo kept', '* * * * *', false, {}, { owner: 'admin', createdBy: 'admin' },
        (error, job) => (error ? reject(error) : resolve(job)));
    });
    const dropped = await new Promise((resolve, reject) => {
      crontab.create_new('dropped-task', 'echo dropped', '* * * * *', false, {}, { owner: 'admin', createdBy: 'admin' },
        (error, job) => (error ? reject(error) : resolve(job)));
    });
    await new Promise((resolve) => crontab.runjob(kept._id, {}, resolve));
    await new Promise((resolve) => crontab.runjob(dropped._id, {}, resolve));

    expect(crontab.getExecutionPanel(kept).history).toHaveLength(1);
    expect(crontab.getExecutionPanel(dropped).history).toHaveLength(1);

    // Replace the task set with one that only contains the first task.
    const candidate = path.join(testDbPath, `candidate-${crypto.randomUUID()}.db`);
    createDatabaseFile(candidate, [{ _id: kept._id, name: 'kept', command: 'echo kept', schedule: '* * * * *', created: 1 }]);
    await new Promise((resolve, reject) => {
      crontab.replace_database(candidate, (error) => (error ? reject(error) : resolve()));
    });

    // History for a task that still exists survives the replacement, and the state for the task
    // that is gone does not linger. A stale alert cooldown would suppress the first alert of a
    // restored or recreated task, which is why it is not treated as history.
    expect(crontab.getExecutionPanel(kept).history).toHaveLength(1);
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    expect(jobs.map((job) => job._id)).toEqual([kept._id]);
  });
});

describe('Task read failures', () => {
  it('reports a missing task as no error and no document', async () => {
    const result = await new Promise((resolve) => crontab.get_crontab('no-such-task', (error, job) => resolve({ error, job })));
    expect(result.error).toBeNull();
    expect(result.job).toBeUndefined();
  });

  it('separates a failed read from a task that does not exist', async () => {
    // Closing the store is the closest reproducible stand-in for a database that cannot be read.
    const filename = path.join(testDbPath, `read-failure-${crypto.randomUUID()}.db`);
    const store = new SqliteDatastore({ filename });
    await new Promise((resolve, reject) => {
      store.insert({ _id: 'unreadable', name: 'n', command: 'echo', schedule: '* * * * *', created: Date.now() },
        (error) => (error ? reject(error) : resolve()));
    });
    store.close();
    let passed = null;
    try {
      await new Promise((resolve) => {
        store.find({ _id: 'unreadable' }).exec((error, docs) => { passed = { error, docs }; resolve(); });
      });
    } finally {
      fs.unlinkSync(filename);
    }
    expect(passed.error).toBeInstanceOf(Error);
    expect(passed.docs).toBeUndefined();
  });
});

describe('Mail profile hardening', () => {
  const originalProfiles = process.env.MAIL_PROFILES_JSON;

  afterAll(() => {
    if (originalProfiles === undefined) delete process.env.MAIL_PROFILES_JSON;
    else process.env.MAIL_PROFILES_JSON = originalProfiles;
  });

  it('normalises a configured recipient list without exposing configuration to jobs', () => {
    process.env.MAIL_PROFILES_JSON = JSON.stringify({
      alerts: { transporter: 'smtps://mailer:secret@smtp.example.test', from: 'cron@example.test', to: ['one@example.test', 'two@example.test'] },
    });
    expect(getProfile('alerts')).toMatchObject({ from: 'cron@example.test', to: ['one@example.test', 'two@example.test'] });
  });

  it('rejects a non-SMTP transporter and recipient header injection', () => {
    process.env.MAIL_PROFILES_JSON = JSON.stringify({
      unsafe: { transporter: 'file:///tmp/mail', from: 'cron@example.test', to: 'ops@example.test' },
      injected: { transporter: 'smtps://smtp.example.test', from: 'cron@example.test', to: 'ops@example.test\nBcc: attacker@example.test' },
    });
    expect(() => getProfile('unsafe')).toThrow('smtp or smtps');
    expect(() => getProfile('injected')).toThrow('invalid recipient address');
  });
});

describe('Mail output attachments', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'crontab-ui-mailer-'));

  it('attaches both outputs when they fit the limit', () => {
    fs.writeFileSync(path.join(folder, 'fits.stdout'), 'first');
    fs.writeFileSync(path.join(folder, 'fits.stderr'), 'second');
    const output = collectOutputAttachments(folder, 'fits', 1024);
    expect(output.notices).toEqual([]);
    expect(output.attachments.map((item) => item.filename)).toEqual(['stdout.txt', 'stderr.txt']);
    expect(output.attachments.map((item) => item.content.toString('utf8'))).toEqual(['first', 'second']);
  });

  it('truncates oversized output instead of failing the notification', () => {
    fs.writeFileSync(path.join(folder, 'big.stdout'), 'abcdefghij');
    fs.writeFileSync(path.join(folder, 'big.stderr'), '');
    const output = collectOutputAttachments(folder, 'big', 4);
    expect(output.attachments.map((item) => item.filename)).toEqual(['stdout-truncated.txt', 'stderr.txt']);
    expect(output.attachments[0].content.toString('utf8')).toBe('abcd');
    expect(output.notices).toHaveLength(1);
    expect(output.notices[0]).toContain('exceeds the 4-byte attachment limit');
  });

  it('keeps the readable output when the other stream is missing', () => {
    fs.writeFileSync(path.join(folder, 'partial.stdout'), 'kept');
    const output = collectOutputAttachments(folder, 'partial', 1024);
    expect(output.attachments.map((item) => item.filename)).toEqual(['stdout.txt']);
    expect(output.notices).toEqual(['stderr is not available and was not attached.']);
  });

  it('omits output that resolves outside the output folder', () => {
    const output = collectOutputAttachments(folder, `..${path.sep}escape`, 1024);
    expect(output.attachments).toEqual([]);
    expect(output.notices[0]).toContain('outside the output folder');
  });

  it('omits output that is not a regular file', () => {
    fs.mkdirSync(path.join(folder, 'dir.stdout'), { recursive: true });
    const output = collectOutputAttachments(folder, 'dir', 1024);
    expect(output.attachments).toEqual([]);
    expect(output.notices).toEqual(['stdout is not a regular file and was not attached.', 'stderr is not available and was not attached.']);
  });
});

describe('Mail delivery failure audit ownership', () => {
  function runMailer(operationId) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'crontab-ui-mailer.js'), 'unknown-job', operationId, 'failed', '10', '1'], {
        stdio: 'ignore',
      });
      child.once('exit', resolve);
    });
  }

  it('records a single failure event when the mailer reports the error itself', async () => {
    const operationId = 'operation-mailer-audit-once';
    const exitCode = await runMailer(operationId);
    expect(exitCode).toBe(1);

    const records = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.operationId === operationId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'mail', jobId: 'unknown-job', status: 'failed' });
  });

  it('does not re-audit a mailer exit that the mailer already reported', () => {
    const operationId = 'operation-mailer-exit-not-duplicated';
    const child = new EventEmitter();
    crontab.watch_mailer_process(child, { operationId, jobId: 'job-exit' });
    child.emit('exit', 1, null);

    const records = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.operationId === operationId);
    expect(records).toEqual([]);
  });

  it('audits a failure the parent alone can observe: the mailer not starting', () => {
    const operationId = 'operation-mailer-spawn-failure';
    const child = new EventEmitter();
    crontab.watch_mailer_process(child, { operationId, jobId: 'job-spawn' });
    child.emit('error', new Error('spawn ENOENT'));

    const records = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.operationId === operationId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'mail', jobId: 'job-spawn', status: 'failed', reason: 'spawn_failed' });
  });
});

describe('Mail profile startup validation', () => {
  const original = process.env.MAIL_PROFILES_JSON;

  afterEach(() => {
    if (original === undefined) delete process.env.MAIL_PROFILES_JSON;
    else process.env.MAIL_PROFILES_JSON = original;
  });

  it('accepts a valid configuration and returns the usable profile ids', () => {
    process.env.MAIL_PROFILES_JSON = JSON.stringify({
      alerts: { transporter: 'smtps://smtp.example.test', from: 'cron@example.test', to: 'ops@example.test' },
    });
    expect(validateAllProfiles()).toEqual(['alerts']);
  });

  it('accepts a deployment with no mail profiles at all', () => {
    delete process.env.MAIL_PROFILES_JSON;
    expect(validateAllProfiles()).toEqual([]);
  });

  it('reports every invalid profile and names it, rather than the first one only', () => {
    process.env.MAIL_PROFILES_JSON = JSON.stringify({
      bad_transport: { transporter: 'http://smtp.example.test', from: 'cron@example.test', to: 'ops@example.test' },
      good: { transporter: 'smtps://smtp.example.test', from: 'cron@example.test', to: 'ops@example.test' },
      bad_recipients: { transporter: 'smtps://smtp.example.test', from: 'cron@example.test', to: [] },
    });
    expect(() => validateAllProfiles()).toThrow(/bad_transport:.*bad_recipients:/s);
  });

  it('rejects malformed configuration instead of silently ignoring it', () => {
    process.env.MAIL_PROFILES_JSON = 'not json';
    expect(() => validateAllProfiles()).toThrow('MAIL_PROFILES_JSON must be a JSON object');
  });

  it('rejects a profile id that no task could ever select', () => {
    process.env.MAIL_PROFILES_JSON = JSON.stringify({
      'not selectable': { transporter: 'smtps://smtp.example.test', from: 'cron@example.test', to: 'ops@example.test' },
    });
    expect(() => validateAllProfiles()).toThrow(/not selectable/);
  });

  it('constrains the accepted profile identifier', () => {
    expect(() => validateProfileId('../escape')).toThrow('Unknown or invalid mail profile');
    expect(validateProfileId('operations_1-a')).toBe('operations_1-a');
  });
});

describe('Mail profile delivery test', () => {
  function probeApp(result) {
    return createApp({ probeMailProfile: () => Promise.resolve(result) });
  }

  it('reports a delivered test without exposing profile configuration', async () => {
    const res = await request(probeApp({ ok: true, response: '250 Accepted' })).post('/test_mail_profile').send({ profileId: 'operations' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, category: 'delivered' });
    expect(res.text).not.toContain('mailer:password');
  });

  it('returns a failure category instead of the raw SMTP error', async () => {
    const res = await request(probeApp({ ok: false, category: 'auth_failed', error: '535 5.7.8 Error: authentication failed: user mailer' }))
      .post('/test_mail_profile').send({ profileId: 'operations' });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, category: 'auth_failed' });
    expect(res.text).not.toContain('mailer');
  });

  it('rejects an unknown or malformed profile without contacting any server', async () => {
    let contacted = false;
    const app2 = createApp({ probeMailProfile: () => { contacted = true; return Promise.resolve({ ok: true }); } });
    expect((await request(app2).post('/test_mail_profile').send({ profileId: 'nope' })).status).toBe(404);
    expect((await request(app2).post('/test_mail_profile').send({ profileId: '../escape' })).status).toBe(400);
    expect((await request(app2).post('/test_mail_profile').send({})).status).toBe(400);
    expect(contacted).toBe(false);
  });

  it('rate limits repeated tests of the same profile', async () => {
    let calls = 0;
    const app2 = createApp({ probeMailProfile: () => { calls += 1; return Promise.resolve({ ok: true }); } });
    expect((await request(app2).post('/test_mail_profile').send({ profileId: 'operations' })).status).toBe(200);
    expect((await request(app2).post('/test_mail_profile').send({ profileId: 'operations' })).status).toBe(429);
    expect(calls).toBe(1);
  });

  it('is reserved to administrators and records the outcome in the audit trail', async () => {
    const res = await request(probeApp({ ok: true })).post('/test_mail_profile').send({ profileId: 'operations' });
    expect(res.status).toBe(200);
    const events = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.requestId === res.headers['x-request-id']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operation: 'test_mail_profile', profileId: 'operations', result: 'delivered' });
  });

  it('classifies transport failures without carrying credentials through', () => {
    expect(categoriseFailure({ code: 'EAUTH', message: '535 authentication failed' })).toBe('auth_failed');
    expect(categoriseFailure({ code: 'EDNS', message: 'getaddrinfo ENOTFOUND smtp.example.test' })).toBe('dns');
    expect(categoriseFailure({ code: 'ETIMEDOUT', message: 'Connection timed out' })).toBe('timeout');
    expect(categoriseFailure({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.0.0.1:587' })).toBe('refused');
    expect(categoriseFailure({ code: 'EPROTO', message: 'SSL routines: wrong version number' })).toBe('tls');
    expect(categoriseFailure({ code: 'EOTHER', message: 'something unexpected' })).toBe('unavailable');
  });

  it('denies the test to an authenticated non-administrator', async () => {
    const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
    const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
    let contacted = false;
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ operator: 'operator-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ operator: 'operator' });
    const operatorApp = createApp({ probeMailProfile: () => { contacted = true; return Promise.resolve({ ok: true }); } });
    const agent = request.agent(operatorApp);
    try {
      await agent.post('/login').send({ username: 'operator', password: 'operator-secret' }).expect(302);
      const res = await agent.post('/test_mail_profile').send({ profileId: 'operations' });
      expect(res.status).toBe(403);
      expect(contacted).toBe(false);
    } finally {
      if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
      else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
      if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
      else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    }
  });
});

describe('Production authentication configuration', () => {
  it('requires every authenticated user to have a valid role', () => {
    expect(() => validateRoleAssignments({ admin: 'secret', operator: 'secret' }, { admin: 'admin' }))
      .toThrow('operator has no assigned role');
  });

  it('rejects role mappings for users that cannot authenticate', () => {
    expect(() => validateRoleAssignments({ admin: 'secret' }, { admin: 'admin', stale: 'viewer' }))
      .toThrow('unknown user stale');
  });

  it('accepts a complete authentication and role configuration', () => {
    expect(() => validateRoleAssignments({ admin: 'secret' }, { admin: 'admin' })).not.toThrow();
  });
});

describe('Production transport configuration', () => {
  const environmentNames = ['NODE_ENV', 'ALLOW_HTTP', 'TRUSTED_PROXY', 'SSL_CERT', 'SSL_KEY',
    'ALLOW_INSECURE_NO_AUTH', 'BASIC_AUTH_USERS_JSON', 'AUTHZ_ROLE_MAP_JSON', 'CSRF_SECRET'];
  let originalEnvironment;

  beforeEach(() => {
    originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
    for (const name of environmentNames) delete process.env[name];
    process.env.NODE_ENV = 'production';
    process.env.CSRF_SECRET = 'test-csrf-secret-with-at-least-32-characters';
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ admin: 'transport-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin' });
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('requires TLS or an explicitly trusted proxy in production', () => {
    expect(() => validateProductionTransport({ nodeEnv: 'production', nativeTls: false })).toThrow('requires SSL_CERT');
  });

  it('rejects insecure bypasses and unsafe proxy configuration', () => {
    expect(() => validateProductionTransport({ nodeEnv: 'production', nativeTls: true, insecureBypass: true })).toThrow('not allowed');
    expect(() => validateProductionTransport({ nodeEnv: 'production', nativeTls: false, trustedProxy: 'anything' })).toThrow('TRUSTED_PROXY');
  });

  it('accepts native TLS or a known proxy range', () => {
    expect(() => validateProductionTransport({ nodeEnv: 'production', nativeTls: true })).not.toThrow();
    expect(() => validateProductionTransport({ nodeEnv: 'production', nativeTls: false, trustedProxy: '172.20.0.0/16' })).not.toThrow();
  });

  it('accepts only the exact HTTP opt-in without relaxing other production checks', () => {
    expect(() => validateProductionTransport({ nodeEnv: 'production', allowHttp: 'true' })).not.toThrow();
    for (const allowHttp of ['false', 'TRUE', '1', true]) {
      expect(() => validateProductionTransport({ nodeEnv: 'production', allowHttp })).toThrow('requires SSL_CERT');
    }
    expect(() => validateProductionTransport({ nodeEnv: 'production', allowHttp: 'true', insecureBypass: true })).toThrow('not allowed');
    expect(() => validateProductionTransport({ nodeEnv: 'production', allowHttp: 'true', trustedProxy: 'anything' })).toThrow('TRUSTED_PROXY');
    process.env.ALLOW_HTTP = 'true';
    delete process.env.CSRF_SECRET;
    expect(() => createApp()).toThrow('CSRF_SECRET is required');
  });

  it('keeps HTTPS enforcement, secure cookies and transport headers by default', async () => {
    expect(() => createApp()).toThrow('requires SSL_CERT');
    process.env.TRUSTED_PROXY = 'loopback';
    const protectedApp = createApp();
    await rawRequest(protectedApp).get('/login').expect(426);
    process.env.ALLOW_HTTP = 'TRUE';
    await rawRequest(createApp()).get('/login').expect(426);
    delete process.env.ALLOW_HTTP;
    const page = await rawRequest(protectedApp).get('/login').set('X-Forwarded-Proto', 'https').expect(200);
    expect(page.headers['strict-transport-security']).toBeDefined();
    expect(page.headers['content-security-policy']).toContain('upgrade-insecure-requests');
    expect(page.headers['set-cookie'].find((cookie) => cookie.startsWith('crontab_ui_csrf='))).toContain('; Secure');
    const signedIn = await request(protectedApp).post('/login').set('X-Forwarded-Proto', 'https')
      .send({ username: 'admin', password: 'transport-secret' }).expect(302);
    expect(signedIn.headers['set-cookie'].find((cookie) => cookie.startsWith('crontab_ui_session='))).toContain('; Secure');
    const sessionCookie = signedIn.headers['set-cookie'].find((cookie) => cookie.startsWith('crontab_ui_session='));
    const locale = await request(protectedApp).post('/locale').set('X-Forwarded-Proto', 'https')
      .set('Cookie', `${sessionCookie.split(';')[0]}; crontab_ui_csrf=${encodeURIComponent(testCsrfToken)}`)
      .send({ locale: 'pt' }).expect(204);
    expect(locale.headers['set-cookie'].find((cookie) => cookie.startsWith('crontab_ui_locale='))).toContain('; Secure');
  });

  it('supports HTTP login and CSRF in production without trusting forwarded headers', async () => {
    process.env.ALLOW_HTTP = 'true';
    const protectedApp = createApp();
    expect(protectedApp.get('trust proxy')).toBe(false);
    const client = rawRequest.agent(protectedApp);
    const page = await client.get('/login').expect(200);
    expect(page.headers['strict-transport-security']).toBeUndefined();
    expect(page.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    const cookie = page.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_csrf='));
    expect(cookie).not.toContain('; Secure');
    expect(cookie).toContain('SameSite=Strict');
    const token = decodeURIComponent(cookie.split(';')[0].split('=').slice(1).join('='));
    await client.post('/login').send({ username: 'admin', password: 'transport-secret' }).expect(403);
    const signedIn = await client.post('/login').set('X-CSRF-Token', token)
      .send({ username: 'admin', password: 'transport-secret' }).expect(302);
    const sessionCookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session='));
    expect(sessionCookie).not.toContain('; Secure');
    expect(sessionCookie).toContain('HttpOnly; SameSite=Strict');
    await client.get('/tasks').expect(200);
    const locale = await client.post('/locale').set('X-CSRF-Token', token).send({ locale: 'pt' }).expect(204);
    const localeCookie = locale.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_locale='));
    expect(localeCookie).not.toContain('; Secure');
    expect(localeCookie).toContain('HttpOnly');
    expect((await client.get('/tasks').expect(200)).text).toContain('Tarefas agendadas');
    expect((await client.get('/tasks').expect(200)).text).toContain('<option value="pt" selected>');
    await rawRequest(protectedApp).get('/tasks').expect(401);
    await client.post('/stop').send({}).expect(403);
    await client.post('/logout').set('X-CSRF-Token', token).expect(302);
    await client.get('/tasks').expect(401);
  });
});

describe('Job ownership authorization', () => {
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
  const originalOperatorPrivileges = process.env.ALLOW_OPERATOR_TASK_EXECUTION;
  const requestFor = (user) => ({ app: { locals: { authEnabled: true } }, auth: { user } });

  beforeAll(() => {
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ alice: 'operator', bob: 'operator', viewer: 'viewer', executor: 'executor', admin: 'admin' });
    delete process.env.ALLOW_OPERATOR_TASK_EXECUTION;
  });
  afterAll(() => {
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    if (originalOperatorPrivileges === undefined) delete process.env.ALLOW_OPERATOR_TASK_EXECUTION;
    else process.env.ALLOW_OPERATOR_TASK_EXECUTION = originalOperatorPrivileges;
  });

  it('treats an operator as read-only until elevated task privileges are explicitly enabled', () => {
    expect(canAccessJob(requestFor('alice'), { owner: 'alice' }, 'write')).toBe(false);
    expect(canAccessJob(requestFor('alice'), { owner: 'alice' }, 'execute')).toBe(false);
    expect(canManageTasks(requestFor('alice'))).toBe(false);
  });

  it('allows an explicitly elevated operator to manage only owned jobs', () => {
    process.env.ALLOW_OPERATOR_TASK_EXECUTION = 'true';
    expect(canAccessJob(requestFor('alice'), { owner: 'alice' }, 'write')).toBe(true);
    expect(canAccessJob(requestFor('bob'), { owner: 'alice' }, 'write')).toBe(false);
    delete process.env.ALLOW_OPERATOR_TASK_EXECUTION;
  });

  it('allows viewers to read their own jobs but not modify them', () => {
    expect(canAccessJob(requestFor('viewer'), { owner: 'viewer' }, 'read')).toBe(true);
    expect(canAccessJob(requestFor('viewer'), { owner: 'viewer' }, 'write')).toBe(false);
  });

  it('allows an executor to run but not edit an owned job', () => {
    expect(canAccessJob(requestFor('executor'), { owner: 'executor' }, 'execute')).toBe(true);
    expect(canAccessJob(requestFor('executor'), { owner: 'executor' }, 'write')).toBe(false);
  });

  it('restricts legacy unowned jobs to administrators', () => {
    expect(canAccessJob(requestFor('alice'), {}, 'read')).toBe(false);
    expect(canAccessJob(requestFor('admin'), {}, 'write')).toBe(true);
  });

  it('blocks task creation for a non-elevated operator', () => {
    let called = false;
    const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    requireSaveAccess(
      { body: { _id: '-1' }, app: { locals: { authEnabled: true } }, auth: { user: 'alice' } },
      response,
      () => { called = true; }
    );
    expect(called).toBe(false);
    expect(response.statusCode).toBe(403);
  });
});

describe('Operational audit trail', () => {
  it('records correlated administrative operations without storing the command', async () => {
    const command = 'echo audit-secret-command';
    const response = await request(app).post('/save').send({
      _id: -1,
      name: 'audit-job',
      command,
      schedule: '* * * * *',
      logging: false,
      mailing: {},
    });

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const events = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const event = events.find((entry) => entry.requestId === response.headers['x-request-id']);
    expect(event).toMatchObject({
      type: 'http_operation',
      operation: 'save_job',
      outcome: 'completed',
      status: 200,
    });
    expect(event.commandSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(event)).not.toContain(command);
  });

  it('records lifecycle fields for executions', async () => {
    const event = { operationId: 'operation-audit-test', type: 'runjob', status: 'completed', exitCode: 0 };
    crontab.audit(event);
    const records = fs.readFileSync(crontab.audit_file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining(event)]));
  });
});

describe('Transactional backup operations', () => {
  it('verifies backup integrity and copies it to the external directory when configured', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-external-'));
    const external = path.join(base, 'external');
    const script = "const c=require('./crontab');c.backup((e,n)=>{console.log(JSON.stringify({e:e&&e.message,n}));c.close_db&&c.close_db();});";
    try {
      const run = spawnSync(process.execPath, ['-e', script], {
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 20000,
        env: { ...process.env, CRON_DB_PATH: path.join(base, 'data'), BACKUP_EXTERNAL_DIR: external },
      });
      const result = JSON.parse(run.stdout.trim().split('\n').pop());
      expect(result.e).toBeFalsy();
      expect(fs.readdirSync(external)).toEqual([result.n]);
      expect(isSqliteFile(path.join(external, result.n))).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('serializes concurrent backup attempts through the database lock', async () => {
    const backup = () => new Promise((resolve) => crontab.backup((error, name) => resolve({ error, name })));
    const first = backup();
    const second = backup();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    const results = [firstResult, secondResult];

    expect(results.filter((result) => !result.error)).toHaveLength(1);
    expect(results.find((result) => result.error).error.statusCode).toBe(409);
    expect(results.find((result) => !result.error).name).toMatch(/^backup-.*\.db$/);
  });

  it('rejects a concurrent database replacement instead of interleaving it', async () => {
    const first = path.join(testDbPath, '.replace-first.db');
    const second = path.join(testDbPath, '.replace-second.db');
    fs.copyFileSync(path.join(testDbPath, 'crontab.db'), first);
    fs.copyFileSync(path.join(testDbPath, 'crontab.db'), second);
    const replace = (file) => new Promise((resolve) => crontab.replace_database(file, (error) => resolve(error)));
    const [firstError, secondError] = await Promise.all([replace(first), replace(second)]);
    const errors = [firstError, secondError];

    expect(errors.filter(Boolean)).toHaveLength(1);
    expect(errors.find(Boolean).statusCode).toBe(409);
  });

  it('replaces SQLite documents transactionally without renaming the active database file', () => {
    const file = path.join(testDbPath, `transactional-replace-${Date.now()}.db`);
    createDatabaseFile(file, [{ _id: 'old', name: 'old', command: 'echo old', schedule: '* * * * *', created: 1 }]);
    const datastore = new SqliteDatastore({ filename: file });
    datastore.replaceDocuments([{ _id: 'new', name: 'new', command: 'echo new', schedule: '0 * * * *', created: 2 }]);
    expect(datastore.getAllData()).toEqual([expect.objectContaining({ _id: 'new', command: 'echo new' })]);
    expect(fs.existsSync(file)).toBe(true);
    datastore.close();
  });
});

describe('CSRF middleware', () => {
  const originalEnvironment = process.env.NODE_ENV;

  afterAll(() => {
    process.env.NODE_ENV = originalEnvironment;
  });

  it('enforces CSRF even when NODE_ENV is test', () => {
    process.env.NODE_ENV = 'test';
    let cookie;
    let proceeded = false;
    csrfProtection(
      { method: 'GET', headers: {}, get: () => undefined },
      { append: (_name, value) => { cookie = value; } },
      () => { proceeded = true; },
    );
    expect(proceeded).toBe(true);
    const token = decodeURIComponent(cookie.match(/^[^=]+=([^;]+)/)[1]);

    const denied = { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    csrfProtection({ method: 'POST', headers: { cookie: `crontab_ui_csrf=${encodeURIComponent(token)}` }, get: () => undefined }, denied, () => {});
    expect(denied.statusCode).toBe(403);
    expect(denied.body.message).toBe('Invalid CSRF token');

    let accepted = false;
    csrfProtection({ method: 'POST', headers: { cookie: `crontab_ui_csrf=${encodeURIComponent(token)}` }, get: () => token }, {}, () => { accepted = true; });
    expect(accepted).toBe(true);
  });
});

describe('Session authentication middleware', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalUser = process.env.BASIC_AUTH_USER;
  const originalPassword = process.env.BASIC_AUTH_PWD;
  const originalSessionTtl = process.env.AUTH_SESSION_TTL_MS;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalUser === undefined) delete process.env.BASIC_AUTH_USER;
    else process.env.BASIC_AUTH_USER = originalUser;
    if (originalPassword === undefined) delete process.env.BASIC_AUTH_PWD;
    else process.env.BASIC_AUTH_PWD = originalPassword;
    if (originalSessionTtl === undefined) delete process.env.AUTH_SESSION_TTL_MS;
    else process.env.AUTH_SESSION_TTL_MS = originalSessionTtl;
  });

  // A stand-in for the persisted store, so these tests exercise the middleware contract without
  // the application database. The production store is covered by the datastore tests.
  function memorySessions() {
    const records = new Map();
    return {
      records,
      create: (session) => records.set(session.id, { ...session, revokedAt: null }),
      get: (id) => records.get(id) || null,
      revoke: (id, at) => { if (records.has(id)) records.set(id, { ...records.get(id), revokedAt: at }); },
      revokeUser: (user, at) => {
        let changed = 0;
        for (const record of records.values()) if (record.user === user && record.revokedAt === null) { records.set(record.id, { ...record, revokedAt: at }); changed += 1; }
        return changed;
      },
      prune: () => {},
    };

  }

  function authedApp(sessions) {
    const protectedApp = express();
    protectedApp.use(express.json());
    protectedApp.use(express.urlencoded({ extended: false }));
    setupAuth(protectedApp, { sessions });
    protectedApp.get('/protected', (req, res) => res.json({ user: req.auth.user }));
    return protectedApp;
  }

  it('refuses to run without a session store, since cookies could not be withdrawn', () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const unprotected = express();
    expect(() => setupAuth(unprotected)).toThrow('session store is required');
  });

  it('rejects unauthenticated access and accepts configured credentials', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    delete process.env.BASIC_AUTH_USER;
    delete process.env.BASIC_AUTH_PWD;
    const protectedApp = authedApp(memorySessions());
    expect((await request(protectedApp).get('/protected')).status).toBe(401);
    const client = rawRequest.agent(protectedApp);
    await client.post('/login').send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const allowed = await client.get('/protected');
    expect(allowed.status).toBe(200);
    expect(allowed.body.user).toBe('reviewer');

    await client.post('/logout').send({}).expect(302);
    expect((await client.get('/protected')).status).toBe(401);
  });

  it('stops accepting a copy of the cookie taken before sign-out', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const sessions = memorySessions();
    const protectedApp = authedApp(sessions);

    const signedIn = await request(protectedApp).post('/login')
      .send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const cookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session=')).split(';')[0];

    // A stolen copy of the cookie, kept by someone else.
    const thief = rawRequest.agent(protectedApp);
    expect((await thief.get('/protected').set('Cookie', cookie)).status).toBe(200);

    await request(protectedApp).post('/logout').set('Cookie', cookie).expect(302);
    // This is what signing out could not do before: the copy stops working at once.
    expect((await thief.get('/protected').set('Cookie', cookie)).status).toBe(401);
  });

  it('keeps other sessions of the same user valid until each one is ended', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const sessions = memorySessions();
    const protectedApp = authedApp(sessions);

    const first = rawRequest.agent(protectedApp);
    await first.post('/login').send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const second = rawRequest.agent(protectedApp);
    const secondLogin = await second.post('/login').send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const secondCookie = secondLogin.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session=')).split(';')[0];
    expect(sessions.records.size).toBe(2);
    expect((await first.get('/protected')).status).toBe(200);

    // Ending access for the account withdraws every browser it was open in, which signing out of
    // one of them cannot do on its own.
    sessions.revokeUser('reviewer', Date.now());
    expect((await first.get('/protected')).status).toBe(401);
    expect((await second.get('/protected').set('Cookie', secondCookie)).status).toBe(401);
  });

  it('rejects a cookie whose session record was never created', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const sessions = memorySessions();
    const protectedApp = authedApp(sessions);
    const signedIn = await request(protectedApp).post('/login')
      .send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const cookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session=')).split(';')[0];
    sessions.records.clear();

    expect((await request(protectedApp).get('/protected').set('Cookie', cookie)).status).toBe(401);
  });

  it('treats a store that cannot be read as no session rather than trusting the signature', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const sessions = memorySessions();
    const protectedApp = authedApp(sessions);
    const signedIn = await request(protectedApp).post('/login')
      .send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const cookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session=')).split(';')[0];

    sessions.get = () => { throw new Error('database is locked'); };
    expect((await request(protectedApp).get('/protected').set('Cookie', cookie)).status).toBe(401);
  });

  it('rejects a tampered session cookie', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    const protectedApp = authedApp(memorySessions());

    const signedIn = await request(protectedApp).post('/login')
      .send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
    const sessionCookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session='));
    const sessionToken = sessionCookie.split(';')[0];
    const tamperedCookie = `${sessionToken.slice(0, -1)}x`;

    expect((await request(protectedApp).get('/protected').set('Cookie', tamperedCookie)).status).toBe(401);
  });

  it('rejects an expired session cookie', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    process.env.AUTH_SESSION_TTL_MS = '60000';
    const protectedApp = authedApp(memorySessions());

    const originalNow = Date.now;
    const issuedAt = originalNow();
    try {
      Date.now = () => issuedAt;
      const signedIn = await request(protectedApp).post('/login')
        .send({ username: 'reviewer', password: 'strong-secret' }).expect(302);
      const sessionCookie = signedIn.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session='));
      Date.now = () => issuedAt + 60_001;

      expect((await request(protectedApp).get('/protected').set('Cookie', sessionCookie)).status).toBe(401);
    } finally {
      Date.now = originalNow;
    }
  });
});

describe('User management panel', () => {
  function renderPanel(locale) {
    function element(tag = 'div') {
      return {
        tag, children: [], attributes: {}, listeners: {}, value: '', textContent: '',
        appendChild(child) { this.children.push(child); return child; },
        replaceChildren() { this.children = []; },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, callback) { this.listeners[name] = callback; },
        querySelectorAll() { return []; },
      };
    }
    const dictionary = require('../config/i18n').dictionaries[locale];
    const nodes = {};
    const get = (id) => (nodes[id] ||= element());
    get('routes-state').textContent = JSON.stringify({ users: '/base/api/users' });
    get('i18n-state').textContent = JSON.stringify(dictionary);
    const items = [
      { id: 'admin', username: 'admin', role: 'admin', active: true, effective_permissions: {
        viewOwnedTasks: true, viewAllTasks: true, executeOwnedTasks: true, manageOwnedTasks: true,
        manageUsers: true, manageEnvironments: true,
      } },
      { id: 'operator', username: 'etl.operator', role: 'operator', active: false, effective_permissions: {
        viewOwnedTasks: true,
      } },
    ];
    const requests = [];
    const jquery = {
      ajaxSetup() {},
      ajax(options) {
        requests.push(options);
        return { then(callback) { callback({ items, total: items.length }); return { catch() {} }; } };
      },
    };
    const modal = { show() {}, hide() {} };
    function Dropdown() {}
    Dropdown.getInstance = () => null;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/users.js'), 'utf8'), {
      document: { cookie: '', getElementById: get, createElement: element },
      bootstrap: { Modal: { getOrCreateInstance: () => modal }, Dropdown },
      $: jquery, URLSearchParams, window: { confirm: () => false }, setTimeout, clearTimeout,
    });
    const descendants = (node) => [node, ...node.children.flatMap(descendants)];
    return { get, dictionary, requests, descendants };
  }

  it.each(['en', 'pt'])('renders compact permissions, states and secondary actions in %s', (locale) => {
    const { get, dictionary, descendants } = renderPanel(locale);
    const rows = get('users-body').children;
    const adminDetails = rows[0].children[4].children[0];
    expect(adminDetails.tag).toBe('details');
    expect(adminDetails.children[0].children.map((node) => node.textContent)).toEqual([
      dictionary.userPermissionCount.replace('{count}', '6'), dictionary.userPermissionDetails,
    ]);
    expect(adminDetails.children[1].children).toHaveLength(6);
    expect(adminDetails.children[2].textContent).toBe(dictionary.userAdminScope);
    const operatorDetails = rows[1].children[4].children[0];
    expect(operatorDetails.children[0].children[0].textContent).toBe(dictionary.userPermissionCountOne.replace('{count}', '1'));
    expect(operatorDetails.children[2].textContent).toContain(dictionary.userOperatorDisabled);
    expect(operatorDetails.children[2].textContent).toContain(dictionary.userInactiveAccess);
    expect(rows[0].children[2].children[0].className).toContain('user-state-active');
    expect(rows[1].children[2].children[0].className).toContain('user-state-inactive');
    const actions = descendants(rows[0].children[5]);
    const menu = actions.find((node) => node.className === 'dropdown-menu dropdown-menu-end');
    expect(menu.children.map((node) => node.textContent)).toEqual([
      dictionary.userResetPassword, dictionary.userDeactivate,
    ]);
    const toggle = actions.find((node) => node.attributes['data-bs-toggle'] === 'dropdown');
    expect(toggle.attributes['aria-label']).toBe(`${dictionary.userActions}: admin`);
    menu.children[0].listeners.click();
    expect(get('user-password-description').textContent).toBe('admin');
  });

  it('keeps role and state filters applied to the configured API prefix', () => {
    const { get, requests } = renderPanel('en');
    get('user-role-filter').value = 'operator';
    get('user-state-filter').value = 'false';
    get('user-role-filter').listeners.change();
    const url = new URL(requests.at(-1).url, 'http://localhost');
    expect(url.pathname).toBe('/base/api/users');
    expect(url.searchParams.get('role')).toBe('operator');
    expect(url.searchParams.get('active')).toBe('false');
  });
});

describe('SQLite user management API', () => {
  it('registers the administrative page once and rejects the environment provider', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
    expect(source.match(/app\.get\(routes\.users_ui,/g)).toHaveLength(1);
    await request(app).get('/users').expect(409).expect(({ body }) => {
      expect(body.message).toContain('AUTH_PROVIDER=sqlite');
    });
  });

  const originalProvider = process.env.AUTH_PROVIDER;
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalUser = process.env.BASIC_AUTH_USER;
  const originalPassword = process.env.BASIC_AUTH_PWD;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;

  afterAll(() => {
    if (originalProvider === undefined) delete process.env.AUTH_PROVIDER;
    else process.env.AUTH_PROVIDER = originalProvider;
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalUser === undefined) delete process.env.BASIC_AUTH_USER;
    else process.env.BASIC_AUTH_USER = originalUser;
    if (originalPassword === undefined) delete process.env.BASIC_AUTH_PWD;
    else process.env.BASIC_AUTH_PWD = originalPassword;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  it('creates users, enforces fixed roles, revokes sessions and protects the final admin', async () => {
    process.env.AUTH_PROVIDER = 'sqlite';
    delete process.env.BASIC_AUTH_USERS_JSON;
    delete process.env.BASIC_AUTH_USER;
    delete process.env.BASIC_AUTH_PWD;
    process.env.AUTHZ_ROLE_MAP_JSON = '{}';
    const isolatedUserDb = new Database(crontab.crontab_db_file);
    isolatedUserDb.prepare('UPDATE users SET is_active = 0').run();
    isolatedUserDb.close();
    expect(() => createApp()).toThrow('requires at least one active administrator');

    const now = Date.now();
    const adminHash = await hashPassword('initial admin password');
    const admin = crontab.users.create({
      id: crypto.randomUUID(), username: 'admin.sqlite', passwordHash: adminHash,
      role: 'admin', active: true, actor: 'migration', now,
    });
    const protectedApp = createApp();
    const cookieFor = async (username, password) => {
      const login = await rawRequest(protectedApp).post('/login')
        .set('Cookie', `crontab_ui_csrf=${encodeURIComponent(testCsrfToken)}`)
        .set('X-CSRF-Token', testCsrfToken)
        .send({ username, password })
        .expect(302);
      const sessionCookie = login.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_session='));
      return `${sessionCookie.split(';')[0]}; crontab_ui_csrf=${encodeURIComponent(testCsrfToken)}`;
    };
    const adminCookie = await cookieFor('ADMIN.SQLITE', 'initial admin password');
    const adminRequest = (method, url) => rawRequest(protectedApp)[method](url)
      .set('Cookie', adminCookie)
      .set('X-CSRF-Token', testCsrfToken);
    await adminRequest('get', '/users').expect(200).expect((response) => {
      expect(response.text).toContain('Users &amp; Permissions');
    });

    const createResponse = await adminRequest('post', '/api/users').send({
      username: 'etl.operator', password: 'initial operator password', role: 'operator',
    });
    expect(createResponse.status, JSON.stringify(createResponse.body)).toBe(201);
    const created = createResponse;
    expect(created.body).toMatchObject({ username: 'etl.operator', role: 'operator', active: true });
    expect(JSON.stringify(created.body)).not.toContain('password_hash');
    const listed = await adminRequest('get', '/api/users?q=etl').expect(200);
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0].effective_permissions.manageOwnedTasks).toBe(false);

    const viewerCookie = await cookieFor('etl.operator', 'initial operator password');
    const viewerRequest = (method, url) => rawRequest(protectedApp)[method](url)
      .set('Cookie', viewerCookie)
      .set('X-CSRF-Token', testCsrfToken);
    await viewerRequest('get', '/api/users').expect(403);

    const reset = await adminRequest('post', `/api/users/${created.body.id}/reset-password`).send({
      revision: 1, password: 'replacement operator password',
    }).expect(200);
    expect(reset.body.revision).toBe(2);
    await viewerRequest('get', '/api/users').expect(401);

    await adminRequest('patch', `/api/users/${admin.id}`).send({ revision: 1, active: false }).expect(409);
    const activeOperatorCookie = await cookieFor('etl.operator', 'replacement operator password');
    await rawRequest(protectedApp).get('/tasks').set('Cookie', activeOperatorCookie).expect(200);
    const disabled = await adminRequest('post', `/api/users/${created.body.id}/deactivate`).send({ revision: 2 }).expect(200);
    expect(disabled.body).toMatchObject({ active: false, revision: 3 });
    await rawRequest(protectedApp).get('/api/users').set('Cookie', activeOperatorCookie).expect(401);
    await rawRequest(protectedApp).get('/tasks').set('Accept', 'text/html').set('Cookie', activeOperatorCookie).expect(302);
    await adminRequest('post', `/api/users/${created.body.id}/activate`).send({ revision: 3 }).expect(200);
    await rawRequest(protectedApp).get('/api/users').set('Cookie', activeOperatorCookie).expect(401);

    const secondAdmin = await adminRequest('post', '/api/users').send({
      username: 'second.admin', password: 'second administrator password', role: 'admin',
    }).expect(201);
    const secondAdminCookie = await cookieFor('second.admin', 'second administrator password');
    await rawRequest(protectedApp).get('/api/users').set('Cookie', secondAdminCookie).expect(200);
    await adminRequest('patch', `/api/users/${secondAdmin.body.id}`).send({
      revision: 1, role: 'viewer',
    }).expect(200);
    await rawRequest(protectedApp).get('/api/users').set('Cookie', secondAdminCookie).expect(401);
    await rawRequest(protectedApp).get('/tasks').set('Accept', 'text/html').set('Cookie', secondAdminCookie).expect(302);
    const downgradedCookie = await cookieFor('second.admin', 'second administrator password');
    await rawRequest(protectedApp).get('/api/users').set('Cookie', downgradedCookie).expect(403);
    const auditText = fs.readFileSync(crontab.audit_file, 'utf8');
    expect(auditText).toContain('"operation":"create_user"');
    expect(auditText).toContain('"operation":"reset_user_password"');
    expect(auditText).toContain('"operation":"deactivate_user"');
    expect(auditText).not.toContain('initial operator password');
    expect(auditText).not.toContain('replacement operator password');
    expect(auditText).not.toContain('second administrator password');
    const events = auditText.trim().split('\n').map((line) => JSON.parse(line));
    for (const [operation, target] of [
      ['reset_user_password', created.body.id], ['deactivate_user', created.body.id],
      ['activate_user', created.body.id], ['update_user', secondAdmin.body.id],
    ]) {
      const event = events.find((entry) => entry.operation === operation
        && entry.userId === target && entry.outcome === 'completed');
      expect(event).toMatchObject({ actor: 'admin.sqlite', userId: target, status: 200 });
      expect(Number.isFinite(Date.parse(event.timestamp))).toBe(true);
      expect(JSON.stringify(event)).not.toMatch(/password_hash|passwordHash|scrypt:/);
    }
    expect(events).toContainEqual(expect.objectContaining({
      operation: 'create_user', actor: 'admin.sqlite', username: 'second.admin', role: 'admin', status: 201,
    }));
  });
});

describe('Login abuse protection', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
  const originalLimit = process.env.LOGIN_RATE_LIMIT_MAX;
  const originalWindow = process.env.LOGIN_RATE_LIMIT_WINDOW_MS;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    if (originalLimit === undefined) delete process.env.LOGIN_RATE_LIMIT_MAX;
    else process.env.LOGIN_RATE_LIMIT_MAX = originalLimit;
    if (originalWindow === undefined) delete process.env.LOGIN_RATE_LIMIT_WINDOW_MS;
    else process.env.LOGIN_RATE_LIMIT_WINDOW_MS = originalWindow;
  });

  it('warns on the final failed sign-in attempt and rate-limits the next attempt', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ reviewer: 'viewer' });
    process.env.LOGIN_RATE_LIMIT_MAX = '3';
    process.env.LOGIN_RATE_LIMIT_WINDOW_MS = '120000';
    const protectedApp = createApp();

    expect((await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    expect((await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    expect((await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'strong-secret' })).status).toBe(302);

    // The successful login clears the prior two failures for this source IP.
    expect((await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    expect((await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    const finalAttempt = await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' });
    expect(finalAttempt.status).toBe(401);
    expect(finalAttempt.text).toContain('Try again in 2 minutes.');

    const blocked = await request(protectedApp).post('/login').send({ username: 'reviewer', password: 'incorrect' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toBe('Too many sign-in attempts. Try again in 2 minutes.');
  });
});

describe('Sign-in with a stored digest', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  it('accepts the password for a stored digest and rejects anything else', async () => {
    const digest = await hashPassword('correct-horse');
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ admin: digest });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin' });
    const digestApp = createApp();

    // Each sign-in attempt carries its own CSRF token, exactly as the login form submits it.
    async function attempt(agent, body) {
      const page = await agent.get('/login');
      const cookie = page.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_csrf='));
      const token = decodeURIComponent(cookie.split(';')[0].split('=').slice(1).join('='));
      return agent.post('/login').set('Cookie', cookie).set('X-CSRF-Token', token).send(body);
    }

    expect((await attempt(rawRequest.agent(digestApp), { username: 'admin', password: 'incorrect' })).status).toBe(401);
    expect((await attempt(rawRequest.agent(digestApp), { username: 'absent', password: 'correct-horse' })).status).toBe(401);

    const client = rawRequest.agent(digestApp);
    expect((await attempt(client, { username: 'admin', password: 'correct-horse' })).status).toBe(302);
    expect((await client.get('/tasks')).status).toBe(200);
  });
});

describe('Execution history retention', () => {
  // Task inserts are asynchronous while the retention queries are synchronous, so the job has to
  // be committed before pruning or the orphan sweep would see no tasks at all.
  async function withStore(fn) {
    const filename = path.join(testDbPath, `retention-${crypto.randomUUID()}.db`);
    const store = new SqliteDatastore({ filename });
    const now = Date.now();
    await new Promise((resolve, reject) => {
      store.insert({ _id: 'j1', name: 'retained', command: 'echo', schedule: '* * * * *', created: now }, (error) => (error ? reject(error) : resolve()));
    });
    for (let i = 0; i < 5; i += 1) {
      store.createExecution({
        operationId: `op-${i}`, jobId: 'j1', trigger: 'scheduled', status: 'completed',
        exitCode: 0, durationMs: 5, startedAt: now - i, completedAt: now - i,
      });
    }
    try {
      return await fn(store, now);
    } finally {
      store.close();
      fs.unlinkSync(filename);
    }
  }

  it('keeps the most recent records for a task and drops the rest', async () => {
    await withStore((store, now) => {
      store.pruneExecutions(now - 86_400_000, 2);
      expect(store.listExecutions('j1', 50).map((row) => row.operationId)).toEqual(['op-0', 'op-1']);
    });
  });

  it('lets the age window take precedence over the per-task cap', async () => {
    await withStore((store, now) => {
      store.pruneExecutions(now + 86_400_000, 10);
      expect(store.listExecutions('j1', 50)).toHaveLength(0);
    });
  });

  // A cap that reaches SQLite as NaN binds as NULL, the row-number comparison matches nothing,
  // and the NOT IN would then select every record. This is the shape that silently wiped the
  // history when EXECUTION_HISTORY_PER_JOB was set to a value that is not a number.
  it('refuses an unusable per-task cap instead of deleting the history', async () => {
    for (const cap of [Number('abc'), 0, -1, null, undefined, 1.5, Number.NaN]) {
      await withStore((store, now) => {
        store.pruneExecutions(now - 86_400_000, cap);
        expect(store.listExecutions('j1', 50), `cap ${String(cap)}`).toHaveLength(5);
      });
    }
  });

  it('drops alert state for a task that no longer exists', async () => {
    await withStore((store, now) => {
      store.recordAlert('ghost', now, 3);
      store.recordAlert('j1', now, 1);
      expect(store.getAlertState('ghost')).not.toBeNull();
      store.pruneExecutions(now - 86_400_000, 10);
      expect(store.getAlertState('ghost')).toBeNull();
      expect(store.getAlertState('j1')).not.toBeNull();
    });
  });
});

describe('Failure alert policy', () => {
  it('keeps a task that never used these settings byte-identical to before', () => {
    expect(normaliseMailing({ profileId: 'operations' })).toEqual({ profileId: 'operations', policy: 'onFailure' });
    expect(normaliseMailing({})).toEqual({});
    expect(normaliseMailing(undefined)).toEqual({});
  });

  it('stores only the values the operator actually chose', () => {
    expect(normaliseMailing({ profileId: 'operations', alertAfterFailures: 3 }))
      .toEqual({ profileId: 'operations', policy: 'onFailure', alertAfterFailures: 3 });
    expect(normaliseMailing({ profileId: 'operations', alertCooldownMinutes: 0 }).alertCooldownMinutes).toBe(0);
  });

  it('rejects thresholds outside the supported range', () => {
    for (const value of [0, -1, 101, 1.5, 'abc', {}]) {
      expect(() => normaliseMailing({ profileId: 'operations', alertAfterFailures: value })).toThrow(/alertAfterFailures/);
    }
    expect(() => normaliseMailing({ profileId: 'operations', alertCooldownMinutes: 10081 })).toThrow(/alertCooldownMinutes/);
  });

  it('rejects a threshold without a profile to alert through', () => {
    expect(() => normaliseMailing({ alertAfterFailures: 3 })).toThrow(/requires a profileId/);
    expect(() => normaliseMailing({ policy: 'onFailure', alertCooldownMinutes: 5 })).toThrow(/requires a profileId/);
  });

  it('rejects an unknown notification field rather than dropping it', () => {
    expect(() => normaliseMailing({ profileId: 'operations', retries: 3 })).toThrow('mailing contains unsupported fields');
  });

  it('stays silent until the failure threshold is reached', () => {
    const mailing = { alertAfterFailures: 3 };
    expect(failureAlertDue(mailing, { consecutiveFailures: 1, lastAlertAt: null })).toEqual({ send: false, reason: 'below_failure_threshold' });
    expect(failureAlertDue(mailing, { consecutiveFailures: 2, lastAlertAt: null })).toEqual({ send: false, reason: 'below_failure_threshold' });
    expect(failureAlertDue(mailing, { consecutiveFailures: 3, lastAlertAt: null })).toEqual({ send: true, reason: null });
    expect(failureAlertDue(mailing, { consecutiveFailures: 9, lastAlertAt: null }).send).toBe(true);
  });

  it('holds further alerts during the cooldown', () => {
    const mailing = { alertAfterFailures: 2, alertCooldownMinutes: 60 };
    const now = 1_700_000_000_000;
    const justAlerted = now - 60_000;
    expect(failureAlertDue(mailing, { consecutiveFailures: 3, lastAlertAt: justAlerted, now }).send).toBe(false);
    expect(failureAlertDue(mailing, { consecutiveFailures: 3, lastAlertAt: now - 61 * 60_000, now }).send).toBe(true);
    expect(failureAlertDue(mailing, { consecutiveFailures: 3, lastAlertAt: now, now: now, }).send).toBe(false);
  });

  it('treats a zero cooldown as no cooldown at all', () => {
    const mailing = { alertAfterFailures: 1, alertCooldownMinutes: 0 };
    const now = 1_700_000_000_000;
    expect(failureAlertDue(mailing, { consecutiveFailures: 1, lastAlertAt: now, now }).send).toBe(true);
  });

  it('falls back to alerting on the first failure and hourly when unset', () => {
    const now = 1_700_000_000_000;
    expect(failureAlertDue({}, { consecutiveFailures: 1, lastAlertAt: null, now }).send).toBe(true);
    expect(failureAlertDue({}, { consecutiveFailures: 1, lastAlertAt: now - 59 * 60_000, now }).send).toBe(false);
    expect(failureAlertDue({}, { consecutiveFailures: 1, lastAlertAt: now - 61 * 60_000, now }).send).toBe(true);
  });
});

describe('Alert behaviour across a real run sequence', () => {
  let spawned;

  beforeEach(() => {
    spawned = [];
    crontab.set_mailer_dispatcher((args) => {
      spawned.push({ jobId: args[0], operationId: args[1], outcome: args[2] });
      return new EventEmitter();
    });
  });

  afterEach(() => {
    crontab.set_mailer_dispatcher(null);
  });

  function createJob(mailing, command = 'exit 1') {
    return new Promise((resolve, reject) => {
      crontab.create_new('alert-seq', command, '* * * * *', false, mailing, {}, (error, job) => (error ? reject(error) : resolve(job)));
    });
  }

  function runJob(job) {
    return new Promise((resolve) => crontab.runjob(job._id, {}, () => resolve()));
  }

  function setCommand(job, command) {
    return new Promise((resolve, reject) => crontab.update(job._id, {
      name: job.name, command, schedule: job.schedule, logging: false, mailing: job.mailing,
    }, (error) => (error ? reject(error) : resolve())));
  }

  it('does not alert on the first failure when a threshold of three is set', async () => {
    const job = await createJob({ profileId: 'operations', policy: 'onFailure', alertAfterFailures: 3, alertCooldownMinutes: 60 });
    await runJob(job);
    await runJob(job);
    expect(spawned).toHaveLength(0);
    await runJob(job);
    expect(spawned).toHaveLength(1);
  });

  it('sends a single alert for a continuing failure inside the cooldown', async () => {
    const job = await createJob({ profileId: 'operations', policy: 'onFailure', alertAfterFailures: 1, alertCooldownMinutes: 60 });
    for (let i = 0; i < 6; i += 1) await runJob(job);
    expect(spawned).toHaveLength(1);
  });

  it('alerts again after a success, because the cooldown belonged to a finished incident', async () => {
    const job = await createJob({ profileId: 'operations', policy: 'onFailure', alertAfterFailures: 1, alertCooldownMinutes: 60 });
    await runJob(job);
    expect(spawned).toHaveLength(1);
    await setCommand(job, 'echo recovered');
    await runJob(job);
    expect(spawned).toHaveLength(1);
    expect(crontab.getExecutionPanel(job).lastRun.status).toBe('completed');
    expect(crontab.getExecutionPanel(job).alert).toBeNull();
    await setCommand(job, 'exit 1');
    await runJob(job);
    expect(crontab.getExecutionPanel(job).lastRun.status).toBe('failed');
    expect(spawned).toHaveLength(2);
  });

  it('reports the alert state in the panel so a deliberate silence is legible', async () => {
    const job = await createJob({ profileId: 'operations', policy: 'onFailure', alertAfterFailures: 1, alertCooldownMinutes: 60 });
    const before = crontab.getExecutionPanel(job);
    expect(before.alert).toBeNull();
    await runJob(job);
    const after = crontab.getExecutionPanel(job);
    expect(after.alert).toMatchObject({ jobId: job._id });
    expect(after.alert.alertedAtFailures).toBe(1);
  });

  it('forgets the alert state when the task is removed', async () => {
    const job = await createJob({ profileId: 'operations', policy: 'onFailure' });
    await runJob(job);
    expect(crontab.getExecutionPanel(job).alert).not.toBeNull();
    await new Promise((resolve) => crontab.remove(job._id, resolve));
    expect(crontab.getExecutionPanel(job).alert).toBeNull();
  });
});

describe('Per-task routes with authentication enabled', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  async function signedInAdmin() {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ admin: 'admin-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin' });
    const authedApp = createApp();
    const client = request.agent(authedApp);
    await client.post('/login').send({ username: 'admin', password: 'admin-secret' }).expect(302);
    return { authedApp, client };
  }

  // A GET carries no body, and body-parser 2.x leaves req.body undefined in that case. These
  // routes all read the task id from the body or the query, so they used to raise a TypeError
  // before their own validation whenever authentication was enabled.
  it('serves the log and execution routes for a signed-in administrator', async () => {
    const { client } = await signedInAdmin();
    const job = await new Promise((resolve, reject) => crontab.create_new(
      'authed-read', 'echo authed-read', '* * * * *', true, {}, {}, (error, created) => (error ? reject(error) : resolve(created))
    ));

    for (const route of ['/logger', '/stdout', '/executions']) {
      const res = await client.get(route).query({ id: job._id });
      expect(res.status, `${route} answered ${res.status}`).toBe(200);
    }
    expect((await client.get('/executions').query({ id: job._id })).body).toMatchObject({ jobId: job._id });
  });

  it('answers a missing or malformed task id instead of raising an error', async () => {
    const { client } = await signedInAdmin();
    expect((await client.get('/executions')).status).toBe(400);
    expect((await client.get('/logger')).status).toBe(400);
    expect((await client.get('/executions').query({ id: '../escape' })).status).toBe(400);
    expect((await client.get('/executions').query({ id: 'inexistente' })).status).toBe(404);
  });

  it('accepts a state-changing request that carries no body', async () => {
    const { client } = await signedInAdmin();
    const res = await client.post('/stop').set('Content-Type', 'application/json');
    expect(res.status).toBe(400);
  });
});

describe('Login client IP trust', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
  const originalLimit = process.env.LOGIN_RATE_LIMIT_MAX;
  const originalProxy = process.env.TRUSTED_PROXY;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    if (originalLimit === undefined) delete process.env.LOGIN_RATE_LIMIT_MAX;
    else process.env.LOGIN_RATE_LIMIT_MAX = originalLimit;
    if (originalProxy === undefined) delete process.env.TRUSTED_PROXY;
    else process.env.TRUSTED_PROXY = originalProxy;
  });

  it('uses the forwarded client IP only when the direct proxy is trusted', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ reviewer: 'strong-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ reviewer: 'viewer' });
    process.env.LOGIN_RATE_LIMIT_MAX = '1';
    process.env.TRUSTED_PROXY = 'loopback';
    const protectedApp = createApp();

    const firstClient = '198.51.100.10';
    const otherClient = '198.51.100.11';
    expect((await request(protectedApp).post('/login').set('X-Forwarded-For', firstClient)
      .send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    expect((await request(protectedApp).post('/login').set('X-Forwarded-For', otherClient)
      .send({ username: 'reviewer', password: 'incorrect' })).status).toBe(401);
    expect((await request(protectedApp).post('/login').set('X-Forwarded-For', firstClient)
      .send({ username: 'reviewer', password: 'incorrect' })).status).toBe(429);
  });
});

describe('Review and publish HTTP flow', () => {
  const originalEnvironment = process.env.NODE_ENV;
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;

  afterAll(() => {
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  it('requires authenticated admin CSRF confirmation before publishing from the review action', async () => {
    process.env.NODE_ENV = 'development';
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ admin: 'review-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin' });
    const suffix = crypto.randomUUID();
    const job = await new Promise((resolve, reject) => crontab.create_new(
      `http-publish-${suffix}`, `echo http-publish-${suffix}`, '* * * * *', false, {},
      { owner: 'admin', createdBy: 'admin' }, (error, created) => (error ? reject(error) : resolve(created))
    ));
    let publishedFile;
    const protectedApp = createApp({
      setCrontab: (environment, callback) => crontab.set_crontab(environment, callback, (file, applied) => {
        publishedFile = file;
        applied(null);
      }),
    });
    const client = rawRequest.agent(protectedApp);
    const loginPage = await client.get('/login');
    const cookie = loginPage.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_csrf='));
    const token = decodeURIComponent(cookie.split(';')[0].split('=').slice(1).join('='));
    await client.post('/login').set('Cookie', cookie).set('X-CSRF-Token', token)
      .send({ username: 'admin', password: 'review-secret' }).expect(302);

    const rejected = await client.post('/crontab').send({ env_vars: 'PATH=/usr/bin' });
    expect(rejected.status).toBe(403);

    const published = await client.post('/crontab')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .send({ env_vars: 'PATH=/usr/bin' });
    expect(published.status).toBe(200);
    expect(fs.readFileSync(publishedFile, 'utf8')).toContain(job._id);

    const persisted = await new Promise((resolve) => crontab.get_crontab(job._id, (error, job) => resolve(job)));
    expect(persisted).toMatchObject({ saved: true, needsPublishReview: false });
    const operationId = published.headers['x-request-id'];
    const auditEntries = fs.readFileSync(crontab.audit_file, 'utf8').trim().split('\n').map(JSON.parse);
    expect(auditEntries).toContainEqual(expect.objectContaining({
      operationId, operation: 'apply_crontab', actor: 'admin', outcome: 'completed', status: 200,
    }));
  });
});

describe('Administrative data boundaries', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
  const originalNodeEnvironment = process.env.NODE_ENV;
  const originalEnvironment = fs.existsSync(crontab.env_file) ? fs.readFileSync(crontab.env_file, 'utf8') : null;

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnvironment;
    if (originalEnvironment === null) fs.rmSync(crontab.env_file, { force: true });
    else fs.writeFileSync(crontab.env_file, originalEnvironment);
  });

  it('does not expose global configuration or administrative operations to a viewer', async () => {
    process.env.NODE_ENV = 'development';
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ viewer: 'viewer-secret', admin: 'admin-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ viewer: 'viewer', admin: 'admin' });
    fs.writeFileSync(crontab.env_file, 'ADMIN_ONLY_VALUE=not-for-viewers');
    const protectedApp = createApp();
    const viewer = request.agent(protectedApp);

    const loginPage = await viewer.get('/login');
    const cookie = loginPage.headers['set-cookie'].find((value) => value.startsWith('crontab_ui_csrf='));
    const token = decodeURIComponent(cookie.split(';')[0].split('=').slice(1).join('='));
    await viewer.post('/login').set('Cookie', cookie).set('X-CSRF-Token', token)
      .send({ username: 'viewer', password: 'viewer-secret' }).expect(302);
    const page = await viewer.get('/tasks');
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('ADMIN_ONLY_VALUE=not-for-viewers');
    expect(page.text).not.toContain('>Backups<');
    expect((await viewer.get('/export')).status).toBe(403);
    expect((await viewer.get('/preview_crontab')).status).toBe(403);
    expect((await viewer.get('/installed_crontab')).status).toBe(403);
    expect((await viewer.get('/restore?db=backup-2026-01-01.db')).status).toBe(403);
  });

  it('limits calendar forecasts to tasks readable by the signed-in user', async () => {
    process.env.NODE_ENV = 'development';
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ viewer: 'viewer-secret', admin: 'admin-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ viewer: 'viewer', admin: 'admin' });
    const original = crontab.crontabs;
    crontab.crontabs = (callback) => callback([
      { _id: 'calendar-own', owner: 'viewer', name: 'Own calendar task', schedule: '0 9 * * *', saved: true },
      { _id: 'calendar-other', owner: 'admin', name: 'Private calendar task', schedule: '0 9 * * *', saved: true },
    ]);
    try {
      const protectedApp = createApp();
      const viewer = request.agent(protectedApp);
      await viewer.post('/login').send({ username: 'viewer', password: 'viewer-secret' }).expect(302);
      const page = await viewer.get('/calendar?date=2026-12-14').expect(200);
      expect(page.text).toContain('Own calendar task');
      expect(page.text).not.toContain('Private calendar task');
      expect(page.text).toContain('7 expected runs');
      await rawRequest(protectedApp).get('/calendar').expect(401);
    } finally {
      crontab.crontabs = original;
    }
  });

  it('shows dashboard run actions only to users allowed to execute the task', async () => {
    process.env.NODE_ENV = 'development';
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({
      viewer: 'viewer-secret', executor: 'executor-secret',
    });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ viewer: 'viewer', executor: 'executor' });
    const original = crontab.crontabs;
    crontab.crontabs = (callback) => callback([
      {
        _id: 'dashboard-viewer', owner: 'viewer', name: 'Viewer task',
        schedule: '* * * * *', saved: true,
      },
      {
        _id: 'dashboard-executor', owner: 'executor', name: 'Executor task',
        schedule: '* * * * *', saved: true,
      },
    ]);
    try {
      const protectedApp = createApp();
      const viewer = request.agent(protectedApp);
      await viewer.post('/login').send({ username: 'viewer', password: 'viewer-secret' }).expect(302);
      const viewerPage = await viewer.get('/').expect(200);
      expect(viewerPage.text).toContain('Viewer task');
      expect(viewerPage.text).not.toContain('data-action="run" data-id="dashboard-viewer"');

      const executor = request.agent(protectedApp);
      await executor.post('/login').send({ username: 'executor', password: 'executor-secret' }).expect(302);
      const executorPage = await executor.get('/').expect(200);
      expect(executorPage.text).toContain('Executor task');
      expect(executorPage.text).toContain('data-action="run" data-id="dashboard-executor"');
    } finally {
      crontab.crontabs = original;
    }
  });
});

describe('Application bootstrap', () => {
  it('recovers orphaned manual runs when the service starts, before listening', () => {
    const events = [];
    const context = {
      require(name) {
        if (name === './crontab') return { recoverManualRuns() { events.push('recovery'); }, startMailDelivery() { events.push('mail'); } };
        if (name === './app') return { createApp: () => ({ locals: {} }), startServer() { events.push('server'); return {}; } };
        if (name === './config/privileges') return { validateProductionPrivileges() {} };
        if (name === './config/file-permissions') return { validateFilePermissions() {} };
        if (name === './config/database') return { resolvedActiveDatabaseConfig: () => ({ engine: 'sqlite' }) };
        if (name === './config/runner-environment') return { writeRunnerEnvironment() {} };
        if (name === './lib/alerting') return { startWatchdog() { events.push('watchdog'); } };
        throw new Error('Unexpected bootstrap dependency');
      },
      process: { env: {}, once() {} },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../bootstrap.js'), 'utf8'), context);
    expect(events).toEqual(['recovery', 'server', 'watchdog', 'mail']);
  });

  it('rejects startup as root in production', () => {
    const events = [];
    const context = {
      require(name) {
        if (name === './crontab') return { recoverManualRuns() { events.push('recovery'); } };
        if (name === './app') return { createApp: () => ({}), startServer() { events.push('server'); return {}; } };
        if (name === './config/privileges') return { validateProductionPrivileges: () => { throw new Error('must not run as root'); } };
        if (name === './config/file-permissions') return { validateFilePermissions() {} };
        if (name === './config/database') return { resolvedActiveDatabaseConfig: () => ({ engine: 'sqlite' }) };
        if (name === './config/runner-environment') return { writeRunnerEnvironment() {} };
        if (name === './lib/alerting') return { startWatchdog() {} };
        throw new Error('Unexpected bootstrap dependency');
      },
      process: { env: { NODE_ENV: 'production' }, getuid: () => 0, once() {} },
    };
    let threw = false;
    try {
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../bootstrap.js'), 'utf8'), context);
    } catch (error) {
      threw = true;
      expect(error.message).toContain('must not run as root');
    }
    expect(threw).toBe(true);
  });

  it('rejects startup with overly open database file permissions in production', () => {
    const context = {
      require(name) {
        if (name === './crontab') {
          return {
            db_folder: '/crontab-ui/crontabs',
            log_folder: '/crontab-ui/crontabs/logs',
            crontab_db_file: '/crontab-ui/crontabs/crontab.db',
            recoverManualRuns() {},
          };
        }
        if (name === './app') {
          return { createApp: () => ({}), startServer() { return {}; } };
        }
        if (name === './config/privileges') {
          return { validateProductionPrivileges() {} };
        }
        if (name === './config/file-permissions') {
          return {
            validateFilePermissions: () => {
              throw new Error('Database file has overly open permissions');
            },
          };
        }
        if (name === './config/database') {
          return { resolvedActiveDatabaseConfig: () => ({ engine: 'sqlite' }) };
        }
        if (name === './config/runner-environment') return { writeRunnerEnvironment() {} };
        if (name === './lib/alerting') {
          return { startWatchdog() {} };
        }
        throw new Error('Unexpected bootstrap dependency');
      },
      process: { env: { NODE_ENV: 'production' }, getuid: () => 1000, once() {} },
    };
    let threw = false;
    try {
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../bootstrap.js'), 'utf8'), context);
    } catch (error) {
      threw = true;
      expect(error.message).toContain('overly open permissions');
    }
    expect(threw).toBe(true);
  });

  it('creates isolated applications and exposes a closable HTTP server', async () => {
    const anotherApp = createApp();
    expect(anotherApp).not.toBe(app);
    anotherApp.set('port', 0);
    const server = startServer(anotherApp);
    await new Promise((resolve) => server.once('listening', resolve));
    expect(server.listening).toBe(true);
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  it('exports the builders without building an application on require', () => {
    const exported = require('../app');
    expect(Object.keys(exported).sort()).toEqual(['createApp', 'startServer']);
    // A default application would be callable as an Express request handler.
    expect(typeof exported).toBe('object');
    expect(exported).not.toBe(app);
  });
});

describe('Failure injection', () => {
  it('marks a manual run interrupted after the service is killed, without a false success', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fault-kill-'));
    const root = path.join(__dirname, '..');
    const env = { ...process.env, CRON_DB_PATH: base };
    const command = `"${process.execPath}" -e "setTimeout(()=>{},6000)"`;
    const service = spawn(process.execPath, ['-e', `
      const c = require('./crontab');
      c.create_new('killed', ${JSON.stringify(command)}, '* * * * *', false, {}, {}, (e, job) => {
        c.startManualRun(job._id, {}, (err, run) => console.log('OP=' + run.operationId));
      });`], { cwd: root, env });
    try {
      const operationId = await new Promise((resolve, reject) => {
        let buffer = '';
        service.stdout.on('data', (chunk) => {
          buffer += chunk;
          const match = /OP=(\S+)/.exec(buffer);
          if (match) resolve(match[1]);
        });
        service.once('exit', () => reject(new Error(`service exited early: ${buffer}`)));
      });
      service.removeAllListeners('exit');
      service.kill('SIGKILL');
      await new Promise((resolve) => service.once('exit', resolve));

      const recover = () => spawnSync(process.execPath, ['-e', `
        const c = require('./crontab');
        c.recoverManualRuns();
        console.log('RUN=' + JSON.stringify(c.getManualRun(${JSON.stringify(operationId)})));
        c.close_db();`], { cwd: root, encoding: 'utf8', timeout: 20000, env });
      const first = JSON.parse(/RUN=(.*)/.exec(recover().stdout)[1]);
      expect(first.status).toBe('interrupted');
      const second = JSON.parse(/RUN=(.*)/.exec(recover().stdout)[1]);
      expect(second.status).toBe('interrupted');
    } finally {
      service.kill();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('waits out a short SQLite lock held by another process and still records the run', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fault-lock-'));
    const root = path.join(__dirname, '..');
    const env = { ...process.env, CRON_DB_PATH: base };
    const setup = spawnSync(process.execPath, ['-e', `
      const c = require('./crontab');
      c.create_new('locked', 'echo ok', '* * * * *', false, {}, {}, (e, job) => { console.log('ID=' + job._id); c.close_db(); });`],
    { cwd: root, encoding: 'utf8', env });
    const id = /ID=(\S+)/.exec(setup.stdout)[1];
    const locker = spawn(process.execPath, ['-e', `
      const Database = require('better-sqlite3');
      const db = new Database(require('path').join(process.env.CRON_DB_PATH, 'crontab.db'));
      db.exec('BEGIN EXCLUSIVE'); console.log('locked');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 1500);`], { cwd: root, env });
    try {
      await new Promise((resolve) => locker.stdout.once('data', resolve));
      const run = spawnSync(process.execPath, ['-e', `
        const c = require('./crontab');
        c.runjob(${JSON.stringify(id)}, {}, (error, result) => {
          console.log('RESULT=' + JSON.stringify({ failed: Boolean(error), exitCode: result && result.exitCode }));
          c.close_db();
        });`], { cwd: root, encoding: 'utf8', timeout: 30000, env });
      expect(run.stdout).toContain('RESULT={"failed":false,"exitCode":0}');
      expect(run.stderr).not.toContain('Unable to record execution history');
    } finally {
      locker.kill();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('pre-deploy check rejects an incomplete production configuration and accepts a valid one', () => {
    const run = (env) => spawnSync(process.execPath, ['scripts/predeploy-check.js'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
    });
    const bad = run({ CSRF_SECRET: 'short' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('BASIC_AUTH_USERS_JSON');
    expect(bad.stderr).toContain('CSRF_SECRET');
    const good = run({
      BASIC_AUTH_USERS_JSON: '{"admin":"x"}', AUTHZ_ROLE_MAP_JSON: '{"admin":"admin"}',
      CSRF_SECRET: 'a'.repeat(40), TRUSTED_PROXY: 'loopback',
    });
    expect(good.status).toBe(0);
  });

  it('completes a task and audits the failure when its output directory is not writable', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fault-logs-'));
    const data = path.join(base, 'data');
    // The log directory is replaced by a regular file after load, so every output write fails.
    fs.mkdirSync(data, { recursive: true });
    const script = `
      const fs = require('fs');
      const c = require('./crontab');
      c.create_new('fault', 'echo ok', '* * * * *', false, {}, {}, (e, job) => {
        fs.rmSync(${JSON.stringify(path.join(data, 'logs'))}, { recursive: true, force: true });
        fs.writeFileSync(${JSON.stringify(path.join(data, 'logs'))}, 'not a directory');
        c.runjob(job._id, {}, (error, result) => {
          console.log(JSON.stringify({ failed: Boolean(error), exitCode: result && result.exitCode }));
          c.close_db();
        });
      });`;
    try {
      const run = spawnSync(process.execPath, ['-e', script], {
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 20000,
        env: { ...process.env, CRON_DB_PATH: data },
      });
      const result = JSON.parse(run.stdout.trim().split('\n').pop());
      expect(result).toEqual({ failed: false, exitCode: 0 });
      expect(run.stderr).toContain('Unable to persist execution output');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('Audit redaction and search', () => {
  const { redact } = require('../lib/audit-log');

  it('masks sensitive keys and URL credentials at any depth', () => {
    expect(redact({ type: 'x', password: 'p', nested: { apiKey: 'k', note: 'ok' }, error: 'fail smtp://user:pw@host/x' }))
      .toEqual({ type: 'x', password: '[REDACTED]', nested: { apiKey: '[REDACTED]', note: 'ok' }, error: 'fail smtp://[REDACTED]@host/x' });
  });

  it('never writes secrets to the audit log and finds records by filter', () => {
    const marker = crypto.randomUUID();
    crontab.audit({ type: 'redaction_probe', status: 'probe', jobId: marker, token: 'super-secret-value' });
    expect(fs.readFileSync(crontab.audit_file, 'utf8')).not.toContain('super-secret-value');
    const found = crontab.searchAudit({ jobId: marker, type: 'redaction_probe' }, 10);
    expect(found).toEqual([expect.objectContaining({ jobId: marker, token: '[REDACTED]' })]);
    expect(crontab.searchAudit({ jobId: marker, status: 'other' }, 10)).toEqual([]);
  });

  it('serves GET /audit with filters', async () => {
    const marker = crypto.randomUUID();
    crontab.audit({ type: 'redaction_probe', status: 'probe', jobId: marker });
    const res = await request(app).get('/audit').query({ jobId: marker });
    expect(res.status).toBe(200);
    expect(res.body.records).toEqual([expect.objectContaining({ jobId: marker })]);
  });

  it('shows only the selected operation, with localized events and no raw metadata', async () => {
    const operationId = crypto.randomUUID();
    const timestamp = '2026-12-30T01:30:01.000Z';
    crontab.audit({ operationId, timestamp, type: 'manual_run', status: 'started', actor: '<Test Actor>' });
    crontab.audit({ operationId: crypto.randomUUID(), type: 'manual_run', status: 'failed', actor: 'Other operation' });
    crontab.audit({ operationId, type: 'mail', status: 'skipped' });
    crontab.audit({ operationId, type: 'manual_run', status: 'completed', error: 'Do not render details' });

    const res = await request(app).get('/audit/operation').query({ operationId, status: 'failed' })
      .set('Cookie', 'crontab_ui_locale=pt').expect('Cache-Control', 'no-store').expect(200);
    expect(res.text).toContain(operationId);
    expect(res.text).toContain(`datetime="${timestamp}"`);
    expect(res.text).toContain('UTC');
    expect(res.text).toContain('&lt;Test Actor&gt;');
    expect(res.text).not.toContain('<Test Actor>');
    expect(res.text).not.toContain('Other operation');
    expect(res.text).not.toContain('Do not render details');
    const results = [...res.text.matchAll(/<td\b[^>]*>(Concluída|Ignorada|Iniciada)<\/td>/g)].map((match) => match[1]);
    expect(results).toEqual(['Concluída', 'Ignorada', 'Iniciada']);
  });

  it('links a failed request ID to the dispatch records it caused', async () => {
    const requestId = crypto.randomUUID();
    crontab.audit({ type: 'http_operation', operationId: requestId, requestId, operation: 'request_run_job', status: 422, outcome: 'failed' });
    crontab.audit({ type: 'execution_dispatch', operationId: crypto.randomUUID(), requestId, status: 'rejected', errorCode: 'STRUCTURED_EXECUTION_REJECTED', error: 'Hidden path' });
    crontab.audit({ type: 'execution_dispatch', operationId: crypto.randomUUID(), requestId: crypto.randomUUID(), status: 'unreachable', errorCode: 'UNRELATED_CODE' });

    const res = await request(app).get('/audit/operation').query({ operationId: requestId })
      .set('Cookie', 'crontab_ui_locale=pt').expect(200);
    expect(res.text).toContain('Pedido de execução');
    expect(res.text).toContain('Despacho da execução');
    expect(res.text).toContain('Rejeitada');
    expect(res.text).toContain('STRUCTURED_EXECUTION_REJECTED');
    expect(res.text).not.toContain('Hidden path');
    expect(res.text).not.toContain('UNRELATED_CODE');
    expect(res.text).not.toContain('>422<');
    expect(crontab.searchAudit({ operationId: requestId }, 10)).toHaveLength(1);
  });

  it('rejects missing, malformed and repeated IDs instead of searching without a filter', async () => {
    const operationId = crypto.randomUUID();
    crontab.audit({ operationId, type: 'manual_run', status: 'started', actor: 'Unfiltered actor' });
    for (const query of ['', '?operationId=invalid', `?operationId=${operationId}&operationId=${operationId}`]) {
      const res = await request(app).get(`/audit/operation${query}`).expect('Cache-Control', 'no-store').expect(400);
      expect(res.text).toContain('This audit link is invalid');
      expect(res.text).not.toContain('Unfiltered actor');
    }

    const empty = await request(app).get('/audit/operation').query({ operationId: crypto.randomUUID() }).expect(200);
    expect(empty.text).toContain('No audit events are retained for this operation');
  });

  it('limits the audit view to the 100 most recent events and reports truncation', async () => {
    const operationId = crypto.randomUUID();
    for (let index = 0; index <= 100; index += 1) {
      crontab.audit({ operationId, type: 'manual_run', status: 'started', actor: `audit-user-${index}-end` });
    }

    const res = await request(app).get('/audit/operation').query({ operationId, limit: 500 }).expect(200);
    expect(res.text.match(/audit-user-\d+-end/g)).toHaveLength(100);
    expect(res.text).toContain('audit-user-100-end');
    expect(res.text).not.toContain('audit-user-0-end');
    expect(res.text).toContain('Showing the 100 most recent events for this operation.');
  });

  it('requires an administrator to see the manual audit link and open the audit view', async () => {
    const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
    const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ admin: 'admin-secret', runner: 'runner-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ admin: 'admin', runner: 'executor' });
    try {
      const protectedApp = createApp();
      const operationId = crypto.randomUUID();
      const auditUrl = `/audit/operation?operationId=${operationId}`;

      const admin = request.agent(protectedApp);
      await admin.post('/login').send({ username: 'admin', password: 'admin-secret' }).expect(302);
      const adminTasks = await admin.get('/tasks').expect(200);
      expect(adminTasks.text).toContain('id="info-audit-link" hidden');
      await admin.get(auditUrl).expect(200);

      const runner = request.agent(protectedApp);
      await runner.post('/login').send({ username: 'runner', password: 'runner-secret' }).expect(302);
      const runnerTasks = await runner.get('/tasks').expect(200);
      expect(runnerTasks.text).not.toContain('id="info-audit-link"');
      await runner.get(auditUrl).expect(403);
    } finally {
      if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
      else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
      if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
      else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
    }
  });
});

describe('Run parameters on structured tasks', () => {
  const runParameters = [
    { name: 'date', flag: '--date', type: 'date', label: 'Processing date' },
    { name: 'delete', flag: '--delete', type: 'flag', label: 'Delete existing records', confirm: true, min_role: 'operator' },
  ];

  async function createEnvironment(targetId) {
    const created = await request(app).post('/api/execution-environments').send({
      code: `params-${crypto.randomUUID().slice(0, 8)}`, name: 'Parameter test runtime', runtime_type: 'python',
      target_id: targetId, executable_path: '/opt/etl/main-env/bin/python',
    }).expect(201);
    return created.body.id;
  }

  function taskPayload(environmentId, overrides = {}) {
    return {
      _id: '-1', process_code: `TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: `Parameterised ${crypto.randomUUID().slice(0, 8)}`, schedule: '0 2 * * *', logging: false, mailing: {},
      execution_mode: 'structured',
      structured_execution: {
        environment_id: environmentId, script_path: '/opt/etl/main.py', working_directory: '/opt/etl',
        arguments: ['--verbose'], timeout_ms: 60000, environment_variables: {}, run_parameters: runParameters,
        ...overrides,
      },
    };
  }

  async function findJob(name) {
    const jobs = await new Promise((resolve) => crontab.crontabs(resolve));
    return jobs.find((job) => job.name === name);
  }

  it('stores normalised run parameters and leaves tasks without parameters in their previous shape', async () => {
    const environmentId = await createEnvironment('container-local');
    const withParameters = taskPayload(environmentId);
    await request(app).post('/save').send(withParameters).expect(200);
    const stored = await findJob(withParameters.name);
    expect(stored.structured_execution.run_parameters).toEqual([
      expect.objectContaining({ name: 'date', style: 'separate', default: null, min_role: 'executor' }),
      expect.objectContaining({ name: 'delete', confirm: true, min_role: 'operator', default: false }),
    ]);
    expect(stored.saved).toBe(false);

    const withoutParameters = taskPayload(environmentId, { run_parameters: [] });
    await request(app).post('/save').send(withoutParameters).expect(200);
    const plain = await findJob(withoutParameters.name);
    expect(plain.structured_execution).not.toHaveProperty('run_parameters');

    await request(app).post('/remove').send({ _id: stored._id }).expect(200);
    await request(app).post('/remove').send({ _id: plain._id }).expect(200);
  });

  it('rejects invalid definitions with the offending parameter and refuses the Ubuntu agent target', async () => {
    const containerId = await createEnvironment('container-local');
    const collision = await request(app).post('/save')
      .send(taskPayload(containerId, { arguments: ['--date', '2026-11-15'] })).expect(422);
    expect(collision.body).toMatchObject({ code: 'INVALID_RUN_PARAMETERS', parameter: 'date' });
    expect(collision.body.message).toMatch(/fixed arguments/);

    const unsupportedType = await request(app).post('/save').send(taskPayload(containerId, {
      run_parameters: [{ name: 'secret', flag: '--secret', type: 'password', label: 'Secret' }],
    })).expect(422);
    expect(unsupportedType.body).toMatchObject({ code: 'INVALID_RUN_PARAMETERS', parameter: 'secret' });

    const agentId = await createEnvironment('ubuntu-local');
    const agent = await request(app).post('/save').send(taskPayload(agentId)).expect(422);
    expect(agent.body).toMatchObject({ code: 'RUN_PARAMETERS_UNSUPPORTED_TARGET' });
    const agentPlain = taskPayload(agentId, { run_parameters: [] });
    await request(app).post('/save').send(agentPlain).expect(200);
    await request(app).post('/remove').send({ _id: (await findJob(agentPlain.name))._id }).expect(200);
  });

  function startRun(jobId, options) {
    return new Promise((resolve) => crontab.startManualRun(jobId, { actor: 'local', requestId: crypto.randomUUID() },
      (error, result) => resolve({ error, result }), options));
  }

  it('resolves manual-run values before dispatch and audits refusals without starting a run', async () => {
    const environmentId = await createEnvironment('container-local');
    const payload = taskPayload(environmentId);
    await request(app).post('/save').send(payload).expect(200);
    const job = await findJob(payload.name);
    try {
      const invalid = await startRun(job._id, { parameters: { date: '2026-02-30' } });
      expect(invalid.error).toMatchObject({ statusCode: 422, code: 'INVALID_RUN_PARAMETERS', parameter: 'date' });
      const unknown = await startRun(job._id, { parameters: { force: true } });
      expect(unknown.error).toMatchObject({ statusCode: 422, parameter: 'force' });

      let seen;
      const refused = await startRun(job._id, {
        parameters: { date: '2026-11-15', delete: true },
        authorizeParameters(resolved) {
          seen = resolved;
          throw Object.assign(new Error('refused'), { statusCode: 403, code: 'RUN_PARAMETER_FORBIDDEN' });
        },
      });
      expect(refused.error).toMatchObject({ statusCode: 403, code: 'RUN_PARAMETER_FORBIDDEN' });
      expect(seen).toMatchObject({
        values: { date: '2026-11-15', delete: true },
        arguments: ['--verbose', '--date', '2026-11-15', '--delete'],
        active: [
          { name: 'date', confirm: false, min_role: 'executor' },
          { name: 'delete', confirm: true, min_role: 'operator' },
        ],
      });
      expect(seen.digest).toMatch(/^[0-9a-f]{64}$/);
      const rejections = crontab.searchAudit({ jobId: job._id, type: 'manual_run', status: 'rejected' }, 10);
      expect(rejections.map((event) => event.errorCode).sort())
        .toEqual(['INVALID_RUN_PARAMETERS', 'INVALID_RUN_PARAMETERS', 'RUN_PARAMETER_FORBIDDEN']);

      // Valid values reach the executor, which refuses this unvalidated environment as before.
      const dispatched = await startRun(job._id, { parameters: { date: '2026-11-15' } });
      expect(dispatched.error).toMatchObject({ statusCode: 409, code: 'ENVIRONMENT_NOT_VALIDATED' });
      expect(crontab.getExecutionPanel(job).history).toHaveLength(0);
    } finally {
      await request(app).post('/remove').send({ _id: job._id }).expect(200);
    }
  });

  it('refuses values for a task without parameters and parameters after a move to the Ubuntu agent', async () => {
    const environmentId = await createEnvironment('container-local');
    const plain = taskPayload(environmentId, { run_parameters: [] });
    await request(app).post('/save').send(plain).expect(200);
    const plainJob = await findJob(plain.name);
    const parameterised = taskPayload(environmentId);
    await request(app).post('/save').send(parameterised).expect(200);
    const parameterisedJob = await findJob(parameterised.name);
    try {
      expect((await startRun(plainJob._id, { parameters: { date: '2026-11-15' } })).error)
        .toMatchObject({ statusCode: 422, code: 'RUN_PARAMETERS_NOT_ACCEPTED' });
      expect((await startRun(plainJob._id, { parameters: {} })).error)
        .toMatchObject({ statusCode: 409, code: 'ENVIRONMENT_NOT_VALIDATED' });

      await request(app).patch(`/api/execution-environments/${environmentId}`)
        .send({ revision: 1, target_id: 'ubuntu-local' }).expect(200);
      expect((await startRun(parameterisedJob._id, { parameters: {} })).error)
        .toMatchObject({ statusCode: 409, code: 'RUN_PARAMETERS_UNSUPPORTED_TARGET' });
    } finally {
      await request(app).post('/remove').send({ _id: plainJob._id }).expect(200);
      await request(app).post('/remove').send({ _id: parameterisedJob._id }).expect(200);
    }
  });

  it('adds the run_parameters history column to an existing database and round-trips values', () => {
    const file = path.join(testDbPath, `run-parameters-migration-${crypto.randomUUID()}.db`);
    createDatabaseFile(file, []);
    const previous = new Database(file);
    previous.exec('ALTER TABLE executions DROP COLUMN run_parameters');
    previous.prepare("DELETE FROM schema_migrations WHERE version = '0004_execution_run_parameters'").run();
    previous.prepare(`INSERT INTO executions (operation_id, job_id, trigger, status, started_at, completed_at)
      VALUES ('legacy-operation', 'migration-job', 'scheduled', 'completed', 1, 2)`).run();
    previous.close();

    const datastore = new SqliteDatastore({ filename: file });
    try {
      datastore.createExecution({
        operationId: 'manual-operation', jobId: 'migration-job', trigger: 'manual', actor: 'local', status: 'completed',
        startedAt: 3, completedAt: 4, runParameters: { date: '2026-11-15', delete: true },
      });
      const history = datastore.listExecutions('migration-job', 10);
      expect(history.find((entry) => entry.operationId === 'manual-operation').runParameters)
        .toEqual({ date: '2026-11-15', delete: true });
      expect(history.find((entry) => entry.operationId === 'legacy-operation').runParameters).toBeNull();
    } finally {
      datastore.close();
    }
    const migrated = new Database(file, { readonly: true });
    try {
      expect(migrated.prepare("SELECT 1 FROM schema_migrations WHERE version = '0004_execution_run_parameters'").get()).toBeTruthy();
    } finally {
      migrated.close();
      fs.rmSync(file, { force: true });
    }
  });

  it('includes run parameters in the native scheduled-dispatch fingerprint', () => {
    const { scheduledFingerprint } = require('../lib/native-dispatch');
    const definition = {
      environment_id: crypto.randomUUID(), script_path: '/opt/etl/main.py', arguments: [], timeout_ms: 1000,
    };
    const job = {
      _id: 'fingerprint-job', schedule: '0 2 * * *', execution_mode: 'structured',
      structured_execution: validateStructuredTask(definition, 300000),
    };
    const withParameters = {
      ...job,
      structured_execution: validateStructuredTask({ ...definition, run_parameters: runParameters }, 300000),
    };
    expect(scheduledFingerprint(withParameters)).not.toBe(scheduledFingerprint(job));
  });
});

describe('Run parameters through the manual run API', () => {
  const originalUsers = process.env.BASIC_AUTH_USERS_JSON;
  const originalRoles = process.env.AUTHZ_ROLE_MAP_JSON;
  const runParameters = [
    { name: 'date', flag: '--date', type: 'date', label: 'Processing date' },
    { name: 'delete', flag: '--delete', type: 'flag', label: 'Delete existing records', confirm: true, min_role: 'operator' },
    { name: 'no_mail', flag: '--no-mail', type: 'flag', label: 'Skip email' },
  ];

  afterAll(() => {
    if (originalUsers === undefined) delete process.env.BASIC_AUTH_USERS_JSON;
    else process.env.BASIC_AUTH_USERS_JSON = originalUsers;
    if (originalRoles === undefined) delete process.env.AUTHZ_ROLE_MAP_JSON;
    else process.env.AUTHZ_ROLE_MAP_JSON = originalRoles;
  });

  async function parameterisedJob(owner) {
    const created = await request(app).post('/api/execution-environments').send({
      code: `api-params-${crypto.randomUUID().slice(0, 8)}`, name: 'API parameter runtime', runtime_type: 'python',
      target_id: 'container-local', executable_path: '/opt/etl/main-env/bin/python',
    }).expect(201);
    const structured = validateStructuredTask({
      environment_id: created.body.id, script_path: '/opt/etl/main.py', arguments: [], timeout_ms: 60000,
      run_parameters: runParameters,
    }, 300000);
    return new Promise((resolve, reject) => crontab.create_new(
      `api-params-${crypto.randomUUID().slice(0, 8)}`, undefined, '0 2 * * *', false, {}, { owner, createdBy: owner },
      (error, job) => (error ? reject(error) : resolve(job)), structured,
    ));
  }

  it('requires an exact confirmation of the active destructive parameters', async () => {
    const job = await parameterisedJob('local');
    const run = (body) => request(app).post('/runjob').send({ _id: job._id, ...body });
    try {
      const missing = await run({ parameters: { delete: true } }).expect(409);
      expect(missing.body).toMatchObject({ code: 'RUN_PARAMETER_CONFIRMATION_REQUIRED', parameters: ['delete'] });
      await run({ parameters: { no_mail: true }, confirmed: ['delete'] }).expect(409)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'RUN_PARAMETER_CONFIRMATION_REQUIRED', parameters: [] }));
      // Confirmed and valid: the request reaches the executor, which refuses the unvalidated environment.
      await run({ parameters: { date: '2026-11-15', delete: true }, confirmed: ['delete'] }).expect(409)
        .expect(({ body }) => expect(body.code).toBe('ENVIRONMENT_NOT_VALIDATED'));
      await run({ parameters: { date: 'tomorrow' } }).expect(422)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'INVALID_RUN_PARAMETERS', parameter: 'date' }));
      await run({ parameters: { delete: true }, confirmed: 'delete' }).expect(400);
      await run({ parameters: {}, confirmed: [42] }).expect(400);
    } finally {
      await request(app).post('/remove').send({ _id: job._id }).expect(200);
    }
  });

  it('keeps the URL-encoded run request for tasks without parameters', async () => {
    const job = await new Promise((resolve, reject) => crontab.create_new(
      'api-params-plain', 'echo plain', '* * * * *', false, {}, {}, (error, created) => (error ? reject(error) : resolve(created)),
    ));
    try {
      await request(app).post('/runjob').send({ _id: job._id, parameters: { date: '2026-11-15' } }).expect(422)
        .expect(({ body }) => expect(body.code).toBe('RUN_PARAMETERS_NOT_ACCEPTED'));
      const started = await request(app).post('/runjob').type('form').send({ _id: job._id }).expect(202);
      for (let attempt = 0; attempt < 100 && crontab.getManualRun(started.body.operationId)?.status === 'running'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(crontab.getManualRun(started.body.operationId).status).not.toBe('running');
    } finally {
      await request(app).post('/remove').send({ _id: job._id }).expect(200);
    }
  });

  it('serves the shared rules to the browser and renders the run form and editor', async () => {
    const script = await request(app).get('/vendor/run-parameter-rules.js').expect(200)
      .expect('Content-Type', /javascript/);
    // Objects are built inside the browser context, as the page does, so they share its prototypes.
    const browser = { window: {}, input: JSON.stringify(runParameters) };
    vm.runInNewContext(script.text, browser);
    const tokens = vm.runInNewContext(`(() => {
      const rules = window.CrontabRunParameterRules;
      const definitions = rules.validateRunParameterDefinitions(JSON.parse(input));
      return JSON.stringify(rules.resolveRunParameters(definitions, JSON.parse('{"delete":true}'), []).tokens);
    })()`, browser);
    expect(JSON.parse(tokens)).toEqual(['--delete']);

    const page = await request(app).get('/tasks').expect(200);
    for (const marker of ['vendor/run-parameter-rules.js', 'js/run-parameters.js', 'id="role-state"',
      'id="run-parameters-modal"', 'id="job-run-parameters"', 'id="job-add-run-parameter"']) {
      expect(page.text).toContain(marker);
    }
    expect(page.text).toMatch(/<script id="role-state" type="application\/json">"admin"<\/script>/);
    const { dictionaries } = require('../config/i18n');
    expect(Object.keys(dictionaries.pt).sort()).toEqual(Object.keys(dictionaries.en).sort());
  });

  it('enforces the minimum role of each active parameter for a signed-in executor', async () => {
    process.env.BASIC_AUTH_USERS_JSON = JSON.stringify({ runner: 'runner-secret' });
    process.env.AUTHZ_ROLE_MAP_JSON = JSON.stringify({ runner: 'executor' });
    const authedApp = createApp();
    const client = request.agent(authedApp);
    await client.post('/login').send({ username: 'runner', password: 'runner-secret' }).expect(302);
    const job = await parameterisedJob('runner');
    try {
      const forbidden = await client.post('/runjob').send({ _id: job._id, parameters: { delete: true }, confirmed: ['delete'] }).expect(403);
      expect(forbidden.body).toMatchObject({ code: 'RUN_PARAMETER_FORBIDDEN', parameter: 'delete' });
      await client.post('/runjob').send({ _id: job._id, parameters: { date: '2026-11-15', no_mail: true } }).expect(409)
        .expect(({ body }) => expect(body.code).toBe('ENVIRONMENT_NOT_VALIDATED'));
      const refusals = crontab.searchAudit({ jobId: job._id, type: 'manual_run', status: 'rejected' }, 10);
      expect(refusals).toEqual([expect.objectContaining({ actor: 'runner', errorCode: 'RUN_PARAMETER_FORBIDDEN' })]);
    } finally {
      await request(app).post('/remove').send({ _id: job._id }).expect(200);
    }
  });
});

afterAll(() => {
  crontab.close_db();
  fs.rmSync(testDbPath, { recursive: true, force: true });
});
