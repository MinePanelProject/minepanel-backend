# Scheduled tasks — increment A (backup foundation)

Status: code foundation behind chained default-off flags. `SERVER_BACKUP` is not
enabled in this increment; no Docker/helper execution or real backup was run.
Restart/start/stop/typed-command tasks remain deferred.

## Delivered

- Forward migration `0025`: `scheduler_runs.scheduled_backup_id` (nullable unique
  FK to `server_backups`, `ON DELETE RESTRICT`), `dispatch_permit_at`,
  `domain_deadline_at`, `backup_admitted_at`; `AWAITING_DOMAIN` state and
  outstanding/running slot indexes; reciprocal permit/state and backup-link
  CHECKs; task CHECK allows only `SERVER_CHECK`/`SERVER_BACKUP` v1 with 60/1440
  minute minima; one non-deleted backup definition panel-wide (partial unique);
  rolling-admission index.
- Typed registry keyed `(taskType,handlerVersion)` with exact empty input and
  separate cadence minima; scheduler create/preview/patch/run-now route through
  it. `SERVER_BACKUP` is rejected with `409 SchedulerTaskUnavailable` unless
  `SERVER_SCHEDULER_BACKUP_ENABLED=true` and both scheduler/filesystem roots are
  enabled. The worker never dispatches backup rows through the check handler.
- Env schema/example/Compose and additive capability
  `capabilities.servers.schedulerBackup`.
- Unit coverage for registry/version/cadence/flag chaining; migration/roles and
  API suites updated.

## Not implemented / gaps

The backup admission/permit transaction, `7332` joint handoff, PENDING backup
reservation, helper create, domain-deadline reaper, authority-loss detector,
rolling-23 h admission charge, 12 s drain, structured ambiguous health gauge and
permit/reconcile e2e are **not** present in this increment. `SERVER_BACKUP`
definitions can be created only in the enabled configuration, but no worker
dispatch path settles them; keep the feature flag off. Design §7 owner decisions,
item-8 gate evidence and all trusted real-Docker/Pi gates remain pending.

## Safety

The root scheduler ingress remains the pre-body-parser uniform 404 gate. The
backup flag alone cannot enable admission without the scheduler and filesystem
roots. No new transport, queue, command passthrough, Docker/RCON/filesystem call
or enablement claim was added.
