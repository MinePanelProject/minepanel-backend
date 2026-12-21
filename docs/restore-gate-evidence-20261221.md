# Restore enable gate — blocked evidence (2026-12-21)

Branch `feat/restore-gate`, base `ec64ee3`. No push, no flags changed, no
enablement.

## Prerequisites confirmed

- Pi loop-backed ext4 `/srv/minepanel-quota` mounted `prjquota`; project `#42`
  soft/hard 100/200 MiB and 5,000/6,000 inodes.
- Helper image rebuilt with diagnostics: `minepanel-fs-helper@sha256:531d7358a4693ea91e5322acf965e01b995596ecf0f3624d637a89e667f5a164`.
- Pinned `itzg/minecraft-server:2026.8.2@sha256:efa878dd...1d2ce4` (VANILLA 1.21.1).
- Disposable PostgreSQL 16 and a real helper on an internal Docker network.

## Fixes applied after the first blocker

- Worker/agent failure diagnostics now read container logs before removal,
  redact UUIDs/Bearer values, log bounded stderr/stdout and surface
  `RESTORE_WORKER_EXIT_<code>`; test added in
  `restore-worker-diagnostics.spec.ts`.
- Fixed bind parsing: the old `source:dest:rw` parser took the last colon as the
  source separator, so verification always failed. Covered by the same test.
- The helper's `openat2(... RESOLVE_NO_XDEV)` rejected the intentional
  Docker bind mounts for the backup pair and stage slot. Added
  `open_beneath_with(...allow mount)` used only for the pre-provisioned restore
  pair/stage; archive paths keep `NO_XDEV`.
- Worker now mounts the quota stage root read-write (the slot subdirectory is
  opened beneath it), and the agent mounts the stage root read-only. These
  changes let the real worker reach `STAGED` and the agent reach exchange/start.

## Progress after the fixes

A real backend restore now proceeds through admission, **extract**, `STAGED`,
`prepare`, `exchange`, and `START_INTENT`; it starts the restored Vanilla
container and then fails the host boot proof:

```
WARN [RestoreExecution] restore <redacted> failed at START_INTENT: Error:
restore ended NEEDS_ROLLBACK phase NEEDS_ROLLBACK; hostVerified=false
```

The host verifier is run from the pinned helper image with `--pid=host`,
`--user 0:0`, privileged/seccomp-unconfined/SYS_PTRACE and the proof projection.
The run did not produce an accepted `boot-<restoreId>-<attempt>.json`; no
exchange rollback or happy-path boot proof assertion was reached.

## Helper-down create — resolved

Harness order was wrong: it stopped the helper and issued `create` against the
already-restored server, whose managed container/state made the request fail
before the helper-health branch. The product is correct: for a genuinely stopped
server with no managed candidate, create returns:

```text
HTTP 503
{"statusCode":503,"error":"BackupHelperUnavailable","message":"Backup helper unavailable","details":{},"requestId":"da8083e4-9ce7-4ec9-b7be-940c69a33d10"}
```

The harness now provisions a separate `STOPPED` server with no container for
this probe. Exact response headers were not captured by the harness; the status
and JSON body above are the recorded evidence.

## Current evidence

The 30-minute terminal run completed through the happy path:

```text
RUNNING/EXTRACTING -> STAGED -> START_INTENT -> BOOT_PROVED -> SUCCEEDED
host-verify code=0
restore full smoke passed (... bootProof=true)
helper-down create 503
backup smoke passed (...)
```

## Crash during EXTRACTING — verified

A backend restart during `EXTRACTING` (worker already exited and was removed
before the kill request) previously left the row stuck at
`RUNNING/EXTRACTING`. `RestoreExecutionService.onModuleInit` now fails closed on
abandoned rows: pre-exchange phases become `FAILED/FAILED`, post-exchange
phases become `NEEDS_ROLLBACK/NEEDS_ROLLBACK`, both with `RESTORE_ABORTED`
(commit `6997bfb`, focused unit test).

Real run evidence:

```text
restore transition RUNNING/EXTRACTING/1/null
CRASH kill failed ... worker ... no such container
CRASH backend restarted
restore transition FAILED/FAILED/1/RESTORE_ABORTED
CRASH EXTRACTING evidence
{"db":{"status":"FAILED","phase":"FAILED","attempts":1,"error_code":"RESTORE_ABORTED"},
 "marker":"restore-marker-original\n","workers":0}
crash EXTRACTING passed (FAILED/FAILED)
```

