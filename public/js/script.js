'use strict';

var crontabs = [];
var routes = {};
var i18n = {};
var trackedManualRuns = {};
var refreshDashboardPending = function() {};

function tr(key, values) {
  var text = i18n[key] || key;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, function(_match, name) {
    return values && values[name] !== undefined ? String(values[name]) : '';
  });
}

// The run parameters client is optional, so pages and tests without it keep working.
function runParametersClient() {
  return typeof CrontabRunParameters !== 'undefined' ? CrontabRunParameters : null;
}

function csrfToken() {
var match = document.cookie.match(/(?:^|; )crontab_ui_csrf=([^;]+)/);
return match ? decodeURIComponent(match[1]) : '';
}

function closeImportModal(callback) {
  var modalElement = document.getElementById('import-modal');
  if (!modalElement || !modalElement.classList.contains('show')) return callback();
  modalElement.addEventListener('hidden.bs.modal', callback, { once: true });
  getModal('import-modal').hide();
}

function initPage() {
  var jobs = document.getElementById('crontabs-state');
  var routeState = document.getElementById('routes-state');
  var env = document.getElementById('env-state');
  var i18nState = document.getElementById('i18n-state');
  if (i18nState) i18n = JSON.parse(i18nState.textContent);
  if (jobs) crontabs = JSON.parse(jobs.textContent);
  if (routeState) routes = JSON.parse(routeState.textContent);
  var roleState = document.getElementById('role-state');
  if (runParametersClient()) {
    runParametersClient().init({ tr: tr, role: roleState ? JSON.parse(roleState.textContent) : null });
    runParametersClient().bind();
  }
  if (env) {
    var environmentValue = JSON.parse(env.textContent);
    $('#env_vars').val(environmentValue);
    renderEnvironment(environmentValue);
  }

  $.ajaxSetup({ headers: { 'X-CSRF-Token': csrfToken() } });
  if (!jobs) return;

  var dashboardRefresh = document.getElementById('dashboard-refresh');
  if (dashboardRefresh) dashboardRefresh.addEventListener('click', function() { window.location.reload(); });
  var pendingPanel = document.getElementById('dashboard-pending');
  if (pendingPanel) refreshDashboardPending = initDashboardPending(pendingPanel);
  loadExecutionEnvironments();
  var executionMode = document.getElementById('job-execution-mode');
  if (executionMode) executionMode.addEventListener('change', function() { setJobExecutionMode(executionMode.value); });
  var executionEnvironment = document.getElementById('job-execution-environment');
  if (executionEnvironment) executionEnvironment.addEventListener('change', function() {
    selectedExecutionEnvironmentId = executionEnvironment.value;
    updateStructuredPreview();
  });
  ['job-script-path', 'job-working-directory', 'job-timeout'].forEach(function(id) {
    var input = document.getElementById(id);
    if (input) input.addEventListener('input', updateStructuredPreview);
  });
  var addArgumentButton = document.getElementById('job-add-argument');
  if (addArgumentButton) addArgumentButton.addEventListener('click', function() {
    var args = readStructuredArguments();
    args.push('');
    renderStructuredArguments(args);
    var inputs = document.querySelectorAll('#job-arguments input');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });
  var addDependencyButton = document.getElementById('job-add-dependency');
  if (addDependencyButton) addDependencyButton.addEventListener('click', function() {
    var dependencies = readJobDependencies();
    var available = availableDependencyJobs();
    if (!available.length) return;
    dependencies.push({ jobId: available[0]._id, condition: 'success', mode: 'before', validityMinutes: null });
    renderJobDependencies(dependencies);
  });
  crontabs.forEach(function(job) {
    if (job.lastRun && job.lastRun.status === 'running' && job.lastRun.operationId) {
      if (job.lastRun.trigger === 'manual') {
        trackManualRun(job._id, job.lastRun.operationId, job.lastRun.startedAt);
      } else {
        updateTaskRunState(job._id, job.lastRun);
      }
    }
  });
  try {
    var pendingRun = JSON.parse(sessionStorage.getItem('crontab_ui_manual_run') || 'null');
    if (pendingRun && pendingRun.jobId && pendingRun.operationId) trackManualRun(pendingRun.jobId, pendingRun.operationId);
  } catch (_error) { /* optional persistence */ }
  [].slice.call(document.querySelectorAll('[data-bs-toggle="tooltip"]')).forEach(function(el) {
    return new bootstrap.Tooltip(el);
  });
  if (document.getElementById('main_table')) {
    function updatePagingVisibility(api) {
      var pager = api.table().container().querySelector('.dt-paging');
      if (pager) pager.classList.toggle('d-none', api.page.info().pages <= 1);
    }
    var jobFilters = {};
    var taskSearchParams = new URLSearchParams(window.location.search);
    var initialTaskFilter = taskSearchParams.get('q') || '';
    var taskFilterId = taskSearchParams.get('task') || '';
    $.fn.dataTable.ext.search.push(function(settings, _data, dataIndex) {
      if (settings.nTable.id !== 'main_table') return true;
      var row = settings.aoData[dataIndex].nTr;
      if (!row) return true;
      if (taskFilterId && row.dataset.id !== taskFilterId) return false;
      if (jobFilters.result) {
        if (jobFilters.result === 'blocked') {
          if (row.dataset.dependencyState !== 'blocked' && row.dataset.lastResult !== 'blocked') return false;
        } else if (row.dataset.lastResult !== jobFilters.result) return false;
      }
      if (jobFilters.publication && row.dataset.published !== jobFilters.publication) return false;
      if (jobFilters.state) {
        var disabled = row.classList.contains('job-row-stopped');
        if ((jobFilters.state === 'disabled') !== disabled) return false;
      }
      return true;
    });
    var mainTable = $('#main_table').DataTable({
      order: [[1, 'asc']], stateSave: true, stateDuration: 0,
      columns: [{ orderable: false }, null, { visible: false }, null, { orderable: false }, { orderable: true, type: 'num' }, { orderable: true, type: 'num' }, { orderable: false }],
      stateLoadParams: function(_settings, state) {
        if (state.columns && state.columns[2]) state.columns[2].visible = false;
      },
      drawCallback: function() { updatePagingVisibility(this.api()); },
      language: {
        search: '', searchPlaceholder: tr('dataSearch'),
        lengthMenu: tr('dataPerPage'), info: tr('dataInfo'),
        infoEmpty: tr('dataInfoEmpty'), zeroRecords: tr('dataZero'), paginate: { first: '«', last: '»', next: '›', previous: '‹' }
      }
    });
    var filterReset = document.querySelector('[data-job-filter-reset]');
    function updateFilterReset() {
      if (!filterReset) return;
      var hasFilters = Object.keys(jobFilters).some(function(key) { return jobFilters[key]; });
      filterReset.hidden = !hasFilters && !taskFilterId && !mainTable.search();
    }
    var filterBar = document.querySelector('.jobs-filters');
    var tableContainer = mainTable.table().container();
    var lengthBox = tableContainer.querySelector('.dt-length');
    var searchBox = tableContainer.querySelector('.dt-search');
    if (filterBar && lengthBox && searchBox) {
      var lengthSelect = lengthBox.querySelector('select');
      var searchInput = searchBox.querySelector('input');
      if (lengthSelect && searchInput) {
        var lengthLabel = document.createElement('label');
        lengthLabel.className = 'jobs-control-label';
        lengthLabel.htmlFor = lengthSelect.id;
        lengthLabel.textContent = tr('dataPageSize');
        lengthBox.replaceChildren(lengthLabel, lengthSelect);
        lengthBox.classList.add('jobs-page-size');

        var searchLabel = document.createElement('label');
        searchLabel.className = 'jobs-control-label';
        searchLabel.htmlFor = searchInput.id;
        searchLabel.textContent = tr('dataSearch');
        searchInput.setAttribute('aria-label', tr('dataSearch'));
        searchInput.placeholder = tr('dataSearch');
        searchBox.replaceChildren(searchLabel, searchInput);
        searchBox.classList.add('jobs-search-cell');

        filterReset.classList.add('jobs-filter-reset');
        var controls = document.createElement('div');
        controls.className = 'jobs-control-bar';
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', tr('filters'));
        var tableLayout = tableContainer.querySelector('.dt-layout-table');
        tableContainer.insertBefore(controls, tableLayout || tableContainer.firstChild);
        controls.append(lengthBox, filterBar, searchBox);

        tableContainer.querySelectorAll('.dt-layout-cell, .dt-layout-row').forEach(function(layout) {
          if (!layout.children.length && !layout.textContent.trim()) layout.remove();
        });
      }
    }
    [].slice.call(document.querySelectorAll('[data-job-filter]')).forEach(function(select) {
      select.addEventListener('change', function() {
        jobFilters[select.dataset.jobFilter] = select.value;
        updateFilterReset();
        mainTable.draw();
      });
    });
    mainTable.on('search.dt', updateFilterReset);
    if (initialTaskFilter) mainTable.search(initialTaskFilter).draw();
    else updateFilterReset();
    if (filterReset) {
      filterReset.addEventListener('click', function() {
        jobFilters = {};
        taskFilterId = '';
        [].slice.call(document.querySelectorAll('[data-job-filter]')).forEach(function(select) { select.value = ''; });
        mainTable.search('').draw();
        var url = new URL(window.location.href);
        if (url.searchParams.has('q') || url.searchParams.has('task')) {
          url.searchParams.delete('q');
          url.searchParams.delete('task');
          window.history.replaceState(null, '', url.pathname + url.search + url.hash);
        }
        updateFilterReset();
      });
    }
    refreshTaskRunStates(mainTable);
  }
  var importInput = document.getElementById('import_file');
  var importForm = document.getElementById('import_form');
  var importMode = document.getElementById('import_mode');
  var importConfirm = document.getElementById('import-confirm');
  var importPreviewSummary = document.getElementById('import-preview-summary');
  function updateImportModeHint() {
    var hint = document.getElementById('import-mode-help');
    if (hint && importMode) hint.textContent = tr(importMode.value === 'replace' ? 'importReplaceHint' : 'importMergeHint');
  }
  function renderImportPreview(summary) {
    if (!importPreviewSummary) return;
    importPreviewSummary.replaceChildren();
    var values = [
      ['existingTasks', summary.existing], ['incomingTasks', summary.incoming],
      ['importAdditions', summary.added], ['importDuplicates', summary.skipped],
      ['importConflicts', summary.conflicts],
    ];
    if (summary.mode === 'replace') values.push(['importReplaced', summary.replaced]);
    values.forEach(function(item) {
      var term = document.createElement('dt');
      term.className = 'col-8';
      term.textContent = tr(item[0]);
      var value = document.createElement('dd');
      value.className = 'col-4 text-end';
      value.textContent = String(item[1]);
      importPreviewSummary.append(term, value);
    });
    if (importConfirm) importConfirm.textContent = tr(summary.mode === 'replace' ? 'importConfirmReplace' : 'importConfirmMerge');
  }
  function importRequest(preview) {
    var action = new URL(importForm.getAttribute('action'), window.location.origin);
    var payload = new FormData(importForm);
    payload.set('dryRun', preview ? 'true' : 'false');
    return fetch(action.pathname + action.search, {
      method: 'POST', body: payload,
      headers: { 'X-CSRF-Token': csrfToken() }, credentials: 'same-origin'
    }).then(function(response) {
      return response.json().catch(function() { return {}; }).then(function(body) {
        if (!response.ok) {
          var error = new Error(body.message || tr('importTitle'));
          error.operationId = body.operationId || response.headers.get('X-Request-ID');
          throw error;
        }
        return body;
      });
    });
  }
  if (importMode) {
    importMode.addEventListener('change', updateImportModeHint);
    updateImportModeHint();
  }
  if (importForm && importInput) importForm.addEventListener('submit', function(event) {
    event.preventDefault();
    if (!importInput.files.length) return;
    var submitButton = event.submitter;
    if (submitButton) submitButton.disabled = true;
    importRequest(true).then(function(summary) {
      renderImportPreview(summary);
      closeImportModal(function() { getModal('import-preview-modal').show(); });
    }).catch(function(error) {
      closeImportModal(function() { errorMessageBox(error.message, error.operationId); });
    }).finally(function() {
      if (submitButton) submitButton.disabled = false;
    });
  });
  if (importConfirm) importConfirm.addEventListener('click', function() {
    importConfirm.disabled = true;
    importRequest(false).then(function() {
      getModal('import-preview-modal').hide();
      window.location.reload();
    }).catch(function(error) {
      getModal('import-preview-modal').hide();
      errorMessageBox(error.message, error.operationId);
    }).finally(function() {
      importConfirm.disabled = false;
    });
  });
}

