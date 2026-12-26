# Backups (D-8, Slice 1)

Backups are an opt-in, ADMIN-only pilot for stopped Minecraft servers. The stock
`docker-compose.yml` does not run or reference the filesystem helper and defaults
`SERVER_FILESYSTEM_ENABLED=false`; `/api/info` advertises
`capabilities.servers.backups=false` and the backup routes return a uniform
`404`.

## Enablement contract

The enable gate is deliberately separate from deployment:

1. Trusted helper image (multi-arch digest) published by CI.
2. Trusted `trusted-lifecycle` run green, including `scripts/backup-smoke.mjs`.
3. Operator deployment-local probes and storage/UID/credential checks pass; the backup root and `/probe` must be writable by helper UID `1000`, and `/probe` must be on the data filesystem and never the data root.
4. An explicit positive `FS_BACKUP_QUOTA_BYTES` is set.
5. Only then set `SERVER_FILESYSTEM_ENABLED=true` and recreate `nestjs`.

The overlay must be passed explicitly:

```bash
docker compose -f docker-compose.yml -f docker-compose.backups.yml up -d
```

It adds an `internal: true` bridge (`FS_BACKUP_NETWORK`) joined only by
`nestjs` and `fs-helper`. The helper has no published ports, no Docker socket,
no database credentials, no Caddy/Minecraft network and no egress. Its root
filesystem is read-only, all capabilities are dropped, `no-new-privileges` is
set, it runs as `1000:1000`, and it gets CPU/RAM/PID limits.

## Mounts and trust boundary

| Mount | Mode | Purpose |
|---|---|---|
| `${MC_DATA_PATH_HOST}` → `/data` | `ro` | Minecraft world/source tree; archive reads only |
| `${FS_HELPER_PROBE_PATH_HOST}` → `/probe` | `rw` | `.minepanel-ops/probe` on the same filesystem; never game content |
| `${FS_BACKUP_PATH_HOST}` → `/backups` | `rw` | staging, markers and published archives |
| `${FS_HELPER_TOKEN_PATH_HOST}` → `/run/secrets/fs-helper-token` | `ro` | bearer token projection for helper and backend |

The helper's probe needs a writable directory on the real data filesystem to
exercise `renameat2(RENAME_EXCHANGE)`. Because `/data` is intentionally
read-only, the overlay mounts a dedicated `.minepanel-ops` source separately at
`/probe` (`FS_PROBE_ROOT`). This is not game-content access: the archive path
remains `/data` read-only and `.minepanel-ops` is in the `d8-v1` exclusion set.

`FS_HELPER_TOKEN_PATH_HOST` must be readable by backend UID `10001` and helper
UID `1000`, and not world-readable. Prefer two narrowly readable projections or
ACLs; never `chmod 777` or recursively chown live data. The two roots must be
disjoint and not nested.

## Protocol

The backend talks to the helper only over the private bridge with a bearer from
the read-only token file. No public route proxies the helper.

| Route | Purpose |
|---|---|
| `GET /healthz` | readiness + decimal data-root device/inode |
| `GET /v1/version` | protocol major |
| `GET /v1/capacity` | quota, used bytes, archive budget |
| `POST /v1/backups` | create a stopped-server archive job |
| `GET /v1/backups/:serverId/:backupId` | durable job status |
| `POST /v1/backups/:serverId/:backupId/cancel` | durable cancellation |

The helper archives only regular files and directories, rejects symlink/hardlink/
special-file/cross-mount escapes, applies the `d8-v1` exclusion policy
(`backups/`, `.minepanel-tmp/`, `session.lock`, `cache/`, `.minepanel-ops`,
RCON client config, `server.properties`, private keys/keystores and provisioned
credentials), streams `tar.gz` with a SHA-256 of the exact compressed bytes,
and writes a compact `ManifestV1` under
`v1/<serverId>/<backupId>/{archive.tar.gz,manifest.json}`. Staging and operation
markers stay under `.stage/v1` and `.ops/v1`; publication is an fsynced no-replace
same-filesystem directory rename. Final artifacts are never overwritten.

Caps: archive 10 GB, source 30 GB, 100 000 entries, 2 GiB per file, 30 minutes.
`FS_BACKUP_QUOTA_BYTES` is mandatory and identical in backend and helper; a new
backup is refused when the quota or free-space floor is exhausted. No automatic
pruning is implemented. `manifestSha256` is corruption evidence, not a
signature or proof of authenticity.

