'use strict';

/* global document, $ */

(function() {
  var routes = JSON.parse(document.getElementById('routes-state').textContent);
  var i18n = JSON.parse(document.getElementById('i18n-state').textContent);

  function tr(key) {
    return i18n[key] || key;
  }

  function csrfToken() {
    var match = document.cookie.match(/(?:^|; )crontab_ui_csrf=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  $.ajaxSetup({ headers: { 'X-CSRF-Token': csrfToken() } });

  function values() {
    return {
      engine: document.getElementById('database-engine').value,
      sqlitePath: document.getElementById('sqlite-path').value,
      postgresHost: document.getElementById('postgres-host').value,
      postgresPort: Number(document.getElementById('postgres-port').value),
      postgresDatabase: document.getElementById('postgres-database').value,
      postgresUser: document.getElementById('postgres-user').value,
      postgresPassword: document.getElementById('postgres-password').value,
      postgresSchema: document.getElementById('postgres-schema').value,
      postgresSslMode: document.getElementById('postgres-ssl').value,
    };
  }

  function setFields() {
    var postgres = document.getElementById('database-engine').value === 'postgresql';
    document.getElementById('sqlite-fields').classList.toggle('d-none', postgres);
    document.getElementById('postgresql-fields').classList.toggle('d-none', !postgres);
  }

  function showStatus(message, type) {
    var status = document.getElementById('database-status');
    var error = document.getElementById('database-error');
    status.className = 'alert alert-' + (type || 'info');
    status.textContent = message;
    status.classList.remove('d-none');
    error.classList.add('d-none');
  }

  function showError(response) {
    var status = document.getElementById('database-status');
    var error = document.getElementById('database-error');
    var body = response && response.responseJSON ? response.responseJSON : {};
    error.textContent = body.message || tr('databaseOperationFailed');
    error.classList.remove('d-none');
    status.classList.add('d-none');
  }

  function load() {
    $.getJSON(routes.database_settings).done(function(result) {
      var active = result.active || {};
      var pending = result.pending || active;
      document.getElementById('database-engine').value = pending.engine || 'sqlite';
      document.getElementById('sqlite-path').value = pending.sqlitePath || '';
      document.getElementById('postgres-host').value = pending.postgresHost || '';
      document.getElementById('postgres-port').value = pending.postgresPort || 5432;
      document.getElementById('postgres-database').value = pending.postgresDatabase || '';
      document.getElementById('postgres-user').value = pending.postgresUser || '';
      document.getElementById('postgres-schema').value = pending.postgresSchema || 'crontab_ui';
      document.getElementById('postgres-ssl').value = pending.postgresSslMode || 'prefer';
      setFields();
      showStatus(result.restartRequired
        ? tr('databaseRestartRequired')
        : tr('databaseActiveEngine') + ': ' + (active.engine || 'sqlite'),
        result.restartRequired ? 'warning' : 'info');
    }).fail(function(response) { showError(response); });
  }

  function api(path, payload) {
    return $.ajax({
      url: routes.database_settings + path,
      method: 'POST',
      contentType: 'application/json',
      data: JSON.stringify(payload),
    });
  }

  document.getElementById('database-engine').addEventListener('change', setFields);
  document.getElementById('database-test').addEventListener('click', function() {
    api('/test', values()).done(function(result) {
      showStatus(result.ok ? tr('databaseTestSuccess') : tr('databaseTestFailed'), result.ok ? 'success' : 'danger');
    }).fail(showError);
  });
  document.getElementById('database-migrate').addEventListener('click', function() {
    api('/migrate', values()).done(function(result) {
      showStatus(result.message || tr('databaseMigrationStarted'), 'success');
    }).fail(showError);
  });
  document.getElementById('database-save').addEventListener('click', function() {
    api('/save', values()).done(function(result) {
      showStatus(result.restartRequired ? tr('databaseRestartRequired') : tr('databaseSaved'), 'warning');
      load();
    }).fail(showError);
  });

  load();
})();
