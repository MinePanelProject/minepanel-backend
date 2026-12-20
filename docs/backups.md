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
increment C is admission/preflight only; D is isolated extraction; E (worker/agent,
exchange and boot proof) is not implemented. Download is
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
that container; the operator/worker wiring is increment E.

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