## Backend API and status

`POST /api/servers/:id/backups` requires an ADMIN, a visible STOPPED server, an
`Idempotency-Key` UUID, and the feature flag. It returns `202` with
`{backupId,status}` and a `Location`; polling `GET .../backups/:backupId`
returns the durable status. Idempotent replay returns the existing row; an
active host slot returns `429 RATE_LIMITED`; quota/free-space refusal is
`422 InsufficientResources`; helper/protocol/config failure is
`503 BackupHelperUnavailable`; Docker uncertainty is `503 DockerUnavailable` or
`503 BackupStateUnavailable`; a non-stopped server is `409 BackupServerNotStopped`.
Metadata remains readable while the helper is stopped.

Lifecycle fencing blocks start/restart/delete while a backup lease is active
with `409 BackupInProgress`; stop remains allowed. Startup reconciliation marks
in-flight rows `AMBIGUOUS` and keeps the lease. Recovery contacts the helper for
the matching job; unresolved operations stay ambiguous and are never replayed
automatically. Crash recovery does not delete published artifacts.

## Slice 2 (A–C landed; download smoke green, restore preflight only)

Verified download and stopped-server restore are specified in
`plans/minepanel-phase3-d8-slice2-design-20261219.md` (five increments A–E,
44–68 h). Increment A (artifact proof and recovery) landed on `master`
`4452533` with CI `50504973185` green; increment B (download relay and audit)
landed on `e8a7408` behind the flag; its real-Docker download smoke is green in
CI `50531624038`, and pinned-image release evidence remains release-only; restore
increments C (admission/preflight), D (isolated extraction) and E (worker/agent,
exchange and boot proof) are implemented behind the off flags; the trusted
real-Docker boot/rollback smoke remains the enable gate. Download is
independently shippable after its own trusted gate and needs no host-quota
proof. Restore adds a per-operation networkless
`restore-agent`, a `server_restores` table (`0012`), hard ext4 project quota (or
an independently verified quota volume), one `renameat2(RENAME_EXCHANGE)` with
the old tree retained until boot proof, and `SERVER_FILESYSTEM_RESTORE_ENABLED=false`
by default. The resident helper stays `/data:ro`; no enablement is implied.

## Restore preflight (increment C)

Increment C adds the durable `server_restores` admission/fence and host-proof
precheck only. `SERVER_FILESYSTEM_ENABLED=false` still closes ordinary backup
and download routes, and `SERVER_FILESYSTEM_RESTORE_ENABLED=false` additionally
closes new restore admission with a uniform `404`. `/api/info` advertises
`capabilities.servers.backupRestore=true` only when both flags are explicitly
`true`; that advertises configured API, not actor permission, a verified archive
or capacity.

The create route requires an exact `{}` body, a UUID `Idempotency-Key`, an
ACTIVE ADMIN, a visible STOPPED VANILLA server, a complete same-server backup
whose version matches, and a fresh (≤15 min) host-owned proof found under
`FS_RESTORE_HOST_PROOF_DIR`. The proof must bind the deployment/boot, exact
seven-field DB receipt, canonical absolute data/backup/stage roots with
`MC_DATA_BIND_SOURCE == MC_DATA_PATH_HOST`, the derived stage slot, exact three
mounts with device/inode identity and ro/rw modes, positive byte/inode quota
headroom, UID/GID `1000:1000` write/search and openat2/exchange probes. Invalid,
stale, traversing or mismatched proof is `422 InsufficientResources` before any
worker, lifecycle or candidate work. Admission inserts one fenced `PENDING` /
`ADMITTED` row and records the dispatch audit and restore status event; it does
not dispatch a worker or perform extraction, exchange, boot or rollback.

Both backup and restore admission read both active tables and insert under
`pg_advisory_xact_lock(7332)`. The partial singleton in `0012` is per table only;
the application enforces the cross-table invariant. Active restores block
start/restart/delete and stop with `409 RestoreInProgress`; stop remains allowed
during an active backup. Exact-op status remains readable with flags off, and
the rollback route stays reachable but fails closed (`503
RestoreStateUnavailable`) until the recovery profile and a rollback-ready phase
exist. No enablement claim is made for restore.

