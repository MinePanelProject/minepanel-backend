# Filesystem writes and file manager — increments A+B1+B2

Status: **IMPLEMENTED (A+B1+B2), flags off; not CLOSED.** Create-only routes and
the `files-v1` helper are implemented behind default-off flags. Item 10 routes,
host kernel project-quota enforcement, deployment and C/D real-Docker/Pi gates
remain open; no enable gate is passed. Accepted design:
`plans/minepanel-phase3-filesystem-file-manager-design-20261221.md`.

## Boundary and flags

Increment A supplies `server_file_enrollment` (singleton, one pilot server,
nullable approved proof fields `helper_epoch`, `workspace_device`,
`workspace_inode` from migration `0028`) and `server_file_operations` (one active
operation per server; no payload/path/raw error persisted; historical server IDs
without cascading FK). Operator-only `FileEnrollmentService.enroll` validates the
strict epoch/device/inode proof shapes, persists them, and under advisory lock
`7332` refuses active backup/restore; retirement refuses active file operations.
Server deletion is refused while enrollment or an active operation exists.
Lifecycle claims are blocked by active file leases.

All flags are boot-only exact `true`/`false`; invalid values disable with a static
warning. `SERVER_FILESYSTEM_WRITES_ENABLED` requires `SERVER_FILESYSTEM_ENABLED`;
`SERVER_FILE_MANAGER_ENABLED` requires effective writes. Item-7 write/operation
surfaces exist only when writes are effectively enabled. `/api/info` advertises
only effective surfaces; protocol stays 1. No flag is enabled in this tree.

## Ingress

The ingress runs before Nest's body parser. With writes off, the complete
`/api/servers/:id/files` subtree (case/percent/duplicate-slash aliases, method
override headers) returns a bodyless `Cache-Control: no-store` 404; method-override
rejection stays bodyless 400. With writes on and manager off, only
`PUT .../content` (when `If-Match` is absent) and `GET .../operations/:id`
(including `OPTIONS` preflight for those paths) pass; everything else is 404.
Enabled responses carry `Cache-Control: no-store, private`. Item-10 routes are
not implemented.

## Helper (`fs-helper files`, profile `files-v1`)

Separate mode (`fs-helper files` or `FS_HELPER_MODE=files`), uid/gid 1000:1000,
canonical workspace owned by 1000:1000, pre-provisioned lock inode, process-wide
`flock`, strict startup reconciliation of workspace entries and journals (no
symlinks/hardlinks/FIFOs/devices; unknown or mismatched journal id/epoch/workspace
binding fails closed and keeps evidence). Configuration is via
`FS_FILES_QUOTA_BYTES` (64 MiB), `FS_FILES_QUOTA_INODES` (256),
`FS_FILES_RESERVE_BYTES` (8 MiB), `FS_FILES_RESERVE_INODES` (32); invalid
canonical values refuse files-mode startup.

Routes (bearer auth, epoch where required):
- `GET /v1/files/capabilities` returns profile, epoch, workspace device/inode and
  `probes: { nodev }` derived from the held workspace fd (`fstat`/`fstatvfs`).
- `GET /v1/files/capacity` returns strict bounded JSON `{version:1, quotaBytes,
  usedBytes, quotaInodes, usedInodes, activeFiles, reserveBytes, reserveInodes}`;
  counters come from confined `openat2` traversal over the workspace including
  `.minepanel-tmp`; symlinks/unknown entries/over-cap entries fail closed with
  `500 CAPACITY_UNAVAILABLE` (never approximate).
- `POST /v1/files/ops` reserves one CREATE intent keyed by canonical UUID
  `operationId` (idempotent for identical intent, conflicts otherwise).
- `PUT /v1/files/ops/:id/payload` streams with 64 KiB slices, 4 MiB hard cap,
  5 s idle / 30 s total limits, required octet-stream media, no Content-Encoding,
  exact declared length and epoch header. Control JSON routes cap the actual
  received body at 4 KiB regardless of framing with a 5 s body timer (>4096 →
  413, stalled/incomplete → 400).