The live tree marker remained unchanged, no worker containers remained, and no
duplicate restore row was created. The restart no longer leaves an in-flight
row indefinitely.

## Crash after exchange — harness assertion corrected

The post-exchange crash state is correct. The `restore-marker.txt` probe was
invalid because the restore payload is the **world tree**, not the whole server
directory: `prepare` copies the live server tree to the candidate, overlays the
staged `world/`, and `exchange` swaps them. Non-world files such as the marker
remain the pre-restore live copy on both sides by design.

Evidence from the preserved run:

```text
journal: phase=EXCHANGED
 live_device=1792 live_inode=38
 candidate_device=1792 candidate_inode=239
 live_sentinel=.minepanel-restore-sentinel-aac5...
 candidate_sentinel=.minepanel-restore-sentinel-a5fa...

after crash:
 live dir ino=239  candidate dir ino=38   (exact swap)
 live world/level.dat     sha256 500c7488...  (equals staged original)
 candidate world/level.dat sha256 1a3f58d8... (old live, 14 bytes mutated)
 stage world/level.dat     sha256 500c7488...
 DB: NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RESTORE_ABORTED, workers=0
```

## Failed host proof — rollback VERIFIED

The valid proof was removed immediately after the host verifier succeeded. The
backend correctly rejected every read and reached:

```text
RUNNING/EXTRACTING -> STAGED -> EXCHANGE_INTENT -> START_INTENT
BAD_PROOF removed <proofDir>/boot-<restoreId>-1.json
NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/Error
workers=0
live world/level.dat size=1498
```

It did **not** reach `SUCCEEDED`/`BOOT_PROVED`; no duplicate worker or restore
row was observed. The earlier `401 UNAUTHORIZED` was a harness session issue: the
JWT expired during the 10-minute wait, so the harness now re-authenticates before
rollback. The authenticated rollback is accepted by the product:

```text
POST .../restores/<id>/rollback -> 202
{"restoreId":"...","status":"ROLLED_BACK"}

after:
DB ROLLED_BACK/ROLLED_BACK, error_code=null
live size=14   hash=1a3f58d8...   (old live level)
candidate size=1503 hash=0e836306... (restored tree)
workers=0
```

`error_code` for this path is now typed
`RestoreStateUnavailableError` (P2.3); it is no longer the generic literal
`Error`. This is observability only, not a rollback behavior change.

## Argus P2.1 — readiness StartedAt race fixed

`startAndFinish` now polls `inspectRestoreContainer` after `startRestoreOwned`
until Docker reports a non-zero `StartedAt` and `Pid` in `running`/`restarting`
state, bounded by `BOOT_TIMEOUT_MS`; `created`/empty/zero keeps waiting, any
exited/dead state fails closed. Readiness and host-proof checks use the resolved
authoritative value.

`sameStartTime` now canonicalizes second precision plus a 9-digit nanosecond
fraction, so distinct nanoseconds in the same millisecond are not accepted;
trailing-zero precision differences remain equal. Tests cover zero/created →
running, canonical ns, same-ms distinct ns, stale and non-equal rejection.

Focused unit 21/21; typecheck/lint/build pass.

## Argus P2.3/P2.4 — typed codes and redacted logs

All custom restore errors now set stable `name` values; `errorCode()` falls back
to `RESTORE_EXECUTION_FAILED` for an unnamed `Error`, never literal `Error`.
Focused tests assert terminal codes `RestoreStateUnavailableError`,
`RESTORE_WORKER_EXIT_17`, `RestoreOrientationUnknownError`.

Readiness WARN logs no longer include raw container tails or raw `last` logs;
they log byte/line counts only. Worker stderr capture is retained and passed
through `sanitizeRestoreContainerLog`, which now redacts UUIDs, Bearer values,
absolute host paths and `KEY=value` env values, bounded to 4 KiB. Fixture covers
path/env/UUID/Bearer removal while keeping the failure tail.

## Argus P1.1 — startup reconciliation corrected

`RestoreExecutionService.onModuleInit` now:
- classifies `ADMITTED|EXTRACTING|STAGED` as pre-exchange `FAILED`;
- inspects `EXCHANGE_INTENT` via the agent orientation receipt:
  `PREPARED` → `FAILED`, `EXCHANGED` → `NEEDS_ROLLBACK`, anything unreadable →
  `AMBIGUOUS`;
- maps `SWAPPED|START_INTENT|VERIFYING` → `NEEDS_ROLLBACK`;
- applies the result in a short transaction with `SELECT ... FOR UPDATE`, a
  conditional `UPDATE ... RETURNING`, DB `clock_timestamp()`, and audit/system
  event writes in the same transaction;