document.addEventListener('DOMContentLoaded', initPage);

document.addEventListener('DOMContentLoaded', function() {
  var command = document.getElementById('job-command');
  if (command) command.addEventListener('input', function() {
    job_command = command.value;
    job_string();
  });
  document.querySelectorAll('[data-schedule]').forEach(function(button) {
    button.addEventListener('click', function() {
      schedule = button.dataset.schedule;
      job_string();
    });
  });
  var setScheduleButton = document.getElementById('set-schedule');
  if (setScheduleButton) setScheduleButton.addEventListener('click', set_schedule);
  document.querySelectorAll('.schedule-part').forEach(function(input) {
    input.addEventListener('focus', function() { input.select(); });
    input.addEventListener('input', function() {
      schedule = scheduleFromFields();
      job_string();
    });
  });
  var copyButton = document.getElementById('copy-crontab');
  if (copyButton) copyButton.addEventListener('click', copyCrontab);
  var languageSelect = document.getElementById('language-select');
  if (languageSelect) languageSelect.addEventListener('change', function() {
    $.post(routes.locale, { locale: languageSelect.value }).done(function() { window.location.reload(); });
  });
  var themeToggle = document.getElementById('theme-toggle');
  if (themeToggle && window.CrontabUITheme) {
    function updateThemeToggle(theme) {
      var dark = theme === 'dark';
      var label = tr(dark ? 'switchToLightTheme' : 'switchToDarkTheme');
      themeToggle.setAttribute('aria-pressed', String(dark));
      themeToggle.setAttribute('aria-label', label);
      themeToggle.setAttribute('title', label);
      var icon = document.getElementById('theme-toggle-icon');
      if (icon) icon.className = dark ? 'bi bi-sun' : 'bi bi-moon-stars';
    }
    updateThemeToggle(window.CrontabUITheme.current());
    themeToggle.addEventListener('click', function() {
      updateThemeToggle(window.CrontabUITheme.toggle());
    });
  }
  var environmentInput = document.getElementById('env_vars');
  if (environmentInput) environmentInput.addEventListener('input', function() { renderEnvironment(environmentInput.value); });
  var mailProfile = document.getElementById('job-mail-profile');
  if (mailProfile) mailProfile.addEventListener('change', toggleAlertFields);
});

document.addEventListener('click', function(event) {
  var target = event.target.closest('[data-action]');
  if (!target) return;
  var id = target.dataset.id;
  switch (target.dataset.action) {
    case 'new-job': newJob(); break;
    case 'backup': doBackup(); break;
    case 'import-db': import_db(); break;
    case 'import-crontab': getCrontab(); break;
    case 'set-crontab': setCrontab(); break;
    case 'preview': previewCrontab(); break;
    case 'preview-intended': previewCrontab('intended'); break;
    case 'preview-installed': previewCrontab('installed'); break;
    case 'test-mail-profile': openMailProfileTest(); break;
    case 'send-mail-test': sendMailTest(target.dataset.profile); break;
    case 'toggle-environment': toggleEnvironment(); break;
    case 'run': runJob(id); break;
    case 'edit': editJob(id); break;
    case 'stop': stopJob(id); break;
    case 'start': startJob(id); break;
    case 'duplicate': duplicateJob(id); break;
    case 'delete-job': deleteJob(id); break;
    case 'cleanup-logs': cleanupTaskLogs(id); break;
    case 'executions': showExecutions(id); break;
    case 'restore-backup': restore_backup(target.dataset.db); break;
    case 'delete-backup': delete_backup(target.dataset.db); break;
  }
});

/*********** MessageBox ****************/

function getModal(id) {
  return bootstrap.Modal.getOrCreateInstance(document.getElementById(id));
}

function infoMessageBox(message, title, auditOperationId) {
  document.getElementById('info-body').textContent = message;
  document.getElementById('info-title').textContent = title;
  var auditLink = document.getElementById('info-audit-link');
  if (auditLink) {
    var auditable = typeof auditOperationId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(auditOperationId);
    auditLink.hidden = !auditable;
    if (auditable) {
      auditLink.setAttribute('href', routes.audit_operation + '?operationId=' + encodeURIComponent(auditOperationId));
    } else {
      auditLink.removeAttribute('href');
    }
  }
  getModal('info-popup').show();
}

