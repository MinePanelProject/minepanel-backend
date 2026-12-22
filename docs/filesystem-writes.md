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

## Pending owner decisions before increment B

Exact helper/bridge topology and workspace bind, pilot server/profile and
maintenance exclusivity, host ext4 project quota/attestation, trash disposition
and recovery ownership, terminal metadata retention choice, workspace export/
backup policy, and the real-Docker/Pi enable gates remain open. No quota is
provisioned, no helper instance or overlay is added, and no file-manager claim is
made.

## B2 NestJS create-only (flag off)

Routes are guarded by SERVER_FILESYSTEM_WRITES_ENABLED and implemented in FilesController/FileCreateService: PUT /api/servers/:serverId/files/content and GET /api/servers/:serverId/files/operations/:operationId. Admission runs under lifecycle lock 7332 with enrollment/server/container/busy/idempotency checks; payload streams to files-v1 helper; success requires a valid helper receipt. Startup reconcile marks ADMITTED/RUNNING rows AMBIGUOUS; no replay. Item 10 routes remain 404. B2 unit tests pass; full fake-helper PG e2e remains an open B2 gate.

## B1 hardening (files helper implemented)

Files helper `files-v1` mode is implemented and tested in `fs-helper/src/files.rs`; it is a real separate helper mode (`fs-helper files` / `FS_HELPER_MODE=files`), not the backup path. B1 hardening retains terminal journals for lost-commit reconciliation, validates published workspace entries on restart, keeps ambiguous/failed rename fences, restricts seal to the matching active op, never expires a fence on time, binds a random generation UUID into ETag and `user.minepanel.version`, enforces epoch on payload/status, rejects Content-Encoding and oversized control JSON, and validates workspace/mount identity from descriptors.
