# Restore enable gate — blocked evidence (2026-12-21)

Branch `feat/restore-gate`, base `ec64ee3`. No push, no flags changed, no
enablement.

## Prerequisites confirmed

- Pi loop-backed ext4 `/srv/minepanel-quota` mounted `prjquota`; project `#42`
  soft/hard 100/200 MiB and 5,000/6,000 inodes.
- `minepanel-fs-helper:restore-smoke` digest
  `minepanel-fs-helper@sha256:7252b6d9082cef8b6480b2c90ae66a7c0bd54f2e09b789a620799c0fbb3ef294`.
- Pinned `itzg/minecraft-server:2026.8.2@sha256:efa878dd...1d2ce4` (VANILLA 1.21.1).
- Disposable PostgreSQL 16 and a real helper on an internal Docker network.

## Passed before the blocker

- Real backup of a stopped VANILLA server: `POST /backups` -> 202, terminal
  `SUCCEEDED`; archive `world/level.dat` present, excluded top-level paths absent,
  archive/manifest SHA-256 recomputed and matched the DB.
- Download was not exercised in this run.
- `scripts/restore-agent-smoke.mjs` with the restore image passed:
  `restore-agent real Docker exchange/sentinel/rollback smoke passed`
  (prepare, exchange, old-tree retention, rollback, sentinel cleanup).

## Blocker

A real backend restore was admitted (`POST .../restore` -> 202) after generating
the exact host proof. Execution failed at the extraction phase:

```
WARN [RestoreExecution] restore <redacted> failed at EXTRACTING:
restore ended FAILED phase FAILED; detail={"status":"FAILED","phase":"FAILED","error_code":"Error","attempts":1}
```

The backend swallowed the worker failure message (empty `Error`), and the
ephemeral worker container was removed in the finally path, so the worker stderr
was not preserved. No boot proof, exchange, rollback or failure-path assertions
were reached. This is an exact blocker, not a pass.

Reproduction command shape:

```
DATABASE_URL=postgresql://...:15437/minepanel \
FS_HELPER_IMAGE=minepanel-fs-helper:restore-smoke \
FS_RESTORE_WORKER_IMAGE=minepanel-fs-helper@sha256:7252... \
MINECRAFT_IMAGE=itzg/minecraft-server:2026.8.2@sha256:efa878... \
HOST_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id) \
bun /home/okazakee/restore-full.mjs
```

Harness source was a sanitized adaptation of `scripts/backup-smoke.mjs` plus
host-proof generation and a host-verify call; it was not committed because the
gate stopped at its first real failure. No credentials or IDs are retained here.

## Why this blocks the gate

Required items 2–5 (happy path boot proof, crash/rollback fixture, failure
paths, flag-off P2) were not reached. Per the work order, the run stops here:
restore remains behind `SERVER_FILESYSTEM_RESTORE_ENABLED=false`; no enablement
claim and no completion of item 6.

## Next diagnostic

Re-run with the worker container retained (or log its stderr/stdout before
removal) and the extract receipt printed, to distinguish:
- stage project-quota/identity failure,
- archive/manifest manifest mismatch,
- unsupported archive member, or
- worker image `extract` invocation/profile failure.

Only after a real extraction receipt and boot proof should the happy, crash,
failure and flag-off items be re-attempted.