## Isolated extract mode (increment D)

Increment D adds a non-HTTP extract mode to the pinned helper binary, not a
restore worker, agent, exchange, boot proof, rollback or enablement. Invocation
is exactly `minepanel-fs-helper extract <serverId> <backupId> <restoreId>`; the
process must run as UID/GID `1000:1000` and reads fixed environment keys
`FS_EXTRACT_BACKUP_ROOT` (default `/backups`), `FS_EXTRACT_STAGE_ROOT` (default
`/restore-stage`), `FS_EXTRACT_ARCHIVE_SHA256`, `FS_EXTRACT_MANIFEST_SHA256`,
`FS_EXTRACT_ARCHIVE_BYTES`, `FS_EXTRACT_SOURCE_BYTES`,
`FS_EXTRACT_LARGEST_FILE_BYTES`, `FS_EXTRACT_ENTRIES`,
`FS_EXTRACT_MINECRAFT_VERSION` and optional `FS_EXTRACT_DEADLINE_SECONDS`
(1..1800, default 1800). It never loads the helper token, opens a socket or DB,
or probes Docker; it derives the pair
`<backupRoot>/v1/<serverId>/<backupId>` and the pre-provisioned slot
`<stageRoot>/<serverId>/<restoreId>` using `openat2` confinement.

The worker-equivalent container profile is fixed: only the verified pair
`:ro` and the exact quota stage slot `:rw`, `network=none`, no bearer/socket/DB,
UID/GID `1000:1000`, `cap_drop: ALL`, `no-new-privileges`, read-only rootfs,
bounded CPU/RAM/PIDs and the 30-minute deadline. This increment does not create
that container; the operator/worker wiring and per-operation agent are
increment E (see below).

The pipeline hashes the entire compressed archive and reads the bounded strict
manifest before any tar parse. Limits are 10 GB compressed, 30 GB payload,
31 GB raw decompressed stream, 100,000 logical entries, 200,000 physical
headers, 2 GiB per file, 2 KiB/64-component paths and an 8 GiB per-extension
payload cap. Pass 1 validates framing, checksum, canonical paths, duplicates,
parent conflicts, extension layout and the exact manifest counters without
writing. Pass 2 re-reads the same immutable descriptor and extracts only
`world/` entries, requires `world/level.dat`, ignores `world/datapacks`, and
discards archived modes/owners. It accepts ustar regular files/directories and
one GNU `L` long name at `././@LongLink`; it rejects GNU `K`, PAX `x`/`g`,
sparse, links, devices, FIFOs, absolute/traversal/duplicate/conflicting paths,
trailing members and all unsupported extensions. A failed pass removes only
the dedicated, identity-checked slot; the live server tree is never opened or
written.

The stage profile is fail-closed. It requires an empty pre-provisioned slot,
the same stage-root filesystem/device and inode, a non-zero ext4 project ID
read with `FS_IOC_FSGETXATTR`, byte/inode headroom for the receipt budget, and
the actual project quota to return `EDQUOT` on byte or inode exhaustion. The
On 2026-12-20 the Pi was provisioned with a disposable 2 GiB loop-backed ext4
`project,quota` volume at `/srv/minepanel-quota`, mounted `prjquota`. A real
1 MB extraction reached `STAGED`; a 20k-file archive hit byte `EDQUOT`
(`QUOTA_EXCEEDED`) and a 20k-directory archive hit inode `EDQUOT`, both with
identity-checked slot cleanup. Opening the stage slot as `O_RDONLY` is required
for `FS_IOC_FSGETXATTR`; `O_PATH` made the ioctl fail and was fixed in `a40c2d7`.
The loop volume is test-only, not production storage.

## Restore execution (increment E)

The opt-in overlay is `docker-compose.restore.yml`; it sets the restore flag,
the pinned helper digest used for both worker and agent, the canonical host
backup/stage roots, and mounts the host-owned boot-proof projection read-only
into the backend. The backend data mount stays read-only. New restore admission
is still closed unless both `SERVER_FILESYSTEM_ENABLED=true` and
`SERVER_FILESYSTEM_RESTORE_ENABLED=true`; exact-op status remains readable with
flags off, and rollback can use the narrow recovery path only when the pinned
agent image, roots and journal are present.

