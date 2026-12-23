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

## Durability, pre-commit revalidation, startup reconcile and budgets

The state machine `ADMITTED/STAGED/PUBLISH_INTENT/RUNNING/SUCCEEDED/FAILED/AMBIGUOUS` uses atomic terminal CAS including current state/generation, with audit and `server.fs.file.status.changed` in the same transaction; lost CAS cannot emit success. Helper operation id equals the PG operation id. A payload response is accepted only as strict bounded JSON with `state === 'STAGED'`, `sizeBytes === Content-Length` and ETag matching `"v1.<64 lowercase hex>"`. The staged ETag digest and count are persisted before commit under the RUNNING/generation CAS. The helper keeps the staged ETag stable through commit, so a crash after helper commit reconciles to `SUCCEEDED` only when the recorded `stageCount` and `stageDigest` match the `COMMITTED` receipt; null or mismatched evidence stays `AMBIGUOUS`. All helper reads (`capabilities`, `capacity`, `reserve`, status, commit) use bounded <=4 KiB strict JSON.

Before commit the service revalidates the `RUNNING` row/generation CAS, ACTIVE enrollment identity/epoch/proof, STOPPED server and container id, shared host/same-server backup/restore/file-operation fences (including `STAGED` and `PUBLISH_INTENT` active states), Docker stopped-target/mount proof plus captured run identity (`captured_run_id`, migration `0030`), helper capabilities proof and the post-staging capacity invariant (`usedBytes <= quotaBytes - reserveBytes`, `usedInodes <= quotaInodes - reserveInodes`, active files below 32); admission headroom remains the earlier check. Pre-commit failures seal the reservation, record the static audit reason (`ENROLLMENT_RETIRED`, `TARGET_DRIFT`, `HELPER_PROOF_MISMATCH`, `FENCE_BUSY`, `OPERATION_STALE`, `CAPACITY_LOW`) and refuse with no commit call: `CAPACITY_LOW` -> 422 `InsufficientQuota`; `ENROLLMENT_RETIRED`, `TARGET_DRIFT`, `HELPER_PROOF_MISMATCH` -> 503 `TargetDrift`; `FENCE_BUSY`, `OPERATION_STALE` -> 409 `FileOperationBusy`; other pre-publication refusals -> 503 `FileHelperUnavailable`. Commit ambiguity is `AMBIGUOUS` (503).

Startup `onModuleInit` reconciles active rows (bounded 50, including `STAGED`/`PUBLISH_INTENT`) only after verifying helper capabilities against the row `capturedProof` and current enrollment proof; mismatch or unreachable helper -> `AMBIGUOUS/STARTUP_RECONCILE` with no transition from unverified evidence. Helper `GET /v1/files/ops/:id` 404 marks `FAILED/STARTUP_ABORTED` only for a still-`ADMITTED` row; any dispatched or ambiguous row stays `AMBIGUOUS/STARTUP_RECONCILE`. `FAILED`/`RESERVED`/`STAGED` helper states are sealed (terminal -> `FAILED/STARTUP_ABORTED` only for ADMITTED, otherwise `AMBIGUOUS`); `COMMITTED` becomes `SUCCEEDED/STARTUP_RECONCILED` only with matching recorded stage count and digest. Reconciler never re-dispatches or blanket-marks ambiguous.

Rate limiting combines the existing PostgreSQL per-actor admission counters (4/min, 60/day) with an in-memory single-process budget: 30 reads/min per actor for `GET operations/:id` and same-key replay `PUT`s (replays are reads and are never admitted), and 6 admissions/min per IP. The per-IP budget is consumed atomically under the single-process lock when the admission transaction is entered, so a rolled-back or failed admission still consumes the attempt; counters reset on process restart and are not shared across instances (single-instance pilot limitation). `Retry-After` is returned in seconds. Audit/event payloads carry no names, paths, bodies, digests or ETags.

## Pending owner decisions and gates

Real kernel ext4 project-quota enforcement and attestation, deployed helper/bridge
topology and workspace bind, pilot server/profile and maintenance exclusivity,
trash/recovery ownership, retention choice, workspace export/backup policy, C/D
real-Docker/Pi gates, enablement and item-10 routes remain open. No quota is
provisioned, no helper is deployed, no flag is enabled. Item 7 is not CLOSED and
`roadmap.json` is unchanged.

## Item-10 file manager (Increment C backend)

Behind `SERVER_FILE_MANAGER_ENABLED` (effective only with writes enabled and an ACTIVE pilot enrollment; both default off). Routes under `/api/servers/:id/files`: `GET entries`, `GET entry`, `GET content`, `PUT content` with strong `If-Match: "v1.<64 hex>"` for replace, `DELETE entry` bodyless with strong `If-Match` and UUID `Idempotency-Key`; item-7 create (`If-None-Match: *`) and `GET operations/:id` remain available when the manager flag is off. Ingress returns uniform bodyless no-store 404 for disabled manager routes/methods/preflights before body/auth/DB; method override headers are rejected.

