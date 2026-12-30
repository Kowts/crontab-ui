'use strict';

const baseUrl = (process.env.BASE_URL || '').replace(/\/+$/, '').trim();

const routes = {
  root: '/',
  dashboard_pending: '/dashboard/pending',
  tasks_ui: '/tasks',
  calendar_ui: '/calendar',
  health: '/healthz',
  save: '/save',
  run: '/runjob',
  run_status: '/runjob/status',
  cancel_run: '/runjob/cancel',
  crontab: '/crontab',
  stop: '/stop',
  start: '/start',
  remove: '/remove',
  backup: '/backup',
  restore: '/restore',
  delete_backup: '/delete',
  restore_backup: '/restore_backup',
  export: '/export',
  test_mail_profile: '/test_mail_profile',
  import: '/import',
  import_crontab: '/import_crontab',
  logger: '/logger',
  executions: '/executions',
  cleanup_logs: '/cleanup-logs',
  audit: '/audit',
  audit_operation: '/audit/operation',
  stdout: '/stdout',
  preview_crontab: '/preview_crontab',
  installed_crontab: '/installed_crontab',
  diagnostics: '/diagnostics',
  execution_environments_ui: '/execution-environments',
  users_ui: '/users',
  users: '/api/users',
  execution_targets: '/api/execution-targets',
  execution_environments: '/api/execution-environments',
  tasks: '/api/tasks',
  database_settings: '/api/settings/database',
  database_settings_ui: '/database-settings',
  locale: '/locale',
  login: '/login',
  logout: '/logout',
};

exports.base_url = baseUrl;

exports.routes = Object.fromEntries(
  Object.entries(routes).map(([k, v]) => [k, baseUrl + v])
);

exports.relative = Object.fromEntries(
  Object.entries(routes).map(([k, v]) => [k, v.replace(/^\//, '')])
);
exports.relative.root = baseUrl;