function errorMessageBox(message, operationId) {
  var details = tr('operationFailed', { message: message || tr('error') });
  if (operationId) details += ' ' + tr('auditOperationId', { operationId: operationId });
  infoMessageBox(details, tr('error'), operationId);
}

function handleOperationFailure(response) {
  var body = response && response.responseJSON ? response.responseJSON : {};
  var operationId = body.operationId || (response && response.getResponseHeader && response.getResponseHeader('X-Request-ID'));
  errorMessageBox(body.message || (response && response.statusText) || tr('error'), operationId);
}

function messageBox(body, title, ok_text, close_text, callback) {
  var modalBody = document.getElementById('modal-body');
  if (typeof body === 'string') {
    modalBody.innerHTML = body;
  } else {
    modalBody.innerHTML = '';
    modalBody.appendChild(body);
  }
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-button').textContent = ok_text || tr('actions');
  document.getElementById('modal-close-button').textContent = close_text || tr('cancel');

  var btn = document.getElementById('modal-button');
  var newBtn = btn.cloneNode(true);
  btn.parentNode.replaceChild(newBtn, btn);
  newBtn.addEventListener('click', function() {
    getModal('popup').hide();
    if (callback) callback();
  });

  getModal('popup').show();
}


/*********** crontab actions ****************/

var schedule = '';
var job_command = '';

function deleteJob(_id) {
  messageBox('<p>' + tr('deleteTaskBody') + '</p>', tr('deleteTaskTitle'), tr('delete'), tr('cancel'), function() {
    $.post(routes.remove, {_id: _id}, function() {
      location.reload();
    }).fail(handleOperationFailure);
  });
}

function cleanupTaskLogs(_id) {
  messageBox('<p>' + tr('cleanupTaskLogsBody') + '</p>', tr('cleanupTaskLogsTitle'), tr('cleanup'), tr('cancel'), function() {
    $.post(routes.cleanup_logs, {_id: _id}, function() {
      location.reload();
    }).fail(handleOperationFailure);
  });
}

function stopJob(_id) {
  messageBox('<p>' + tr('disableScheduleBody') + '</p>', tr('disableScheduleTitle'), tr('disableSchedule'), tr('cancel'), function() {
    $.post(routes.stop, {_id: _id}, function(result) {
      updateJobStatus(result.id, result.stopped);
    }).fail(handleOperationFailure);
  });
}

function startJob(_id) {
  messageBox('<p>' + tr('enableScheduleBody') + '</p>', tr('enableScheduleTitle'), tr('enableSchedule'), tr('cancel'), function() {
    $.post(routes.start, {_id: _id}, function(result) {
      updateJobStatus(result.id, result.stopped);
    }).fail(handleOperationFailure);
  });
}

function runJob(_id) {
  var job = crontabs.find(function(item) { return item._id === _id; });
  if (job && job.dependencyState && job.dependencyState.blocked) {
    if (runParametersClient() && runParametersClient().hasRunParameters(job)) {
      openRunParameters(job, null, { force: true });
      return;
    }
    var body = document.createElement('div');
    var warning = document.createElement('p');
    warning.textContent = tr('forcedExecutionBody');
    var label = document.createElement('label');
    label.className = 'form-label';
    label.htmlFor = 'forced-execution-note';
    label.textContent = tr('forcedExecutionNote');
    var note = document.createElement('textarea');
    note.className = 'form-control';
    note.id = 'forced-execution-note';
    note.rows = 3;
    note.maxLength = 500;
    body.append(warning, label, note);
    messageBox(body, tr('forcedExecutionTitle'), tr('runForced'), tr('cancel'), function() {
      var value = note.value.trim();
      if (!value) {
        errorMessageBox(tr('forcedExecutionNote'), '');
        return;
      }
      $.ajax({
        url: routes.run,
        method: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({ _id: _id, force: true, forcedNote: value }),
      }).done(function(result) {
        trackManualRun(_id, result.operationId);
      }).fail(handleOperationFailure);
    });
    return;
  }
  if (runParametersClient() && runParametersClient().hasRunParameters(job)) {
    openRunParameters(job);
    return;
  }
  messageBox('<p>' + tr('runTaskBody') + '</p>', tr('runTaskTitle'), tr('run'), tr('cancel'), function() {
    $.post(routes.run, {_id: _id}, function(result) {
      trackManualRun(_id, result.operationId);
    }).fail(handleOperationFailure);
  });
}

function openRunParameters(job, initialValues, forceOptions) {
  var environmentId = job.structured_execution && job.structured_execution.environment_id;
  runParametersClient().openRunForm(job, {
    environment: executionEnvironments.find(function(item) { return item.id === environmentId; }) || null,
    initialValues: initialValues,
    runUrl: routes.run,
    force: forceOptions && forceOptions.force,
    onStarted: function(operationId) { trackManualRun(job._id, operationId); },
  });
}

function updateJobStatus(_id, stopped) {
  crontabs.forEach(function(job) { if (job._id === _id) job.stopped = stopped; });
  var row = document.querySelector('[data-job-row][data-id="' + _id + '"]');
  if (!row) return;
  row.classList.toggle('job-row-stopped', stopped);
  var button = row.querySelector('[data-toggle-job]');
  if (!button) return;
  button.dataset.action = stopped ? 'start' : 'stop';
  var label = stopped ? tr('enableSchedule') : tr('disableSchedule');
  button.setAttribute('title', label);
  button.setAttribute('aria-label', label);
  button.classList.toggle('btn-schedule-enable', stopped);
  button.classList.toggle('btn-schedule-disable', !stopped);
  setButtonIconAndLabel(button, stopped ? 'bi-power' : 'bi-stop-fill', label, stopped ? tr('enable') : tr('pause'));
  updateScheduleStateBadge(row, stopped);
  if ($.fn.dataTable.isDataTable('#main_table')) $('#main_table').DataTable().draw(false);
}

function setButtonIconAndLabel(button, iconClass, label, actionLabel) {
  var icon = document.createElement('i');
  icon.className = 'bi ' + iconClass;
  icon.setAttribute('aria-hidden', 'true');
  var hiddenLabel = document.createElement('span');
  hiddenLabel.className = 'visually-hidden';
  hiddenLabel.textContent = label;
  if (actionLabel) {
    var visibleLabel = document.createElement('span');
    visibleLabel.className = 'action-label';
    visibleLabel.textContent = actionLabel;
    button.replaceChildren(icon, visibleLabel, hiddenLabel);
    return;
  }
  button.replaceChildren(icon, hiddenLabel);
}

function updateScheduleStateBadge(row, stopped) {
  var badge = row.querySelector('[data-job-schedule-state]');
  if (!stopped) {
    if (badge) badge.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'job-state job-state-stopped';
    badge.dataset.jobScheduleState = '';
    var meta = row.querySelector('.job-meta');
    if (!meta) return;
    meta.prepend(badge);
  }
  badge.replaceChildren();
  var icon = document.createElement('i');
  icon.className = 'bi bi-stop-circle-fill';
  icon.setAttribute('aria-hidden', 'true');
  badge.append(icon, document.createTextNode(tr('disabled')));
}

// Retry-After is either delay-seconds or an HTTP-date (RFC 9110).
function retryAfterDelayMs(value, now) {
  var text = String(value || '').trim();
  if (/^\d+$/.test(text)) return Math.max(1000, Number(text) * 1000);
  var date = Date.parse(text);
  if (Number.isFinite(date)) return Math.max(1000, date - (now === undefined ? Date.now() : now));
  return 30000;
}