Reads require ADMIN, same visibility/pilot ordering, stopped target/mount proof and helper capability proof; helper reads refuse with 409 while a mutation operation is active. `GET content` returns `application/octet-stream` attachment with exact length/ETag, no range/compression/304, `Cache-Control: no-store, private`, `Vary: X-MinePanel-File-Name`; download-start audit is written before the first byte and streaming stops on session revocation. List/metadata are IP 20/min and actor 30/min; content IP 6/min; admissions keep existing create budgets.

Replace reserves `REPLACE` with `expectedEtag`, stages payload, then helper verifies live ETag and commits via `RENAME_EXCHANGE`, retaining the displaced old version under `.minepanel-tmp/<op>/payload` as charged trash evidence (never listed/deleted). Delete reserves `DELETE` with `expectedEtag`, needs no payload, and commits via `RENAME_NOREPLACE` live to `.minepanel-tmp/<op>/trash` (never unlink/overwrite). Stale/absent ETag maps to public 412; failures after effect stay AMBIGUOUS and are never auto-retried or exposed as success. Audit actions `server.fs.file.replace`, `server.fs.file.trash`, `server.fs.file.download`; no names/paths/digests/ETags logged. Trash/stage bytes and inodes count in quota/limits and capacity excludes them from active file counts. Swagger omits disabled manager routes.

Enable gates remain open: real Docker/Pi execution, session/SIGTERM drain, flag toggles with pending rows, 24 h resource/audit measurements and design §7 pilot decisions.

### Item-10 C2 implementation details

Flags: SERVER_FILESYSTEM_ENABLED, SERVER_FILESYSTEM_WRITES_ENABLED and SERVER_FILE_MANAGER_ENABLED default off; manager is effective only when writes and manager flags are true. /api/info exposes effective capabilities (fileManagerEnabled). Flags stay off until gates below are met.

Ingress: with manager off, GET entries, GET entry, GET content, DELETE entry, PUT content with If-Match, and OPTIONS preflights return uniform bodyless Cache-Control: no-store 404 before auth/body/DB/helper. Item-7 PUT content (If-None-Match: *) and GET operations/:id remain available with writes on and manager off. Method override headers return bodyless 400; unknown paths/methods under files fail closed.

Nest endpoints under /api/servers/:serverId/files: GET entries returns version/epoch/items[{name,sizeBytes}]; GET entry requires exactly one X-MinePanel-File-Name and optional strong If-Match; GET content returns application/octet-stream attachment with exact Content-Length/ETag, X-Content-Type-Options: nosniff, Cache-Control: no-store, private, Vary: X-MinePanel-File-Name, no range/If-Range (416), no compression (415), no 304; PUT content with strong If-Match replaces and returns 200 with entry; DELETE entry is bodyless with strong If-Match and UUID Idempotency-Key, returns 200 terminal or 202 with Location. Missing precondition 428, malformed/duplicate/weak/wildcard/list header 400, conflicting If-Match+If-None-Match 400, stale/absent ETag 412, create-exists 412, 413/415/416/422 bounds/quota, 429 with Retry-After.

Budgets: list/metadata IP 20/min, content IP 6/min, actor aggregate reads 30/min; admissions keep existing per-actor/IP limits and in-flight/row bounds. CORS allows canonical origin only with credentials; exposes ETag, Location, Retry-After, X-Request-Id and archive hash; allows DELETE only when manager is effective; allowed headers include If-Match, Idempotency-Key, X-MinePanel-File-Name; manager-off preflight excludes DELETE.

Helper files-v1 additions: GET /v1/files/entries (bounded 64 raw entries/8 KiB JSON, unknown/unsafe fails closed), GET /v1/files/entry (name header, optional exact If-Match), GET /v1/files/content (pinned checked fd, ETag from dev/ino/name/generation/digest, read-blocked 409 while mutation active). Op reserve adds kind CREATE|REPLACE|DELETE and expectedEtag; DELETE forbids payload. REPLACE verifies strong expected ETag at commit, stages payload, commits via RENAME_EXCHANGE and leaves displaced old payload in .minepanel-tmp/<op>/payload as charged trash evidence (disposition payload); receipts/status expose entry, digest, disposition. DELETE commits RENAME_NOREPLACE live to .minepanel-tmp/<op>/trash (never unlink/overwrite), disposition trash. Stale/absent is 412 TARGET_STALE/TARGET_ABSENT; PUBLISH_INTENT/AMBIGUOUS journals retain evidence and seal refuses; ambiguous is never success and is startup-reconciled.

Quota/capacity: live bytes, staged payloads and displaced trash count toward used bytes/inodes; active file counts exclude .minepanel-tmp; replacements get no credit for displaced bytes and refusal occurs when quota headroom is exhausted. Trash/payload slots are retained evidence, not auto-purged; reconcile ambiguous rows and clean only under design retention rules.

Audit/events: server.fs.file.replace, server.fs.file.trash, server.fs.file.download (download-start written before first byte), plus existing dispatch/seal/reconcile; metadata carries IDs/kinds/epochs only, never names, paths, bodies, digests or ETags. Streaming stops on session revocation.

Open enable gates: real Docker/Pi helper execution, session/SIGTERM drain, flag toggling with pending rows, 24 h capacity/audit measurements, design section 7 pilot decisions. Flags remain off; no enablement claim. ROADMAP/roadmap.json untouched.