- `POST .../commit` opens payload via `O_PATH|O_NOFOLLOW` + fstat checks (regular,
  nlink 1, owner 1000:1000, size) then reopens non-blocking with dev/ino/size/type
  comparison; FIFO/non-regular payloads fail fast. It verifies size/digest,
  validates generation UUID in `user.minepanel.version`, writes an opaque strong
  ETag `"v1.<64 hex>"` (SHA-256 of domain-separated workspace device+inode,
  filename, generation UUID and content digest), journals `PUBLISH_INTENT`,
  publishes with `renameat2(RENAME_NOREPLACE)`, fsyncs and writes terminal
  `COMMITTED`. `TARGET_EXISTS` maps to 412 `TARGET_EXISTS`; post-rename
  fsync/journal failures become `AMBIGUOUS` and retain the slot. `GET ...` and
  `POST .../seal` require epoch; seal clears only the matching active operation,
  refuses while streaming, and refuses `PUBLISH_INTENT`/`AMBIGUOUS`. A deadline
  never releases evidence; terminal journals are retained.

## Backend (`FilesController` + `FileCreateService`)

Routes behind effective writes: `PUT /api/servers/:serverId/files/content`
(create-only; `X-MinePanel-File-Name`, UUID `Idempotency-Key`, exactly
`If-None-Match: *`, `application/octet-stream`, ≤4 MiB) and
`GET /api/servers/:serverId/files/operations/:operationId`. Per-route throttles:
create 6/min, operation read 20/min (global throttles unchanged). Verified inline
create returns **201** `{operationId,status,entry:{name,sizeBytes,etag}}`;
outstanding or replayed non-succeeded operations return **202**
`{operationId,status}` with `Location:
/api/servers/:serverId/files/operations/:operationId`.

Order: DB-fresh ACTIVE principal → server visibility (missing/hidden/CREATING or
non-pilot → uniform 404) → pilot ACTIVE enrollment → ADMIN (visible pilot
MOD/USER → 403) → validation → idempotent replay lookup (same server/actor/key;
conflicting intent 409; replay before fences/helper) → stopped-target/mount proof
via `DockerService.verifyStoppedDataMount` (managed container id/labels, state
`exited`/`created`, exactly one rw `/data` bind to `${MC_DATA_PATH_HOST}/${serverId}`,
no workspace overlap) → capability proof and capacity check → admission under
`7332`. Admission re-checks replay, ACTIVE enrollment, `STOPPED`, tracked
container, host-wide active backup/restore/file-operation fences, same-server
fences and per-actor admission counters (4/min, 60/day by indexed
`(actor_id, created_at)`), persisting `ADMITTED`, `server.fs.dispatch` audit,
event and captured server/container/workspace/epoch/proof/expected-absence. No
Docker or helper I/O occurs inside the transaction.

Separate files-helper config is `FS_FILES_HELPER_URL` /
`FS_FILES_HELPER_TOKEN_FILE`; backup/restore keep `FS_HELPER_URL` /
`FS_HELPER_TOKEN_FILE`. Before admission the helper `capabilities` must report
`profile === 'files-v1'`, matching enrollment `epoch`, `workspace.device`,
`workspace.inode` and `probes.nodev === true`; any mismatch or missing approved
proof refuses with 503 `FileHelperUnavailable` and no reserve call. Capacity
headroom (bytes ≥ reserve + 4 MiB, inodes ≥ reserve + 2, `activeFiles < 32`,
strict fields) is checked outside the transaction; refusal is 422
`InsufficientQuota` with no ADMITTED row and no reserve call. Late helper
`EDQUOT`/`ENOSPC` refusal maps to `FAILED/QUOTA_EXCEEDED`.

Session revalidation uses `RefreshSessionVerifier` (refresh cookie stays
request-local, never persisted/logged): verify after authorization, re-verify
before reserve and before commit, during payload at most every 5 s (session
polls do not reset the upload idle timer) and require the same `refreshRowId`
plus ACTIVE ADMIN. Revocation before commit seals and records
`FAILED/SESSION_REVOKED` (401); after a commit was sent or outcome unknown it is
`AMBIGUOUS` (503). Never retried.