function initDashboardPending(panel) {
  var content = panel.querySelector('[data-pending-content]');
  var error = panel.querySelector('[data-pending-error]');
  var page = Number(panel.dataset.page);
  var previousHtml;
  var timer;
  var loading = false;
  var queued = false;
  var retryAt = 0;
  var refreshInterval = 15000;

  function schedule(delay) {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(refresh, delay);
  }

  function refresh() {
    if (document.hidden) return;
    if (loading) {
      queued = true;
      return;
    }
    if (retryAt > Date.now()) {
      schedule(retryAt - Date.now());
      return;
    }
    clearTimeout(timer);
    loading = true;
    var requestedPage = page;
    $.ajax({
      url: routes.dashboard_pending,
      data: { pendingPage: requestedPage },
      dataType: 'json',
      timeout: 10000,
    }).done(function(result) {
      if (requestedPage !== page) return;
      retryAt = 0;
      error.hidden = true;
      page = result.page;
      panel.dataset.page = String(page);
      var focused = content.contains(document.activeElement) ? document.activeElement : null;
      var replaced = result.html !== previousHtml;
      if (replaced) {
        content.innerHTML = result.html;
        previousHtml = result.html;
      }
      result.jobs.forEach(function(job) {
        var existing = crontabs.find(function(item) { return item._id === job._id; });
        if (existing) {
          if (existing.lastRun && trackedManualRuns[existing.lastRun.operationId]) job.lastRun = existing.lastRun;
          Object.assign(existing, job);
        } else {
          crontabs.push(job);
        }
        updateTaskRunButton(job._id, job.lastRun);
      });
      if (replaced && focused) {
        var match = Array.from(content.querySelectorAll('[data-pending-focus], [data-cancel-run-job]')).find(function(element) {
          return focused.dataset.pendingFocus ? element.dataset.pendingFocus === focused.dataset.pendingFocus
            : focused.dataset.cancelRunJob && element.dataset.cancelRunJob === focused.dataset.cancelRunJob;
        });
        (match && !match.disabled ? match : panel).focus({ preventScroll: true });
      }
    }).fail(function(response) {
      if (response.status === 429) {
        retryAt = Date.now() + retryAfterDelayMs(response.getResponseHeader('Retry-After'));
      }
      error.textContent = tr('dashboardPendingRefreshFailed');
      error.hidden = false;
    }).always(function() {
      loading = false;
      if (queued) {
        queued = false;
        refresh();
      } else {
        schedule(Math.max(refreshInterval, retryAt - Date.now()));
      }
    });
  }

  panel.addEventListener('click', function(event) {
    var link = event.target.closest('[data-pending-page]');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    page = Number(link.dataset.pendingPage);
    refresh();
  });
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) clearTimeout(timer);
    else refresh();
  });
  schedule(refreshInterval);
  return refresh;
}

function lastResultForStatus(status) {
  if (status === 'completed') return 'success';
  if (status === 'running' || status === 'pending') return 'running';
  if (status === 'blocked') return 'blocked';
  return status ? 'error' : 'never';
}

function updateTaskRunState(jobId, run) {
  var job = crontabs.find(function(item) { return item._id === jobId; });
  if (job) job.lastRun = run || null;
  updateTaskRunButton(jobId, run);
  var row = document.querySelector('[data-job-row][data-id="' + jobId + '"]');
  if (!row) return;
  row.dataset.lastResult = lastResultForStatus(run && run.status);
  var lastRunCell = row.cells && row.cells[5];
  if (lastRunCell) {
    if (run && Number.isFinite(Number(run.startedAt))) {
      var startedAt = new Date(Number(run.startedAt));
      var time = document.createElement('time');
      time.dateTime = startedAt.toISOString();
      time.title = startedAt.toLocaleString();
      time.textContent = startedAt.toLocaleString();
      lastRunCell.dataset.order = String(Number(run.startedAt));
      lastRunCell.replaceChildren(time);
    } else {
      var never = document.createElement('span');
      never.className = 'text-muted';
      never.textContent = tr('never');
      lastRunCell.dataset.order = '0';
      lastRunCell.replaceChildren(never);
    }
  }
}

function refreshTaskRunStates(mainTable) {
  var refresh = function() {
    if (document.hidden) {
      setTimeout(refresh, 15000);
      return;
    }
    $.get(routes.tasks).done(function(result) {
      (result.items || []).forEach(function(item) {
        updateTaskRunState(item.id, item.last_run);
        if (item.last_run && item.last_run.status === 'running'
          && item.last_run.trigger === 'manual' && item.last_run.operationId) {
          trackManualRun(item.id, item.last_run.operationId, item.last_run.startedAt);
        }
        var row = document.querySelector('[data-job-row][data-id="' + item.id + '"]');
        if (!row) return;
        row.dataset.published = item.saved ? 'published' : 'local';
        row.dataset.dependencyState = item.dependency_blocked ? 'blocked' : 'ready';
        row.classList.toggle('job-row-stopped', Boolean(item.stopped));
      });
      mainTable.rows().invalidate('dom').draw(false);
    }).always(function() {
      setTimeout(refresh, 15000);
    });
  };
  setTimeout(refresh, 15000);
}

function updateTaskRunButton(jobId, run) {
  var button = document.querySelector('[data-action="run"][data-id="' + jobId + '"]');
  if (!button) return;
  var active = run && (run.status === 'running' || run.status === 'pending');
  var cancelButton = button.parentNode
    && button.parentNode.querySelector('[data-cancel-run-job="' + jobId + '"]');
  if (active) {
    button.dataset.activeOperation = run.operationId || '';
    button.disabled = true;
    button.setAttribute('aria-label', tr('run'));
    button.innerHTML = '<span class="spinner-border spinner-border-sm" aria-hidden="true"></span><span class="visually-hidden">' + tr('run') + '</span>';
    if (run.trigger !== 'manual') {
      if (cancelButton) cancelButton.remove();
      return;
    }
    if (cancelButton && cancelButton.dataset.operationId === run.operationId) return;
    if (cancelButton) cancelButton.remove();
    cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'btn btn-sm btn-outline-danger ms-1';
    cancelButton.dataset.cancelRunJob = jobId;
    cancelButton.dataset.operationId = run.operationId;
    cancelButton.title = tr('stopExecution');
    cancelButton.setAttribute('aria-label', tr('stopExecution'));
    cancelButton.innerHTML = '<i class="bi bi-stop-fill" aria-hidden="true"></i><span class="visually-hidden">' + tr('cancel') + '</span>';
    cancelButton.addEventListener('click', function() {
      cancelButton.disabled = true;
      $.post(routes.cancel_run, { operationId: run.operationId }).fail(function(response) {
        cancelButton.disabled = false;
        handleOperationFailure(response);
      });
    });
    button.after(cancelButton);
    return;
  }
  if (!button.dataset.activeOperation) return;
  delete button.dataset.activeOperation;
  button.disabled = false;
  button.setAttribute('title', tr('runNow'));
  button.setAttribute('aria-label', tr('runNow'));
  setButtonIconAndLabel(button, 'bi-play-fill', tr('runNow'), tr('run'));
  if (cancelButton) cancelButton.remove();
}

function trackManualRun(jobId, operationId, startedAt) {
  if (trackedManualRuns[operationId]) return;
  trackedManualRuns[operationId] = true;
  updateTaskRunState(jobId, {
    operationId: operationId, jobId: jobId, trigger: 'manual',
    status: 'running', startedAt: startedAt || Date.now(),
  });
  refreshDashboardPending();
  if ($.fn && $.fn.dataTable && $.fn.dataTable.isDataTable('#main_table')) $('#main_table').DataTable().draw(false);
  try { sessionStorage.setItem('crontab_ui_manual_run', JSON.stringify({ jobId: jobId, operationId: operationId })); } catch (_error) { /* optional persistence */ }
  // Long runs back off so a single tab stays well inside the global request quota.
  var pollDelayMs = 1500;
  var waitingForVisibility = false;
  var scheduleNextPoll = function(delayMs) {
    setTimeout(function() {
      if (document.hidden) {
        if (waitingForVisibility) return;
        waitingForVisibility = true;
        var resume = function() {
          if (document.hidden) return;
          document.removeEventListener('visibilitychange', resume);
          waitingForVisibility = false;
          poll();
        };
        document.addEventListener('visibilitychange', resume);
        return;
      }
      poll();
    }, delayMs);
  };
  var poll = function() {
    $.get(routes.run_status, { operationId: operationId }).done(function(run) {
      run.trigger = run.trigger || 'manual';
      if (run.status === 'running') {
        scheduleNextPoll(pollDelayMs);
        pollDelayMs = Math.min(Math.round(pollDelayMs * 1.5), 15000);
        return;
      }
      updateTaskRunState(jobId, run);
      if ($.fn && $.fn.dataTable && $.fn.dataTable.isDataTable('#main_table')) $('#main_table').DataTable().draw(false);
      delete trackedManualRuns[operationId];
      refreshDashboardPending();
      try { sessionStorage.removeItem('crontab_ui_manual_run'); } catch (_error) { /* optional persistence */ }
      var messageKey = run.status === 'completed' ? 'runSuccess'
        : run.status === 'cancelled' ? 'runStopped'
          : run.status === 'interrupted' ? 'runInterrupted' : 'runFailed';
      var message = tr(messageKey, {
        taskName: run.jobName || jobId,
        auditOperationId: tr('auditOperationId', { operationId: operationId }),
      });
      infoMessageBox(message, run.status === 'completed' || run.status === 'cancelled' ? tr('runComplete') : tr('error'), operationId);
    }).fail(function(response) {
      if (response && response.status === 429) {
        scheduleNextPoll(retryAfterDelayMs(response.getResponseHeader && response.getResponseHeader('Retry-After')));
        return;
      }
      delete trackedManualRuns[operationId];
      updateTaskRunButton(jobId, null);
      if (response && response.status === 404) {
        // A execução manual já foi podada (retenção de 24h / máximo 10 concluídas)
        // e não existe mais no datastore. Limpa o estado pendente silenciosamente
        // em vez de apresentar um confuso "Execution not found" ao iniciar sessão.
        // O histórico mantém-se disponível no painel de execuções.
        try { sessionStorage.removeItem('crontab_ui_manual_run'); } catch (_error) { /* optional persistence */ }
        return;
      }
      handleOperationFailure(response);
    });
  };
  poll();
}