Each operation runs the pinned image as `extract` (worker), then as
`restore-agent <verb> <serverId> <restoreId> <attempt>` with the allowlist
`prepare`, `exchange`, `inspect`, `rollback`, `cleanup-sentinel`. Containers get
`network=none`, UID/GID `1000:1000`, `cap_drop: ALL`, `no-new-privileges`, a
read-only rootfs, bounded memory/CPU/PIDs and no bearer, DB, Docker socket or
helper network. The worker binds only the verified pair `:ro` and its exact
quota stage `:rw`; the agent binds only the data root `:rw`, the helper-owned `.ops/v1/<serverId>`
parent `:rw` (the agent creates and validates `restore/<restoreId>` at 0700), and
the exact stage `:ro` for `prepare`. Labels are
`minepanel.ops=restore:<restoreId>`, server, attempt and verb; backend recovery
checks labels, exact binds, staged exit and receipt before advancing.

The agent journal records exact live/candidate device/inode, distinct
top-level sentinels and phase/attempt. `exchange` performs exactly one
`renameat2(RENAME_EXCHANGE)` after orientation checks, fsyncs both parents and
verifies the post inode orientation; a repeated request reports the proven
post-state and never swaps again. `rollback` reverses only the expected
post-state. `cleanup-sentinel` removes only the exact live top-level sentinel;
the rollback tree keeps its own sentinel. Sentinels use only the immediate
child prefix `.minepanel-restore-sentinel-<uuid>` under the server directory;
archives exclude that top-level prefix but keep a nested basename as ordinary
data.

After exchange the backend commits `START_INTENT`, claims restore-owned start
under lifecycle lock `7332`, requires the exact captured container generation,
and proves readiness from a bounded fresh Docker log line
`Done (...)! For help, type "help"`, filtered to that `StartedAt`, plus a
host-owned one-shot boot receipt. The host verifier is
`minepanel-fs-helper host-verify <pid> <serverId> <restoreId> <attempt>
<device> <inode> <sentinel> <sentinelInode>` with
`FS_HOST_VERIFY_DATA_ROOT`, `FS_DEPLOYMENT_ID`, `FS_BOOT_ID`,
`FS_HOST_VERIFY_STARTED_AT` and `FS_HOST_PROOF_DIR`. `FS_HOST_VERIFY_STARTED_AT`
must be the exact Docker `State.StartedAt` string (including nanosecond fraction);
the helper writes it unchanged into `started_at`, and both backend inspect
producers copy `State.StartedAt` unchanged. No `date`, truncation or rounding is
permitted on this value. It pins the process with `pidfd_open`, inspects
`/proc/<pid>/root`, checks the process start time before and after, and writes
`boot-<restoreId>-<attempt>.json` atomically (temp file, fsync, rename, parent
fsync) into the root-owned proof projection. The backend requires the strict
receipt shape, exact `.minepanel-restore-sentinel-<restoreId>`, pid, device,
inode and sentinel inode, deployment/boot IDs, a bounded `checked_at` window,
the captured `StartedAt`, and recomputes the documented receipt digest. A
missing, stale, mismatched or old-generation proof leaves the operation in
`NEEDS_ROLLBACK`/`AMBIGUOUS` and retains the lease. `BOOT_PROVED` is not
committed on log proof alone.

Failure handling is phase-classified before the error leaves the service:
`ADMITTED|EXTRACTING|STAGED|EXCHANGE_INTENT` terminalizes to `FAILED` when the
pre-exchange orientation is still proven; `SWAPPED|START_INTENT|VERIFYING`
moves phase and status to `NEEDS_ROLLBACK`; only unknown journal/on-disk
orientation becomes `AMBIGUOUS`. `approveStart` uses the same catch. Worker,
prepare, exchange, start, boot, host-proof and cleanup failures keep the lease
when the result is uncertain, and no speculative retry or reverse exchange is
performed. Actor and both flags are re-read immediately before the worker, the
exchange and restore-owned start; loss leaves the durable phase untouched.

