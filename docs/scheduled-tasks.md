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

## C safety core

The reaper scans active definitions under the control lock and suspends/bumps
revision on lost creator/authority, cancelling only QUEUED/RETRY_WAIT runs with
audit/events; admitted PENDING/AWAITING work is untouched. A bounded seal path
moves PENDING-without-permit backups to `FAILED: BACKUP_NOT_DISPATCHED` and the
run to `SKIPPED` under `7332`, so a late worker cannot take a permit. Admission
also checks the shared host backup/restore singleton and DB-clock timestamps;
the permit uses DB clock. Drain stops new permits and bounds the planner wait to
12 s. `/api/health` reports DB and Docker only; scheduler/backup state is not
coupled into it. Ambiguous backups are surfaced by the `scheduler.backup.ambiguous`
ERROR log and the runbook operator documented below.

## Ambiguity runbook

Operator: the on-call panel/backup owner. Any `scheduler.backup.ambiguous` ERROR
log, audit evidence or ambiguous scheduler run means the backup may have run. Do not retry, delete archives, or force-unlock; inspect the
exact linked backup/scheduler run, helper store/marker and D-8 evidence, retain
the slot and evidence, and escalate to the design §7 owner. Only a proven exact
operation may be settled; a new job is never created.

## E review fixes

Effective backup admission now gates planner materialization, worker claim,
`execute` before any read, and both admit and permit. `permit` takes the ordered
control→definition→run→7332→domain locks and fresh-checks both principals,
definition revision/state, flags, worker/generation, lease/`startBy`, target
STOPPED/provider/version/container, and file/backup/restore fences. Failures are
classified before intent as retry/skip with stable reasons; only post-permit/send
unknown is `AMBIGUOUS`, with structured run/reason logging plus transactional
audit/events. Preflight requires VANILLA 1.21.1, helper health and D-8 source-root
identity. Seal filters expired leases and emits audit/events; the linked backup
is unique; health returns `-1` instead of fail-open zero. The PG suite now has 14
tests, including flag-off dispatch, unsupported provider, wrong source, unique
link, concurrent permit, seal, lease/deadline, reconcile, cooldown, shared slot,
authority and drain/permit refusal.

## F review fixes

`markAmbiguous` now CASes the run first and only touches the linked backup when
PENDING/RUNNING, so terminal receipts are never overwritten. The permit cut-off
adds creator authority, task/version, exact backup container/version identity,
any-host backup slots and restore checks. Reconcile uses DB clock/order; a refused
permit seals PENDING/RUNNING promptly; `send` checks DB deadline. The PG suite
now has 17 tests, including terminal-evidence race, container-identity and
creator-loss permit refusals.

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

## Migrations
- Migration `0031`: replaces `scheduler_definitions_time_zone_check` with the IANA form (`America/Argentina/Buenos_Aires`, `Etc/GMT+5`). `DROP/ADD CONSTRAINT` briefly takes `ACCESS EXCLUSIVE` on `scheduler_definitions`; apply in low traffic or behind the enable gate. No data rewrite; grants and roles are unaffected.

## Pre-intent transient retries

Pre-effect transient unavailability (`BACKUP_PREFLIGHT_UNAVAILABLE`,
`BACKUP_ADMISSION_UNAVAILABLE`, `BACKUP_PERMIT_UNAVAILABLE`) is retried on the
same run at most three claims total with 15 s then 60 s plus deterministic
0-5 s jitter, only when the next start fits `startBy`; otherwise the run is
skipped/failed with evidence. Permanent, quota, state and authority refusals are
never retried, and the domain `execute` call is never made twice. The
`scheduler_backup_ambiguous_unresolved` gauge is logged on transition, boot and
reconcile; flags remain default off and enable gates unchanged.
