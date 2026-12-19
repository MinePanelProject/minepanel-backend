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

## Slice 2 (increment A landed; B code landed, enable gate pending)

Verified download and stopped-server restore are specified in
`plans/minepanel-phase3-d8-slice2-design-20261219.md` (five increments A–E,
44–68 h). Increment A (artifact proof and recovery) landed on `master`
`4452533` with CI `50504973185` green; increment B (download relay and audit)
landed on `e8a7408` behind the flag; its real-Docker download smoke is green in
CI `50531624038`, and pinned-image release evidence remains release-only; restore
increments C–E are not implemented. Download is
independently shippable after its own trusted gate and needs no host-quota
proof. Restore adds a per-operation networkless
`restore-agent`, a `server_restores` table (`0012`), hard ext4 project quota (or
an independently verified quota volume), one `renameat2(RENAME_EXCHANGE)` with
the old tree retained until boot proof, and `SERVER_FILESYSTEM_RESTORE_ENABLED=false`
by default. The resident helper stays `/data:ro`; no enablement is implied.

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