Every agent receipt is checked for its verb, status allowlist, attempt and
server/restore echo plus live/candidate inode and sentinel fields. `VERIFYING`
is entered only after `inspect` proves `EXCHANGED`; a mismatch is `AMBIGUOUS`.
Phase transitions, system events and terminal audits share one PostgreSQL
transaction; approve-start audit is written in the restore-owned start
transaction. The journal parent `.ops/v1/<serverId>` is the only agent bind and
the agent creates `restore/<restoreId>` at 0700 after validating it with
dirfd checks; Docker auto-creation is not relied on. Worker/agent containers
are stopped on deadline and removed in `finally` after their receipt is read,
and the inspected image must equal the pinned worker image.

`POST /api/servers/:serverId/restores/:restoreId/rollback` and
`.../approve-start` both require exact `{}`, a UUID idempotency key and a
fresh ADMIN; rollback accepts `NEEDS_ROLLBACK` or reconciled post-swap
`AMBIGUOUS`, while approve-start accepts only a proved not-yet-started
`SWAPPED` operation. Neither endpoint performs an automatic reverse exchange on
uncertainty; the original tree remains for offline disposition and terminal
rollback leaves the server stopped. These two routes are deliberately
non-replayable: the idempotency key is validated but not stored as a replay
record, and a completed operation returns its existing terminal/current state
(`RestoreNotRollbackReady`/`RestoreStateUnavailable`) rather than replaying a
side effect. Restore execution also requires the complete profile (pinned
worker image, host proof dir, deployment/boot identities, backup, stage and
data roots); start and recovery fail closed with `RestoreStateUnavailable`
when it is incomplete. `FS_BOOT_ID` is the operator-supplied identity compared
with the host verifier's `/proc/sys/kernel/random/boot_id`; the proof digest is
an integrity self-hash, not a MAC, with the root-owned proof directory as the
trust boundary.

## Known Slice 1 limits

- `SUCCEEDED` markers and markerless final directories are not re-stream-verified
  at startup. Their verification is an explicit enable-gate/restore item: run
  manifest/archive size, digest and pair-identity validation before any future
  restore or download. A markerless final directory remains orphan-charged until
  then; no automatic deletion or replay occurs.
- Archive headers are ustar plus tar-rs extension headers, not PAX. Long and CJK
  names are covered by round-trip tests.
- The deadline becomes a monotonic budget at job start; receipt/queue time is not
  charged.
- Quota inventory is a bounded path walk under the single-writer `flock`
  assumption on the private backup root; it is not dirfd-confined. The inode
  check is a 1024-free guard, not a proportional inode budget.
- The helper's startup store failure is a down helper (`503
  BackupHelperUnavailable`), not an HTTP `ready:false` response.

## Smoke and enable checklist

`bun run backup:smoke` is invoked by `trusted-lifecycle` after the existing
Docker lifecycle smoke. It builds the helper from the same commit, uses an
isolated scratch bridge and real filesystem bind roots, bootstraps an admin and
seeds a stopped fixture server (the local dry run currently seeds the fixture
row directly; the API path is covered by the PostgreSQL e2e), verifies the
archive and manifest SHA-256 and
the `d8-v1` exclusions independently, checks quota refusal `422`, helper-down `503` with metadata still readable,
idempotent replay, lifecycle `409` fencing, and crash recovery to `AMBIGUOUS`. It prints no token or archive contents.
The boot-barrier wait is anchored to the first healthy `/health` response plus the 20s barrier
(with a bounded 503 retry fallback, never a tight retry loop against the throttled API), and backend
stops reuse the bounded SIGTERM-grace/SIGKILL teardown helper.

Local checklist before enabling:

```bash
docker compose -f docker-compose.yml -f docker-compose.backups.yml config -q
bun run check:deployment
bun run backup:smoke   # when Docker, PostgreSQL and the pinned MC image are available
```

**Evidence (2026-12-19):** run `50490451820` at `e94a76e` finished with every
job green, including the trusted backup smoke and `publish`; pin
`ghcr.io/minepanelproject/minepanel-backend-fs-helper@sha256:30f9f0b56b7c939528c75478a34b926539573a73a2c79de5ec17f542090eb989`
(revision `e94a76e`). The trusted job tests the amd64 image built from the same
commit/Dockerfile/lockfile; the multi-arch digest published afterwards is the
artifact the overlay must pin. The flag still defaults to `false`: enablement is
the operator's explicit decision after its own probes. Keep the
flag off after a failed smoke; rollback is `SERVER_FILESYSTEM_ENABLED=false`
plus recreating only `nestjs`, preserving archives, audit rows and leases.
