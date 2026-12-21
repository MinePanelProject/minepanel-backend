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

## Why this still blocks the gate

Items 2–5 (happy-path boot proof, crash/rollback fixture, failure paths, flag-off
P2) remain unproven. Restore stays behind
`SERVER_FILESYSTEM_RESTORE_ENABLED=false`; no enablement claim.

## Next diagnostic

Capture the host-verifier stdout/stderr and the generated boot proof before
cleanup, and compare `started_at`, pid, device/inode and boot id with the
backend's expected receipt. Then re-run the happy/crash/failure/flag-off matrix.