function setCrontab() {
  messageBox('<p>' + tr('publishBody') + '</p>', tr('publishTitle'), tr('publishToCrontab'), tr('cancel'), function() {
    $.post(routes.crontab, { env_vars: $('#env_vars').val() }, function() {
      infoMessageBox(tr('publishSuccess'), tr('publicationComplete'));
      location.reload();
    }).fail(handleOperationFailure);
  });
}

function getCrontab() {
  messageBox(
    '<p>' + tr('getBody') + '</p>', tr('getTitle'), tr('import'), tr('cancel'), function() {
    $.post(routes.import_crontab, {}, function() {
        infoMessageBox(tr('importSuccess'), tr('importComplete'));
        location.reload();
      }).fail(handleOperationFailure);
    });
}

function availableDependencyJobs() {
  return crontabs.filter(function(job) { return job._id !== editingJobId; });
}

function readJobDependencies() {
  var rows = document.querySelectorAll('#job-dependencies [data-dependency-row]');
  return Array.prototype.map.call(rows, function(row) {
    return {
      jobId: row.querySelector('[data-dependency-job]').value,
      condition: row.querySelector('[data-dependency-condition]').value,
      mode: row.querySelector('[data-dependency-mode]').value,
      validityMinutes: row.querySelector('[data-dependency-validity]').value
        ? parseInt(row.querySelector('[data-dependency-validity]').value, 10) : null,
    };
  }).filter(function(dependency) { return dependency.jobId; });
}

function renderJobDependencies(dependencies) {
  var container = document.getElementById('job-dependencies');
  if (!container) return;
  container.replaceChildren();
  var available = availableDependencyJobs();
  if (!available.length) {
    var empty = document.createElement('p');
    empty.className = 'text-muted mb-0';
    empty.textContent = tr('dependencyNoTasks');
    container.appendChild(empty);
    return;
  }
  (dependencies || []).forEach(function(dependency, index) {
    var row = document.createElement('div');
    row.className = 'dependency-row';
    row.dataset.dependencyRow = String(index);
    var jobSelect = document.createElement('select');
    jobSelect.className = 'form-select';
    jobSelect.dataset.dependencyJob = '';
    jobSelect.setAttribute('aria-label', tr('dependencyTask'));
    available.forEach(function(job) {
      var option = document.createElement('option');
      option.value = job._id;
      option.textContent = job.name || job._id;
      jobSelect.appendChild(option);
    });
    jobSelect.value = dependency.jobId;
    var condition = document.createElement('select');
    condition.className = 'form-select';
    condition.dataset.dependencyCondition = '';
    [
      ['success', tr('dependencyConditionSuccess')],
      ['error', tr('dependencyConditionError')],
      ['any', tr('dependencyConditionAny')],
    ].forEach(function(optionData) {
      var option = document.createElement('option');
      option.value = optionData[0];
      option.textContent = optionData[1];
      condition.appendChild(option);
    });
    condition.value = dependency.condition || 'success';
    var mode = document.createElement('select');
    mode.className = 'form-select';
    mode.dataset.dependencyMode = '';
    [
      ['after', tr('dependencyModeAfter')],
      ['before', tr('dependencyModeBefore')],
    ].forEach(function(optionData) {
      var option = document.createElement('option');
      option.value = optionData[0];
      option.textContent = optionData[1];
      mode.appendChild(option);
    });
    mode.value = dependency.mode || 'before';
    var validity = document.createElement('input');
    validity.type = 'number';
    validity.className = 'form-control';
    validity.min = '1';
    validity.max = '10080';
    validity.step = '1';
    validity.dataset.dependencyValidity = '';
    validity.placeholder = tr('dependencyValidityAny');
    validity.value = dependency.validityMinutes || '';
    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-outline-danger dependency-remove';
    remove.title = tr('dependencyRemove');
    remove.setAttribute('aria-label', tr('dependencyRemove'));
    remove.innerHTML = '<i class="bi bi-x-lg" aria-hidden="true"></i>';
    remove.addEventListener('click', function() {
      var current = readJobDependencies();
      current.splice(index, 1);
      renderJobDependencies(current);
    });
    row.append(jobSelect, condition, mode, validity, remove);
    container.appendChild(row);
  });
}

function editJob(_id) {
  editingJobId = _id;
  var job = null;
  crontabs.forEach(function(crontab) {
    if (crontab._id === _id) job = crontab;
  });

  if (job) {
    document.getElementById('job-title').textContent = tr('edit') + ' ' + tr('tasks').toLowerCase().replace(/s$/, '');
    getModal('job').show();
    $('#job-name').val(job.name);
    $('#job-process-code').val(job.process_code || '');
    $('#job-command').val(job.command || '');
    if (job.schedule.indexOf('@') !== 0) {
      var components = job.schedule.split(' ');
      $('#job-minute').val(components[0]);
      $('#job-hour').val(components[1]);
      $('#job-day').val(components[2]);
      $('#job-month').val(components[3]);
      $('#job-week').val(components[4]);
    }
    schedule = job.schedule;
    job_command = job.command || '';
    $('#job-mail-profile').val(job.mailing && job.mailing.profileId ? job.mailing.profileId : '');
    $('#job-mail-policy').val(job.mailing && job.mailing.policy ? job.mailing.policy : 'onFailure');
    fillAlertFields(job.mailing || {});
    renderJobDependencies(Array.isArray(job.dependencies) ? job.dependencies : []);
    $('#job-execution-mode').val(job.execution_mode === 'structured' ? 'structured' : 'command');
    setJobExecutionMode(job.execution_mode === 'structured' ? 'structured' : 'command');
    fillStructuredExecution(job.structured_execution || {});
    if (job.logging && job.logging !== 'false')
      $('#job-logging').prop('checked', true);
    job_string();
  }

  var saveBtn = document.getElementById('job-save');
  var newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);
  newSaveBtn.addEventListener('click', function() {
    if (!schedule) schedule = '* * * * *';
    var name = $('#job-name').val();
    var mailing = mailingFromForm();
    var logging = $('#job-logging').prop('checked');
    saveTask({ name: name, process_code: $('#job-process-code').val().trim() || null, command: collapsedCommand(), schedule: schedule, _id: _id, logging: logging, mailing: mailing, dependencies: readJobDependencies() });
  });
}

var executionEnvironments = [];
var selectedExecutionEnvironmentId = '';
var editingJobId = null;

function loadExecutionEnvironments() {
  if (!routes.execution_environments) return;
  $.getJSON(routes.execution_environments, { limit: 100 }).done(function(result) {
    executionEnvironments = result.items || [];
    var select = document.getElementById('job-execution-environment');
    if (!select) return;
    var selectedId = selectedExecutionEnvironmentId || select.value;
    select.replaceChildren();
    var empty = document.createElement('option');
    empty.value = '';
    empty.textContent = tr('structuredNoEnvironments');
    select.appendChild(empty);
    executionEnvironments.forEach(function(environment) {
      var option = document.createElement('option');
      option.value = environment.id;
      var targetLabel = tr({ 'container-local': 'targetContainer', 'native-local': 'targetNative', 'ubuntu-local': 'targetUbuntu' }[environment.target_id] || 'executionTarget');
      option.textContent = environment.name + ' · ' + environment.runtime_type + ' · ' + targetLabel
        + ' · ' + tr('status' + environment.validation_status.charAt(0).toUpperCase() + environment.validation_status.slice(1));
      select.appendChild(option);
    });
    select.value = selectedId;
    selectedExecutionEnvironmentId = select.value;
    updateStructuredPreview();
  });
}

