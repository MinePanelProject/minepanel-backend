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

## Crash after exchange — blocked

Backend restart at `START_INTENT` correctly maps the row to
`NEEDS_ROLLBACK/NEEDS_ROLLBACK` with `RESTORE_ABORTED` (commit `6997bfb`), but
the recoverability assertion fails: the live tree marker is still
`restore-marker-mutated` and the candidate marker is also
`restore-marker-mutated`, not the backed-up original.

Observed:

```text
restore transition RUNNING/STAGED
restore transition RUNNING/START_INTENT
CRASH backend restarted at START_INTENT
restore transition NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RESTORE_ABORTED
{"db":{"status":"NEEDS_ROLLBACK","phase":"NEEDS_ROLLBACK","attempts":1,
       "error_code":"RESTORE_ABORTED"},
 "marker":"restore-marker-mutated\n",
 "candidateMarker":"restore-marker-mutated\n",
 "workers":0,"afterExchange":true}
```

So the row state and duplicate/worker cleanup are correct, but the exact
original tree is not demonstrated as recoverable by this fixture. This needs a
product exchange/rollback investigation: either the exchange did not install the
extracted tree before `START_INTENT`, or the candidate/live path observed by the
harness is not the intended one. No fix was made for this symptom.

The happy path, helper-down 503 and pre-exchange EXTRACTING restart remain
verified. Failed-proof rollback, the remaining failure matrix and flag-off
400-vs-404 remain pending.



