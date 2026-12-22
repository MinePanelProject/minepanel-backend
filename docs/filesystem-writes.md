# Filesystem writes and file manager — increment A

Status: increment A implemented behind default-off flags; writer, helper `files`
mode, item 7/10 routes and host quota are **not** implemented or enabled.
Accepted design: `plans/minepanel-phase3-filesystem-file-manager-design-20261221.md`.

## Boundary

This increment adds only the persistent boundary: `server_file_enrollment`
(singleton, one pilot server, historical server ID with no cascading FK) and
`server_file_operations` (forward schema for the future writer, no payload/host
path/raw error; one active operation per server; 30-day terminal metadata
default). No file is read or written, no helper call, no Docker call, no public
enrollment route and no upload/download/list route exists.

## Flags

- `SERVER_FILESYSTEM_WRITES_ENABLED=false` requires
  `SERVER_FILESYSTEM_ENABLED=true`.
- `SERVER_FILE_MANAGER_ENABLED=false` requires effective writes.
- All are boot-only exact `true`/`false`; invalid values disable with a static
  warning. The ingress is installed before Nest's body parser and returns a
  bodyless `404 NOT_FOUND` with `Cache-Control: no-store` for the complete
  `/api/servers/:id/files` subtree (case/percent/duplicate-slash aliases), and
  rejects method-override headers. Item-7 write/operation reads remain off while
  the manager is off. `/api/info` advertises `filesystemWrites` and `fileManager`
  only for effective configured surfaces; protocol stays 1.

## Enrollment and fences

Enrollment is an operator-only internal action under advisory lock `7332`
(`FileEnrollmentService.enroll`, no HTTP endpoint): it verifies the operator,
server, no active backup/restore, writes an ACTIVE singleton with workspace
identity/profile/epoch and attributed audit/system event. Retirement requires no
active file operation, writes RETIRED and audit/event. Server deletion is refused
while an active enrollment or operation exists. Lifecycle start/restart/stop/
delete/reconcile paths share `hasActiveLifecycle`, which now includes the file
lease; a file lease blocks lifecycle regardless of feature flags. Backup
admission refuses an enrolled server under the same lock (existing archives are
unaffected). Restore admission refuses an enrolled server and enrollment refuses
an active restore; crossed orders share `7332`.

## Pending owner decisions before enablement

Exact helper/bridge topology and workspace bind, pilot server/profile and
maintenance exclusivity, host ext4 project quota/attestation, trash disposition
and recovery ownership, terminal metadata retention choice, workspace export/
backup policy, C/D real-Docker/Pi gates and enablement remain open. No quota is
provisioned for files, no helper is deployed, no flag is enabled, and item 10 is
not implemented.

## Increment B1 — files helper (`files-v1`)

The helper runs as a separate mode (`fs-helper files` or
`FS_HELPER_MODE=files`), requires uid/gid 1000:1000, a canonical workspace root
owned by 1000:1000, the `files-v1` profile, a valid epoch string and a
pre-provisioned lock inode. It acquires a process-lifetime `flock`; a second
instance is refused. Startup validates xattr, `renameat2` and `openat2` support,
rejects unknown workspace entries, symlinks, hardlinked files, FIFOs and device
objects, and loads existing operation journals through confined `openat2` reads
(size-bounded, no symlink following). Terminal journals are retained for lost
commit reconciliation; unresolved operations keep the active slot closed; no
startup GC deletes evidence.

Protocol: `GET /v1/files/capabilities` returns profile, epoch and workspace
device/inode; `POST /v1/files/ops` reserves one CREATE intent (name, expected
absent, deadline ≤30 min); `PUT /v1/files/ops/:id/payload` streams up to 4 MiB
with 64 KiB write/hash slicing (delivered frames larger than 64 KiB are accepted),
5 s idle / 30 s total limits, required octet-stream media, exact declared length
when present, epoch check and no Content-Encoding; `POST .../commit` verifies
size/digest, sets `user.minepanel.version` to a random generation UUID, writes
a strong ETag `<digest>.<generation>`, journals `PUBLISH_INTENT`, publishes with
`renameat2(RENAME_NOREPLACE)`, fsyncs the workspace and writes terminal
`COMMITTED`; `GET ...` and `POST .../seal` require epoch. `TARGET_EXISTS` maps to
412 `TARGET_EXISTS`; other post-rename fsync/journal failures mark the operation
`AMBIGUOUS` and retain the fence. A deadline never unlocks or deletes evidence;
only `seal` or evidence reconciliation releases the slot, and `seal` clears only
the matching active operation, refuses while a payload is streaming, and
refuses `PUBLISH_INTENT`/`AMBIGUOUS`. Control JSON is capped at 4 KiB; unknown
fields are rejected.

## Increment B2 — NestJS create-only API (flags off)

`SERVER_FILESYSTEM_ENABLED` plus `SERVER_FILESYSTEM_WRITES_ENABLED` gate
`FilesController`: `PUT /api/servers/:serverId/files/content` (create-only,
`X-MinePanel-File-Name`, `Idempotency-Key`, exactly `If-None-Match: *`,
`application/octet-stream`, at most 4 MiB; returns 202 with
`{operationId,status}` or 201 shape where replay applies) and
`GET /api/servers/:serverId/files/operations/:operationId` (same-server, ADMIN,
bounded status plus entry only while retained). Method-aware ingress allows
only those two routes/methods while writes are enabled and the manager flag is
off; every other `/files` subtree request is a bodyless no-store 404 before
body/guards/DB. When writes are off the entire subtree is 404. `/api/info`
advertises `filesystemWrites` true and `fileManager` false; no disabled action is
advertised.

The service verifies a DB-fresh ACTIVE ordinary principal (no forced recovery),
server visibility (missing/hidden/CREATING or non-pilot target → uniform 404),
ADMIN, exact active pilot enrollment, then input/eligibility; visible pilot
MOD/USER gets 403. Admission runs in one short PG transaction under advisory
lock `7332`: ACTIVE enrollment + exact server, server `STOPPED`, tracked
container identity, no active backup/restore/file operation, lifecycle fence, and
idempotent replay lookup before any helper/Docker call (same key+intent returns
the existing operation; conflicting intent/target returns 409). It persists
`ADMITTED`, `server.fs.dispatch` audit, event, captured server/container/
workspace/epoch/proof and expected absence; no helper or Docker call occurs
inside the transaction.

After commit the request body streams to the helper with 4 MiB hard cap, 64 KiB
buffering/backpressure, 30 s total / 5 s idle limits, abort on disconnect/short/
extra and no whole-file buffering; then helper commit. State machine is
`ADMITTED → RUNNING → SUCCEEDED|FAILED|AMBIGUOUS`; success requires a valid
helper receipt, known refusal becomes `FAILED`, unknown transport/DB failures
become `AMBIGUOUS` with lease retained; no automatic mutation retry. Startup
`onModuleInit` reconciles active rows to `AMBIGUOUS` with reason
`STARTUP_RECONCILE` and `server.fs.file.reconcile` audit; no replay and no auto-
clean. `server.fs.file.create` audit/events carry no names, paths, bodies,
digests or ETags. Error mapping: 400 validation, 412 `FileExists` (helper
`TARGET_EXISTS`), 413 `FileTooLarge`, 415 `UnsupportedMedia` (wrong media or
Content-Encoding), 428 `PreconditionRequired`, 409 `FileOperationBusy`/idempotency
conflict, 503 `FileHelperUnavailable`. C/D real-Docker/Pi gates, quota and item-10
routes remain open and no gate is passed.