function setJobExecutionMode(mode) {
  var structured = mode === 'structured';
  $('#job-legacy-execution').toggleClass('d-none', structured);
  $('#job-structured-execution').toggleClass('d-none', !structured);
  $('#job-command').prop('required', !structured);
  $('#job-script-path').prop('required', structured);
  $('#job-execution-environment').prop('required', structured);
  if (structured) updateStructuredPreview();
}

function readStructuredArguments() {
  return Array.prototype.map.call(document.querySelectorAll('#job-arguments input'), function(input) { return input.value; });
}

function renderStructuredArguments(args) {
  var container = document.getElementById('job-arguments');
  if (!container) return;
  container.replaceChildren();
  args.forEach(function(argument, index) {
    var row = document.createElement('div');
    row.className = 'structured-argument-row';
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-control font-monospace';
    input.value = argument;
    input.setAttribute('aria-label', tr('argumentPlaceholder') + ' ' + (index + 1));
    input.placeholder = tr('argumentPlaceholder');
    input.addEventListener('input', updateStructuredPreview);
    row.appendChild(input);
    [
      ['bi-arrow-up', tr('moveArgumentUp'), -1],
      ['bi-arrow-down', tr('moveArgumentDown'), 1],
      ['bi-x-lg', tr('removeArgument'), 0],
    ].forEach(function(action) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-outline-secondary structured-argument-action';
      button.setAttribute('aria-label', action[1]);
      button.title = action[1];
      var icon = document.createElement('i');
      icon.className = 'bi ' + action[0];
      icon.setAttribute('aria-hidden', 'true');
      button.appendChild(icon);
      button.addEventListener('click', function() {
        var current = readStructuredArguments();
        if (action[2] === 0) current.splice(index, 1);
        else {
          var target = index + action[2];
          if (target < 0 || target >= current.length) return;
          var moved = current.splice(index, 1)[0];
          current.splice(target, 0, moved);
        }
        renderStructuredArguments(current);
        updateStructuredPreview();
      });
      row.appendChild(button);
    });
    container.appendChild(row);
  });
  updateStructuredPreview();
}

function fillStructuredExecution(execution) {
  selectedExecutionEnvironmentId = execution.environment_id || '';
  $('#job-execution-environment').val(execution.environment_id || '');
  $('#job-script-path').val(execution.script_path || '');
  $('#job-working-directory').val(execution.working_directory || '');
  $('#job-timeout').val(execution.timeout_ms === undefined ? 300000 : execution.timeout_ms);
  renderStructuredArguments(Array.isArray(execution.arguments) ? execution.arguments : []);
  if (runParametersClient()) runParametersClient().fillEditor(execution.run_parameters || []);
  updateStructuredPreview();
}

// The server gives the same advice when the run fails (config/structured-tasks.js).
function scriptPathHasArguments(value) {
  return typeof value === 'string' && /\.[A-Za-z0-9]+\s+\S|\s[-/]/.test(value);
}

// A space before or after a value is hard to see and is passed on as part of it: " /var/backups"
// is a relative path. It may be intended, so it is pointed out and not removed.
function fieldsWithOuterSpace(script, workingDirectory, args) {
  var fields = [[tr('scriptPath'), script], [tr('workingDirectory'), workingDirectory]]
    .concat(args.map(function(argument, index) { return [tr('argumentNumber', { number: index + 1 }), argument]; }));
  return fields.filter(function(field) { return field[1] && field[1] !== field[1].trim(); })
    .map(function(field) { return field[0]; });
}

function updateStructuredPreview() {
  var output = document.getElementById('job-structured-preview');
  if (!output) return;
  var environmentId = $('#job-execution-environment').val();
  var environment = executionEnvironments.find(function(item) { return item.id === environmentId; });
  var script = $('#job-script-path').val();
  var args = readStructuredArguments();
  var scriptWarning = document.getElementById('job-script-path-warning');
  if (scriptWarning) scriptWarning.textContent = scriptPathHasArguments(script) ? tr('scriptPathArgumentsWarning') : '';
  var spaceWarning = document.getElementById('job-outer-space-warning');
  if (spaceWarning) {
    var spacedFields = fieldsWithOuterSpace(script, $('#job-working-directory').val(), args);
    spaceWarning.textContent = spacedFields.length ? tr('outerSpaceWarning', { fields: spacedFields.join(', ') }) : '';
  }
  output.textContent = JSON.stringify(environment ? [environment.executable_path, script].concat(args) : [script].concat(args), null, 2);
  if (runParametersClient()) runParametersClient().setEditorTarget(environment ? environment.target_id : null);
  var warning = document.getElementById('job-environment-warning');
  if (!warning) return;
  if (!environment) {
    warning.textContent = executionEnvironments.length ? '' : tr('structuredNoEnvironments');
    return;
  }
  var status = environment.enabled ? tr('status' + environment.validation_status.charAt(0).toUpperCase() + environment.validation_status.slice(1)) : tr('environmentDisabled');
  var warnings = [];
  if (!environment.enabled || environment.validation_status !== 'valid') {
    warnings.push(tr('taskEnvironmentWarning').replace('{status}', status));
  }
  if (environment.target_id === 'native-local') warnings.push(tr('nativeExecutionTrustWarning'));
  warning.textContent = warnings.join(' ');
}

function saveTask(payload, mode) {
  var processCodeInput = document.getElementById('job-process-code');
  var processCode = typeof payload.process_code === 'string' ? payload.process_code.trim() : '';
  if (!processCode) {
    if (processCodeInput) {
      processCodeInput.classList.add('is-invalid');
      processCodeInput.focus();
    }
    errorMessageBox(tr('processCodeRequired'), '');
    return;
  }
  if (processCodeInput) processCodeInput.classList.remove('is-invalid');
  payload.process_code = processCode;
  if ((mode || $('#job-execution-mode').val()) === 'structured') {
    if (!payload.structured_execution) {
      if (runParametersClient() && !runParametersClient().checkEditor()) return;
      payload.structured_execution = {
        environment_id: $('#job-execution-environment').val(),
        script_path: $('#job-script-path').val(),
        working_directory: $('#job-working-directory').val() || null,
        arguments: readStructuredArguments(),
        timeout_ms: Number($('#job-timeout').val()),
        environment_variables: {},
      };
      if (runParametersClient()) payload.structured_execution.run_parameters = runParametersClient().readEditor();
    }
    payload.execution_mode = 'structured';
    delete payload.command;
    $.ajax({
      url: routes.save,
      method: 'POST',
      contentType: 'application/json',
      data: JSON.stringify(payload),
    }).done(function() { location.reload(); }).fail(handleOperationFailure);
    return;
  }
  payload.execution_mode = 'command';
  $.post(routes.save, payload, function() { location.reload(); }).fail(handleOperationFailure);
}

// The alert threshold and cooldown only apply to a task that has a profile to alert through.
// Values that fall outside the range the server accepts are dropped rather than sent, so a
// half-typed number cannot make the whole save fail.
function mailingFromForm() {
  var profileId = $('#job-mail-profile').val();
  if (!profileId) return {};
  var mailing = { profileId: profileId, policy: $('#job-mail-policy').val() };
  var after = parseInt($('#job-alert-after').val(), 10);
  var cooldown = parseInt($('#job-alert-cooldown').val(), 10);
  if (!isNaN(after) && after >= 1 && after <= 100) mailing.alertAfterFailures = after;
  if (!isNaN(cooldown) && cooldown >= 0 && cooldown <= 10080) mailing.alertCooldownMinutes = cooldown;
  return mailing;
}

function fillAlertFields(mailing) {
  $('#job-alert-after').val(mailing && mailing.alertAfterFailures ? mailing.alertAfterFailures : 1);
  $('#job-alert-cooldown').val(mailing && mailing.alertCooldownMinutes !== undefined ? mailing.alertCooldownMinutes : 60);
  toggleAlertFields();
}

function toggleAlertFields() {
  var hasProfile = Boolean($('#job-mail-profile').val());
  $('#job-alert-threshold-fields').toggleClass('d-none', !hasProfile);
  $('#job-alert-help').toggleClass('d-none', !hasProfile);
}

