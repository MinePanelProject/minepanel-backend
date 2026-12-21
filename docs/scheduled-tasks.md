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

## B core (dispatch/reconcile)

`SchedulerBackupService` implements the DB-only admission under `7332`: fresh
ADMIN/STOPPED/provider/version, file/backup/restore fences, shared local backup
check, 23 h admission check, PENDING reservation, run link and audit/events; the
separate permit transaction rechecks the run/lease/startBy and moves the domain
row to RUNNING with one permit + `AWAITING_DOMAIN` + 30 min domain deadline. One
same-process helper create is issued after the permit; reaper reconciles only the
exact linked backup (success/failure/ambiguous or domain deadline) and never
retries or releases on worker lease. The worker routes `SERVER_BACKUP` away from
`SERVER_CHECK`, and the scheduler slot covers `AWAITING_DOMAIN`.

## Gaps

The authority-loss detector, `PENDING`-without-permit seal path, >23 h edit/
run-now cooldown e2e, drain/health gauge/runbook, and many PG race/authority tests
are still absent. Helper/Docker execution has not been exercised; real-Docker/Pi
enable gates and design §7 decisions remain pending. Keep both scheduler flags
off.

## Safety

The root scheduler ingress remains the pre-body-parser uniform 404 gate. The
backup flag alone cannot enable admission without the scheduler and filesystem
roots. No new transport, queue, command passthrough, Docker/RCON/filesystem call
or enablement claim was added.