- logs only after a row actually changed.

Focused tests cover PRE/POST/unknown `EXCHANGE_INTENT`, pre-exchange,
`SWAPPED`, parallel startup double-run, audit count and row updates. Typecheck,
lint and build pass; focused spec 14/14.

## Argus P1.2 — stage binds and NO_XDEV confinement

Worker now binds only the per-restore slot
`${restoreStagePathHost}/${serverId}/${restoreId}` at
`/restore-stage/${serverId}/${restoreId}:rw`; the agent binds the same slot at
`/stage:ro`. The stage root is never mounted. `FS_EXTRACT_STAGE_ROOT` remains
`/restore-stage`; the agent treats `/stage` as the exact slot.

Archive/manifest opens keep `NO_XDEV`. `allow_final_mount` now opens the parent
with `open_beneath` (NO_XDEV, no symlinks) and only the final component with a
plain `openat` + `O_NOFOLLOW`, so the exception cannot cross a mount or symlink
above the final component. Negative tests cover parent mount crossing
(`/proc/version` with allow=true) and symlinked sibling escape.

Rust: fmt/clippy clean, 84 helper tests pass. Nest: exact-bind unit assertions,
typecheck/lint/build and focused spec pass.

## Argus P1.3 — flag gate before validation

`RestoreCreateFlagGuard` runs after the global JWT guard and before route
DTO/param validation on `POST /servers/:serverId/backups/:backupId/restore`.
When either filesystem or restore flag is off it throws the same non-disclosing
`NotFoundException` as the service; the service check remains as defence in
depth.

Focused e2e with both flags off and each flag off covers: missing
`Idempotency-Key`, malformed server/backup IDs, hidden/unknown server and backup
IDs, non-ADMIN user; all authenticated cases return `404` with no
resource/capability fields. Unauthenticated stays `401` from the global guard.
No restore row is added by any rejected admission. Status/rollback routes are
unchanged.

## Argus P1.4 — restore replay contract verified

Focused e2e covers restore admission idempotency:
- same actor/server/backup/key replay after proof removal and backup status drift
  returns `202` with the same `restoreId`; no second row;
- same key with a different backup returns `409 IdempotencyConflict`;
- two concurrent same-key requests both return `202` for one row (no `500`,
  no duplicate effect);
- same key on a different server creates an independent restore, not a
  cross-tenant replay.

No product change required; contract already held.

## Failure matrix — coverage

| Row | Evidence | State |
|---|---|---|
| Exchange failure | unit `classifies an exchange failure as EXCHANGE_INTENT` | covered |
| Boot / host-proof timeout | unit `classifies boot and host-proof timeouts after start as NEEDS_ROLLBACK`; readiness specs | covered |
| Missing/invalid archive | e2e `BackupArtifactUnavailable` 409 | covered |
| Quota/preflight | `restore-host-proof.spec.ts`; real-Pi 422 evidence | covered |
| Version mismatch | e2e `RestoreUnsupportedProfile` 409 | covered |
| Concurrent restore/start | e2e lifecycle fence + backup/restore serialization | covered |
| Cross-server IDOR | e2e restore with another server's backup -> 404 | covered |
| Failed proof -> rollback | real-Pi `NEEDS_ROLLBACK` -> 202 `ROLLED_BACK` | covered |
| Worker crash pre/post exchange | real-Pi restart evidence | covered |
| Flag off admission/status/rollback | e2e 401/404/200/404/409 | covered |
| Restore idempotency replay | e2e same key/backup pre-proof/after proof removal; different backup 409; concurrent same key one row; cross-server independent | covered |
| Stale/expired proof | host-proof unit validation | covered |

All high-risk matrix rows now have evidence.


The rejected failed-proof was never accepted or re-consumed; no duplicate row or
worker remained, and rollback ran once to `ROLLED_BACK`.

## Flag-off contract — verified

With `SERVER_FILESYSTEM_ENABLED=false` and
`SERVER_FILESYSTEM_RESTORE_ENABLED=false`, the focused PostgreSQL e2e confirms:

```text
POST restore (unauthenticated) -> 401
POST restore (ADMIN)           -> 404
GET  restore status            -> 200
GET  unknown restore status    -> 404
POST rollback (PENDING)        -> 409
```

No mutation, worker or lease is created by the rejected admission. The status
and safe rollback routes remain reachable, as designed. `backups.e2e-spec.ts`
passes 16/16. Exact response bodies were asserted only by status, not captured
separately.