function newJob() {
  editingJobId = null;
  schedule = '';
  job_command = '';
  $('#job-execution-mode').val('command');
  setJobExecutionMode('command');
  fillStructuredExecution({});
  $('#job-minute').val('*');
  $('#job-hour').val('*');
  $('#job-day').val('*');
  $('#job-month').val('*');
  $('#job-week').val('*');

  document.getElementById('job-title').textContent = tr('newTask');
  getModal('job').show();
  $('#job-name').val('');
  $('#job-process-code').val('');
  $('#job-command').val('');
  $('#job-logging').prop('checked', false);
  $('#job-mail-profile').val('');
  $('#job-mail-policy').val('onFailure');
  fillAlertFields({});
  renderJobDependencies([]);
  job_string();

  var saveBtn = document.getElementById('job-save');
  var newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);
  newSaveBtn.addEventListener('click', function() {
    if (!schedule) schedule = '* * * * *';
    var name = $('#job-name').val();
    var mailing = mailingFromForm();
    var logging = $('#job-logging').prop('checked');
    saveTask({name: name, process_code: $('#job-process-code').val().trim() || null, command: collapsedCommand(), schedule: schedule, _id: -1, logging: logging, mailing: mailing, dependencies: readJobDependencies()});
  });
}

function duplicateJob(_id) {
  var job = null;
  crontabs.forEach(function(crontab) {
    if (crontab._id === _id) job = crontab;
  });
  if (!job) return;

  var name = job.name ? job.name + ' (copy)' : '';
  var logging = (job.logging && job.logging !== 'false') ? job.logging : 'false';
  var mailing = job.mailing || {};
  newJob();
  $('#job-name').val(name);
  $('#job-process-code').val('');
  $('#job-logging').prop('checked', logging);
  $('#job-mail-profile').val(mailing.profileId || '');
  $('#job-mail-policy').val(mailing.policy || 'onFailure');
  fillAlertFields(mailing);
  schedule = job.schedule;
  job_command = job.command || '';
  if (job.schedule.indexOf('@') !== 0) {
    var components = job.schedule.split(' ');
    $('#job-minute').val(components[0]);
    $('#job-hour').val(components[1]);
    $('#job-day').val(components[2]);
    $('#job-month').val(components[3]);
    $('#job-week').val(components[4]);
  }
  $('#job-execution-mode').val(job.execution_mode === 'structured' ? 'structured' : 'command');
  setJobExecutionMode(job.execution_mode === 'structured' ? 'structured' : 'command');
  fillStructuredExecution(job.structured_execution || {});
  renderJobDependencies(Array.isArray(job.dependencies) ? job.dependencies.map(function(dependency) {
    return JSON.parse(JSON.stringify(dependency));
  }) : []);
  job_string();
}

function openMailProfileTest() {
  var status = document.getElementById('mail-profile-status');
  if (status) status.textContent = '';
  getModal('mail-profile-modal').show();
}

function sendMailTest(profileId) {
  var status = document.getElementById('mail-profile-status');
  var row = document.querySelector('[data-mail-profile="' + profileId + '"]');
  var button = row ? row.querySelector('[data-action="send-mail-test"]') : null;
  var buttons = document.querySelectorAll('#mail-profile-list [data-action="send-mail-test"]');
  if (status) status.textContent = tr('testMailProfileSending');
  if (button) button.disabled = true;
  for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
  $.post(routes.test_mail_profile, { profileId: profileId }, function() {
    if (status) status.textContent = tr('testMailProfileSent');
  }).fail(function(response) {
    var category = response && response.responseJSON ? response.responseJSON.category : null;
    var message = tr('testMailProfileError_' + (category || 'unavailable'));
    if (response && response.status === 429) message = tr('testMailProfileError_throttled');
    if (status) status.textContent = tr('testMailProfileFailed') + ' ' + message + ' ' + tr('mailProfileDetail');
  }).always(function() {
    if (button) button.disabled = false;
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = false;
  });
}

function executionsCell(value) {
  var cell = document.createElement('td');
  cell.textContent = value;
  return cell;
}

function formatDuration(milliseconds) {
  if (typeof milliseconds !== 'number' || !isFinite(milliseconds)) return '—';
  if (milliseconds < 1000) return milliseconds + ' ms';
  if (milliseconds < 60000) return (milliseconds / 1000).toFixed(1) + ' s';
  return Math.floor(milliseconds / 60000) + 'm ' + Math.round((milliseconds % 60000) / 1000) + 's';
}

function executionStatusLabel(run) {
  if (run.status === 'running' || run.status === 'pending') return tr('filterRunning');
  if (run.status === 'blocked') return tr('blockedStatus');
  if (run.terminationReason) return tr('terminated_' + run.terminationReason);
  return run.status === 'completed' ? tr('succeeded') : tr('failed');
}

function renderExecutions(panel) {
  if ($.fn.dataTable.isDataTable('#executions-table')) {
    $('#executions-table').DataTable().destroy();
  }
  var summary = document.getElementById('executions-summary');
  summary.textContent = '';
  var rows = [
    [tr('processCode'), panel.processCode || tr('none')],
    [tr('lastRun'), panel.lastRun ? new Date(
      panel.lastRun.completedAt === undefined ? panel.lastRun.startedAt : panel.lastRun.completedAt,
    ).toLocaleString() : tr('never')],
    [tr('lastRunResult'), panel.lastRun ? executionStatusLabel(panel.lastRun) : tr('never')],
    [tr('lastSuccess'), panel.lastSuccess ? new Date(panel.lastSuccess.completedAt).toLocaleString() : tr('never')],
    [tr('nextRun'), panel.stopped ? tr('schedulePaused') : (panel.nextRun ? new Date(panel.nextRun).toLocaleString() : tr('unavailable'))],
    [tr('consecutiveFailures'), String(panel.consecutiveFailures)],
    [tr('lastAlertSent'), panel.alert ? new Date(panel.alert.lastAlertAt).toLocaleString() : tr('never')]
  ];
  rows.forEach(function(entry) {
    var term = document.createElement('dt');
    term.className = 'col-6 col-sm-5';
    term.textContent = entry[0];
    var value = document.createElement('dd');
    value.className = 'col-6 col-sm-5 text-end';
    value.textContent = entry[1];
    summary.appendChild(term);
    summary.appendChild(value);
  });

  var body = document.getElementById('executions-body');
  body.textContent = '';
  panel.history.forEach(function(run) {
    var row = document.createElement('tr');
    if (run.status === 'blocked') row.className = 'table-warning';
    else if (run.status !== 'completed') row.className = 'table-danger';
    var trigger = run.trigger === 'manual' ? tr('manual') : (run.trigger === 'dependency' ? tr('dependencyOrigin') : tr('scheduled'));
    if (run.processCode) trigger = '[' + run.processCode + '] ' + trigger;
    if (run.actor) trigger += ' (' + run.actor + ')';
    if (run.dependencyOrigin === 'forced') trigger += ' · ' + tr('forcedOrigin');
    if (run.dependencySourceJobId) {
      var source = crontabs.find(function(job) { return job._id === run.dependencySourceJobId; });
      if (source) trigger = tr('dependencyStartedAfter', { name: source.name || source._id });
    }
    row.appendChild(executionsCell(new Date(run.completedAt).toLocaleString()));
    row.appendChild(executionsCell(trigger));
    var statusCell = executionsCell(executionStatusLabel(run));
    if (run.status === 'blocked' && run.dependencyReason) {
      var source = crontabs.find(function(job) { return job._id === run.dependencyReason.dependencyId; });
      var name = source ? (source.name || source._id) : (run.dependencyReason.dependencyName || run.dependencyReason.dependencyId);
      statusCell.textContent = tr('dependencyHistoryReason', {
        name: name,
        reason: run.dependencyReason.message || run.dependencyReason.code,
      });
    }
    if (run.forcedNote) statusCell.title = run.forcedNote;
    row.appendChild(statusCell);
    row.appendChild(executionsCell(formatDuration(run.durationMs)));
    row.appendChild(executionsCell(run.exitCode === null || run.exitCode === undefined ? (run.signal || '—') : String(run.exitCode)));
    var runtime = run.runtime;
    row.appendChild(executionsCell(runtime && typeof runtime.timeoutMs === 'number'
      ? (runtime.timeoutMs === 0 ? tr('noTimeout') : formatDuration(runtime.timeoutMs)) : tr('unavailable')));
    var runnerCell = executionsCell(runtime
      ? runtime.version + ' @ ' + runtime.hostname + ' (PID ' + runtime.pid + ') ' + runtime.codeHash.slice(0, 12)
      : tr('unavailable'));
    if (runtime) runnerCell.title = 'SHA-256: ' + runtime.codeHash;
    row.appendChild(runParametersCell(panel, run));
    row.appendChild(runnerCell);
    body.appendChild(row);
  });
  document.getElementById('executions-empty').hidden = panel.history.length > 0;
  document.getElementById('executions-content').classList.remove('d-none');
  if (panel.history.length > 0) {
    $('#executions-table').DataTable({
      pageLength: 5,
      lengthMenu: [5, 10, 25, 50],
      searching: false,
      ordering: false,
      autoWidth: false,
      language: {
        lengthMenu: tr('dataPerPage'),
        info: tr('executionPageInfo'),
        infoEmpty: tr('executionsEmpty'),
        emptyTable: tr('executionsEmpty'),
        paginate: { first: '\u00ab', last: '\u00bb', next: '\u203a', previous: '\u2039' }
      },
      drawCallback: function() {
        var api = this.api();
        var pager = api.table().container().querySelector('.dt-paging');
        if (pager) pager.classList.toggle('d-none', api.page.info().pages <= 1);
      }
    });
  }
}

