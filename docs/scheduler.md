# Scheduler foundation (Phase 3 item 8, Slice 1)

Status: implemented behind `SERVER_SCHEDULER_ENABLED=false`; no enablement claim.
PostgreSQL is the only queue and coordination store; there is no Redis, broker or
external worker. Slice 1 has exactly one task type, `SERVER_CHECK` v1, with empty
input. It reads the server row and authority through `ServersService` and never
calls Docker, RCON, filesystem, backup/restore or a remote service.

## Flag and routes

- `SERVER_SCHEDULER_ENABLED` is boot-only, exactly `true`/`false`, default false;
  an invalid value is false plus a static warning.
- Off: no controller registration, no planner/worker timer, and a pre-body-parser
  middleware returns uniform `404 NOT_FOUND` with `Cache-Control: no-store` for
  the whole `/api/servers/:id/schedules` subtree.
- On: `capabilities.servers.scheduler=true` on protocol-1 `/api/info`; the flag
  is deployment support, not permission or health.
- Routes under `/api/servers/:id/schedules`: create/list/detail, patch/delete,
  pause/resume, preview, run-now, run list/detail/cancel. ADMIN-only with
  DB-fresh status and visibility; no client-selected authority user.

## Time and scheduling

Fixed `INTERVAL` only, 60–10,080 whole minutes. The anchor is UTC; `timeZone` is
accepted for future presentation but is a no-op for interval phase. The first
occurrence is strictly after acceptance. The planner owns a 30 s singleton lease
with epoch fencing, renews every 10 s and uses `clock_timestamp()` after locking.
Due work gets deterministic 0–10 s jitter; an attempt may start within 5 minutes
of nominal time. Only the newest elapsed occurrence within that window becomes a
run; older occurrences collapse into one non-executing `MISSED_RANGE` summary.
Pause freezes the cursor; resume starts after the resume instant with the same
phase and never replays.

## Runs and `SERVER_CHECK`

Workers claim `QUEUED`/`RETRY_WAIT` rows with `FOR UPDATE SKIP LOCKED`, reserve
one global/one-per-server slot, and set a 30 s lease with a generation. At most
three attempts are allowed (15 s then 60 s backoff); expired leases are
reconciled to retry or terminal failure. Slice 1 has no external effect and
therefore no `AMBIGUOUS` external branch.

`SERVER_CHECK` v1 results are `SERVER_ELIGIBLE`,
`SERVER_NOT_ELIGIBLE` (`STATUS|PROVIDER|CREATING`), `SERVER_ABSENT` and
`AUTHORITY_LOST`. Eligibility is a current `RUNNING`/`STOPPED` VANILLA `1.21.1`
server under an ACTIVE ADMIN authority; absent and authority loss are
non-retryable in Slice 1.

## API safety

Mutations require strong `If-Match: "<revision>"` (`428` missing, `412` stale).
Create and run-now require an `Idempotency-Key` UUID; a same-key/same-canonical
request replays the original response, a conflict is `409`. Run-now is capped at
4 acceptances per actor/24 h and cannot change recurrence. Deleted schedules
return 404 on detail but retain run history by exact ID while the server is
visible. The global 10/min/IP throttle remains; list/detail/history use a 60/min
route override and preview authorization is read-only.

## Operations

Definition and run transitions write the central audit vocabulary and matching
system events in the same transaction; no raw input, names, tokens or commands
are logged. Terminal runs and idempotency rows are bounded for later 30 d/24 h
cleanup (cleanup is not part of Slice 1 execution paths). The planner starts after
Nest initialization, drains through `beforeApplicationShutdown` before the DB
pool closes, and Compose sets `stop_grace_period: 20s` on the backend. Disable by
setting the flag false on every participating backend and restarting; keep the
tables and evidence, and do not edit cursors to fake success. Enabling requires a
separate Pi/real-clock plan and operator approval; no Docker enable gate is
claimed here.