Payload transport is pull-driven `node:http/https`: each chunk written in ≤64 KiB
slices awaiting `drain` on backpressure, hard 4 MiB counted cap, 5 s idle / 30 s
total timers, epoch header, bounded ≤4 KiB helper response read with timeout.
Client abort/short/extra bytes destroy the outbound request. Known pre-publication
exits seal the helper reservation and record `FAILED` with bounded reason
(`CLIENT_ABORTED`, `UPLOAD_IDLE_TIMEOUT`, `UPLOAD_TOTAL_TIMEOUT`,
`PAYLOAD_TOO_LARGE`, helper 4xx code); 5xx/transport/timeout without a usable
response becomes `AMBIGUOUS` (503). No whole-body buffering and no retry.

State machine `ADMITTED/RUNNING/SUCCEEDED/FAILED/AMBIGUOUS` uses atomic terminal
CAS including current state/generation, with audit and
`server.fs.file.status.changed` in the same transaction; lost CAS cannot emit
success. Helper operation id equals the PG operation id. Before commit the
service re-runs `verifyStoppedDataMount`, re-reads the server row and re-checks
host-wide/same-server fences; pre-publication refusal seals and records
`FAILED/TARGET_DRIFT` (503) with no commit call, while commit ambiguity is
`AMBIGUOUS` (503). Startup `onModuleInit` reconciles active rows (bounded 50)
using exact helper `GET /v1/files/ops/:id` evidence (COMMITTED receipt match →
`SUCCEEDED`; FAILED/RESERVED/STAGED/404 → seal → `FAILED/STARTUP_ABORTED`;
AMBIGUOUS/PUBLISH_INTENT/unreachable → `AMBIGUOUS/STARTUP_RECONCILE`), never
re-dispatching or blanket-marking ambiguous. Audit/event payloads carry no names,
paths, bodies, digests or ETags.

## Error mapping (design §3)

400 validation/name/key/query/header shape; 403 visible pilot non-ADMIN; 404
missing/hidden/CREATING/non-pilot/unenrolled or flag-off ingress; 409
`FileOperationBusy` / idempotency conflict; 412 `FileExists` (`TARGET_EXISTS`);
413 `FileTooLarge`; 415 `UnsupportedMedia`; 422 `InsufficientQuota`; 428
`PreconditionRequired`; 429 `TooManyRequests` with `Retry-After`; 503
`FileHelperUnavailable` / `TargetDrift` / session-state unavailable; 401
`SessionInvalid`.

## Pre-commit revalidation and budgets

Before commit, the service revalidates the RUNNING row/generation CAS, ACTIVE enrollment identity/epoch/proof, STOPPED server and container id, shared host/same-server fences (including STAGED/PUBLISH_INTENT active states), Docker mount plus captured run identity (captured_run_id, migration 0030), helper capabilities proof and post-staging capacity (used <= quota - reserve). Pre-commit failures seal and record static reasons (ENROLLMENT_RETIRED, TARGET_DRIFT, HELPER_PROOF_MISMATCH, FENCE_BUSY, OPERATION_STALE, CAPACITY_LOW) mapped to 422 InsufficientQuota, 503 TargetDrift, 409 FileOperationBusy or 503 FileHelperUnavailable. The staged ETag digest and count are persisted before commit under the RUNNING/generation CAS so startup reconcile of a helper COMMITTED receipt can resolve SUCCEEDED; null/unproven evidence stays AMBIGUOUS. Helper reads (capabilities, capacity, reserve, status, commit) use bounded <=4 KiB strict JSON. Rate limits add an in-memory single-process budget: 30 reads/min per actor (GET and same-key replay PUT; replays never admitted) and 6 admissions/min per IP counted atomically on new-operation admission only; counters reset on restart and are not shared across instances. Startup reconcile trusts helper evidence only when capabilities match the row/enrollment proof; helper 404 marks only still-ADMITTED rows FAILED/STARTUP_ABORTED, otherwise AMBIGUOUS, and SUCCEEDED requires recorded stageCount+stageDigest. Probe cleanup uses the held workspace descriptor.

## Pending owner decisions and gates

Real kernel ext4 project-quota enforcement and attestation, deployed helper/bridge
topology and workspace bind, pilot server/profile and maintenance exclusivity,
trash/recovery ownership, retention choice, workspace export/backup policy, C/D
real-Docker/Pi gates, enablement and item-10 routes remain open. No quota is
provisioned, no helper is deployed, no flag is enabled. Item 7 is not CLOSED and
`roadmap.json` is unchanged.