// Active parameter values of a manual run, with a shortcut to run the task again with them.
function runParametersCell(panel, run) {
  var cell = document.createElement('td');
  var job = crontabs.find(function(item) { return item._id === panel.jobId; });
  var definitions = job && job.structured_execution ? job.structured_execution.run_parameters : null;
  var formatted = runParametersClient() && run.runParameters
    ? runParametersClient().formatValues(definitions, run.runParameters) : '';
  if (!formatted) {
    cell.textContent = '—';
    return cell;
  }
  var code = document.createElement('code');
  code.textContent = formatted;
  cell.appendChild(code);
  if (runParametersClient().hasRunParameters(job) && !job.stopped && job.permissions && job.permissions.execute) {
    var repeat = document.createElement('button');
    repeat.type = 'button';
    repeat.className = 'btn btn-sm btn-outline-secondary ms-2';
    repeat.title = tr('runParametersRepeat');
    repeat.setAttribute('aria-label', tr('runParametersRepeat'));
    var icon = document.createElement('i');
    icon.className = 'bi bi-arrow-repeat';
    icon.setAttribute('aria-hidden', 'true');
    repeat.appendChild(icon);
    repeat.addEventListener('click', function() {
      getModal('executions-modal').hide();
      openRunParameters(job, run.runParameters);
    });
    cell.appendChild(repeat);
  }
  return cell;
}

function showExecutions(jobId) {
  var loading = document.getElementById('executions-loading');
  var failure = document.getElementById('executions-error');
  var content = document.getElementById('executions-content');
  content.classList.add('d-none');
  failure.classList.add('d-none');
  failure.textContent = '';
  loading.classList.remove('d-none');
  getModal('executions-modal').show();
  $.get(routes.executions, { id: jobId }, function(panel) {
    loading.classList.add('d-none');
    document.getElementById('executions-task-name').textContent = panel.processCode
      ? '[' + panel.processCode + '] ' + panel.name
      : panel.name;
    renderExecutions(panel);
  }).fail(function() {
    loading.classList.add('d-none');
    failure.textContent = tr('executionsUnavailable');
    failure.classList.remove('d-none');
  });
}

function doBackup() {
  messageBox(
    '<div class="backup-notice"><strong>' + tr('backupNoticeTitle') + '</strong>' + tr('backupNotice') + '</div><ul class="backup-list"><li>' + tr('backupDoesNotChange') + '</li><li>' + tr('backupRestoreHint') + '</li></ul>',
    tr('createBackup'), tr('createBackup'), tr('cancel'), function() {
    $.post(routes.backup, {}, function() {
      location.reload();
    }).fail(handleOperationFailure);
  });
}

function delete_backup(db_name) {
  messageBox('<p>' + tr('deleteBackupBody') + '</p>', tr('deleteBackupTitle'), tr('delete'), tr('cancel'), function() {
    $.post(routes.delete_backup, { db: db_name }, function() {
      location = routes.root;
    }).fail(handleOperationFailure);
  });
}

function restore_backup(db_name) {
  messageBox('<p>' + tr('restoreBackupBody') + '</p>', tr('restoreBackupTitle'), tr('restoreBackup'), tr('cancel'), function() {
    $.post(routes.restore_backup, { db: db_name }, function() {
      location = routes.root;
    }).fail(handleOperationFailure);
  });
}

function import_db() {
  getModal('import-modal').show();
}


function collapsedCommand() {
  return job_command.split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean).join('; ');
}

function job_string() {
  var expression = schedule || scheduleFromFields();
  var preview = document.getElementById('job-string');
  if (preview) preview.textContent = expression || '* * * * *';
  updateScheduleDescription(expression);
  return expression;
}

function scheduleFromFields() {
  return [
    $('#job-minute').val(),
    $('#job-hour').val(),
    $('#job-day').val(),
    $('#job-month').val(),
    $('#job-week').val()
  ].map(function(part) { return String(part || '').trim() || '*'; }).join(' ');
}

function updateScheduleDescription(value) {
  var description = document.getElementById('job-schedule-description');
  if (description) description.textContent = describeSchedule(value);
}

function describeSchedule(value) {
  if (!window.cronstrue) {
    return tr('cronLoadFailure');
  }
  try {
    return window.cronstrue.toString(value, {
      locale: i18n.scheduledTasks === 'Tarefas agendadas' ? 'pt_PT' : 'en',
      use24HourTimeFormat: true,
      verbose: true,
      throwExceptionOnParseError: true
    });
  } catch (error) {
    return cronDescriptionError(error);
  }
}

function cronDescriptionError(error) {
  var technicalMessage = String(error);
  var messages = [
    [/minutes part/i, tr('cronMinuteInvalid')],
    [/hours part/i, tr('cronHourInvalid')],
    [/DOM part/i, tr('cronDayInvalid')],
    [/month part/i, tr('cronMonthInvalid')],
    [/DOW part/i, tr('cronWeekInvalid')]
  ];
  for (var index = 0; index < messages.length; index += 1) {
    if (messages[index][0].test(technicalMessage)) return messages[index][1];
  }
  return tr('cronInvalid');
}

function toggleEnvironment() {
  var editor = document.getElementById('environment-editor');
  var display = document.getElementById('environment-display');
  var toggle = document.getElementById('environment-toggle');
  if (!editor || !display) return;
  var editing = editor.classList.contains('d-none');
  editor.classList.toggle('d-none', !editing);
  display.parentElement.classList.toggle('d-none', editing);
  if (toggle) toggle.textContent = editing ? tr('done') : tr('edit');
}

function renderEnvironment(value) {
  var display = document.getElementById('environment-display');
  if (display) display.textContent = String(value || '').trim() || tr('environmentEmpty');
}

function set_schedule() {
  schedule = scheduleFromFields();
  job_string();
}

var crontabPreviewRequestId = 0;

function previewCrontab(source) {
  source = source === 'intended' ? 'intended' : 'installed';
  var requestId = ++crontabPreviewRequestId;
  var content = document.getElementById('preview-crontab-content');
  var status = document.getElementById('preview-crontab-status');
  var copy = document.getElementById('copy-crontab');
  ['intended', 'installed'].forEach(function(view) {
    var tab = document.getElementById('crontab-tab-' + view);
    tab.setAttribute('aria-selected', String(view === source));
    tab.classList.toggle('active', view === source);
  });
  content.textContent = '';
  status.textContent = tr('loading');
  copy.disabled = true;
  getModal('preview-crontab-modal').show();
  $.get(source === 'installed' ? routes.installed_crontab : routes.preview_crontab, function(data) {
    if (requestId !== crontabPreviewRequestId) return;
    content.textContent = (source === 'installed' ? data.content : data) || tr('emptyCrontab');
    status.textContent = source === 'intended' ? tr('intendedSchedule')
      : (data.confirmed ? tr('installedSchedule') : tr('reloadUnconfirmed'));
    copy.disabled = false;
  }).fail(function() {
    if (requestId !== crontabPreviewRequestId) return;
    status.textContent = tr('crontabUnavailable');
  });
}

function copyCrontab() {
  var text = document.getElementById('preview-crontab-content').textContent;
  navigator.clipboard.writeText(text).then(function() {
    var btn = document.querySelector('#preview-crontab-modal .btn-outline-secondary');
    btn.innerHTML = '<i class="bi bi-check2"></i> Copiado';
    setTimeout(function() {
      btn.innerHTML = '<i class="bi bi-clipboard"></i> Copiar';
    }, 2000);
  });
}
