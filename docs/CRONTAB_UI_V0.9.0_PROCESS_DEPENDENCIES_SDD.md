# Crontab UI v0.9.0 - Process dependencies

## Purpose

Allow a saved task to start only after one or more other task executions satisfy a
configured result condition. Dependencies are local to the Crontab UI database, apply
to Executor-managed tasks, and are never written into the exported configuration.

## Data model

Each task stores `dependencies` as a JSON array:

```json
[
  {
    "jobId": "uuid",
    "condition": "success",
    "mode": "before",
    "validityMinutes": null
  }
]
```

- `condition`: `success`, `error`, or `any`
- `mode`: `after` starts automatically after a prerequisite ends; `before` checks at start time
- `validityMinutes`: `null` uses the "after the dependent task's last execution" rule; otherwise it limits the prerequisite result to the configured window

Cycles, duplicate prerequisite IDs, unknown task IDs, invalid conditions, invalid modes,
and validity values outside 1–10080 minutes are rejected.

Migration `0005_process_dependencies` adds dependency origin, reason, source task ID,
and forced-execution note columns to execution history. Existing databases remain
compatible.

## Evaluation

An eligible result is the latest terminal execution for the prerequisite, excluding
`blocked` attempts. Empty validity compares the prerequisite completion time with the
dependent task's latest actual execution start. A configured validity window considers
only terminal prerequisite results completed within that window.

All prerequisites must be satisfied. An unmet prerequisite creates a `blocked`
execution, sends the task email alert when configured, and reevaluates dependent tasks.
Blocked state propagates recursively.

## Trigger modes

- `before`: no automatic start; the condition is checked before every manual or scheduled start.
- `after`: a terminal prerequisite reevaluates the dependent task and starts it automatically when every dependency is satisfied.

Scheduled, dependency-triggered, manual, and forced executions remain distinguishable
in execution history.

## Forced execution

Manual execution of a blocked task exposes **Run anyway**. A non-empty note of 1–500
characters is required and is stored in the execution history. A forced execution
bypasses dependency evaluation for that run and uses its real terminal result when
reevaluating downstream tasks.

## Exports and imports

Database configuration export removes `dependencies` from every job document. Task
backups and imports remain compatible: a backup or database containing dependencies
can restore or import them when the dependency IDs and graph remain valid.

## Validation

The implementation requires focused tests for:

- duplicate and cyclic dependency rejection;
- success, error, and any-result evaluation;
- validity windows;
- blocked manual and scheduled runs;
- forced runs;
- after-mode chaining;
- downstream propagation;
- configuration export sanitization;
- EN/PT i18n key parity.
