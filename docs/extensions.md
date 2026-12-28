# Extensions (plugin/mod management, Item 14) — Gate A contract and flag-off Gate B/C increments

Status: **flag-off only (not merged, not VERIFIED, not deployed)**. Design rev 2 adopted
2026-12-26
(`plans/minepanel-phase3-item14-plugin-mod-management-design-20261226.md`; Argus re-review ADOPT
0 P0/0 P1/5 P2). `SPEC.md` remains the contract authority; this document describes the Gate A
seam plus the Gate B and Gate C flag-off increments delivered so far. The write path is
implemented behind the flag-off boot snapshot — admission (`POST P/operations`, replay/conflict,
persistence, audit/event, budgets, retention cleanup), the worker/effect state machine,
prestart verifier, D-8 receipt wiring, the `extensions-maintenance` command with its durable
out-of-process drain, the long-lived `extensions-worker` process and the design §4
storage probe — and the wired pipeline passed PG16 and PG17 e2e with the Docker daemon/helper
container boundary mocked. What is still **not** done: real Docker/Pi helper-container fixtures
for the inspector, custody publish, prestart scan, D-8 verify-pair and storage probe; a real
ext4 project-quota / `EDQUOT` drill; the independent gate review; and every Gate D activation
gate. All flags default `false`; `EXTENSIONS_WRITE_PATH_INSTALLED` remains `false`; nothing is
enabled, deployed or exposed.

## What Gate A installs and what it does not

Installed and covered by tests (flag-off contract):

- Boot-only flags `SERVER_EXTENSIONS_ENABLED=false` and
  `SERVER_EXTENSIONS_WRITES_ENABLED=false` with exact boolean parsing, immutable boot snapshot
  and static warnings; invalid values disable the feature.
- Pre-parser Express ingress for the exact subtree `/api/servers/:id/extensions`, installed in
  `main.ts` before Nest body parsers, guards, throttles or listen.
- Read-only routes `GET /api/servers/:id/extensions` and
  `GET /api/servers/:id/extensions/operations/:operationId`, registered only from the boot
  snapshot; bodyless `no-store` 404 for everything else while enabled, and a uniform bodyless
  `no-store` 404 for the whole subtree while master is off/invalid.
- `/api/info` capability `capabilities.servers.extensions: {version: 1, manage: true, writes: boolean}`
  only when master is on; Swagger filtering from the same immutable snapshot.
- Forward-only migration `0037_extensions_gate_a.sql` with four tables, least-privilege runtime
  grants and the append-only audit/event vocabulary additions.
- Host custody control-store reader (`deployment.json`, `catalog.json`,
  `enrollments/<serverId>.json`), strict JSON and strict catalog/host-record parsers, bounded
  catalog drift detection.
- Reciprocal fences for Item 14 active operations and enrollment across lifecycle, manual and
  scheduled backup, restore, RCON admission/reserve, file enrollment/writes, reconciliation and
  delete.
- Gate A seam modules for the Paper/Fabric pinned profile readiness proof, D-8 `verify_pair`
  parent-dirfd verification entry point, resource/quota ceilings and read rate budgets.

Not installed in Gate A (all of the following were delivered later, flag-off, by Gate B and
Gate C increments; see "Gate B progress" below for the exact state of each):

- No `POST /api/servers/:id/extensions/operations` route or write controller, no operation
  admission/claim, no artifact intake/inspector, no worker, no store/journal projections, no
  D-8 backup receipt persistence, no storage/quota probe, no host maintenance command, no runtime
  prestart verifier, no store/worker mutations in Gate A. `SERVER_EXTENSIONS_WRITES_ENABLED=true`
  is parsed and warned about, and the effective `writes` flag stays `false` in shipped config
  (`EXTENSIONS_WRITE_PATH_INSTALLED=false`), so every mutation shape remains a bodyless 404.
- No default enrollment, no auto-import/adoption of existing JARs and no behavior change for
  positively unenrolled targets beyond bounded enrollment lookups.

## Flags and boot snapshot

| Variable | Default | Notes |
|---|---|---|
| `SERVER_EXTENSIONS_ENABLED` | `false` | Exact `true`/`false` master flag for the subtree, controller, Swagger, capability and custody checks. Any other value disables the feature and logs a static warning. |
| `SERVER_EXTENSIONS_WRITES_ENABLED` | `false` | Exact `true`/`false` write request. Requires the master flag; `EXTENSIONS_WRITE_PATH_INSTALLED` remains `false`, so effective `writesEnabled` stays `false` even when requested (static warning; all mutation shapes remain a bodyless 404). Any invalid value disables writes with a static warning. |
| `SERVER_EXTENSIONS_CONTROL_DIR` | empty | Canonical absolute host path mounted read-only for custody (design: `/run/minepanel/extensions-v1`, host source `/var/lib/minepanel/extensions-v1/control`). Relative, non-canonical (`.`, `..`, trailing slash, surrounding whitespace) values warn and leave custody `unavailable` (`503 ExtensionUnavailable`). |
| `SERVER_EXTENSIONS_STATE_DIR` | empty | Canonical absolute host root of the private off-tree store (`<root>/<serverId>/packages/<packageId>/<sha256>.jar` and `<root>/<serverId>/ops/<opId>/journal.json`). Used to derive the exact sealed slot the inspector runner mounts read-only and, for the custody helper, as the `/state:rw` root. Passthrough only in Compose, no mount while the flags stay off. |
| `SERVER_EXTENSIONS_INBOX_DIR` | empty | Canonical absolute host root of the operator-curated read-only inbox (`<root>/<releaseId>.jar`, design `/var/lib/minepanel/extensions-v1/inbox`). The custody helper binds only the exact approved leaf read-only during intake; empty refuses intake (`CUSTODY_DIRS_UNAVAILABLE`). Passthrough only in Compose, no mount while the flags stay off. |
| `EXTENSIONS_INSPECTOR_IMAGE` | empty | Digest-pinned helper image `<repo>@sha256:<64 hex>` for the one-shot networkless helper containers (`inspect` mode and the `custody intake|verify|journal` mode). Tags/uppercase digests/whitespace are refused; empty leaves the runners `INSPECTOR_UNAVAILABLE` / `HELPER_UNAVAILABLE`. |

`resolveExtensionsBootSnapshot` freezes `enabled`, `writesRequested`, effective `writesEnabled`,
`controlDir` and static warnings once at boot and is shared by `main.ts`, `AppModule`,
`AppController`, Swagger, the controller registration and `ExtensionsService`/
`ExtensionsFenceService`. Invalid values never rewrite `process.env`. All three variables are
passed to `nestjs` in `docker-compose.yml` with off/empty defaults, declared in `.env.example`
and in the env schema (`CONSUMED_ENV_KEYS`). `check-deployment-contract.mjs` requires the
flag-off Compose defaults and forbids the `extensions-v1` custody mount in the base compose file.

## Pinned profiles and readiness proof seam

Gate A qualifies two profiles, one tuple each, on the digest-pinned itzg image:

| Profile | Provider | MC | Loader | JVM | Image | Platform |
|---|---|---|---|---|---|---|
| `paper` | `PAPER` | `1.21.1` | Paper build `133` | `jdk-25.0.4+7` | `itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4` | `linux/arm64` |
| `fabric` | `FABRIC` | `1.21.1` | Fabric loader `0.20.1` | `jdk-25.0.4+7` | same pinned digest | `linux/arm64` |

`SUPPORTED_EXTENSION_PROFILES` holds only proved tuples; `isSupportedExtensionProfile` compares
all fields so an unproved profile (e.g. different loader build) never retires a checkpoint or is
treated as supported.

The readiness contract (`src/extensions/extensions.readiness.ts`,
`evaluateExtensionReadiness`) mirrors design §3:

- Accept `healthy` only with a fresh exit-0 `mc-health` probe from the **same** container ID,
  image, exact `State.StartedAt` and PID, run after that container started and no older than
  30 s at evaluation time.
- Require the image healthcheck command to be exactly `["CMD-SHELL", "mc-health"]` (the actual
  digest-pinned producer), a running non-restarting non-paused container, and a matching
  reinspect after the probe.
- Retire a protected predecessor checkpoint only with an exact prestart/current set-revision CAS.
- Failed startup, stale healthy, replacement container, stopped/restarting run, wrong command,
  unproved profile or revision change never retire (`probe_failed`, `stale_probe`, `replacement`,
  `not_running`, `restarting`, `wrong_command`, `unproved_profile`, `revision_changed`).

Evidence for both profiles was produced on the Pi with disposable containers by
`scripts/extensions-gate-a-readiness-proof.mjs --profile <paper|fabric> --out <file>` and kept at:

- `workspaces/hephaestus/item14-readiness-paper.json`
- `workspaces/hephaestus/item14-readiness-fabric.json`

Each JSON records the real image healthcheck, startup/scan/remap output (Paper remap ~99 s and
`Done`; Fabric first launch and `Done`), healthy probe `mc-health` stdout, stale and replacement
decisions, a failed-startup case (`EULA=FALSE` exits 1 and never retires) and container/data-dir
cleanup. The Pi Docker lifecycle cgroup limitation (`memory`/`pids` limits discarded) is a known
Pi-only constraint; it does not weaken the readiness decision.

## HTTP surface (Gate A)

Base path `P = /api/servers/:id/extensions`. Canonical lowercase UUID v4 IDs only; exact JSON
only; no query, HEAD, redirect or raw binary. Routes require cookie `JwtAuthGuard` and
DB-current ACTIVE authority without forced recovery, with the shared visibility ordering
(`queryCallerPolicySnapshot` with no MOD permission). ADMIN only, even for reads: hidden/absent/
`CREATING` targets return the same `404`, a visible non-ADMIN returns `403`, missing/expired auth
returns `401`. `PLUGIN_MANAGEMENT`, ownership, roles and file-manager grants confer nothing.

| Method | Contract |
|---|---|
| `GET P` | `200 {version:1,profile,availability,inventoryRevision,items,approvedReleases}`. `profile` is `paper\|fabric\|null`; `availability` is `ready\|not_enrolled\|unsupported\|busy\|quarantined\|unavailable`. `items` `{packageId,releaseId,state,rollback}` (≤24, sorted by `packageId`), rollback null or `{releaseId,enabled,backupId}` only with checkpoint evidence; `approvedReleases` `{packageId,releaseId,version,bytes,requires,conflicts}` (≤24, sorted by IDs, base pins omitted). `inventoryRevision` is 64 lowercase hex bound to enrollment, binding generation, set revision and catalog SHA-256, or `null` without a reconciled baseline. |
| `GET P/operations/:operationId` | `200 {operationId,action,state,reason,createdAt,finishedAt}` looked up by the same server **and** the original actor; foreign, different-server, expired (terminal older than 7 days) or missing IDs are indistinguishable `404`. Unresolved operations are never aged out. No admin browse/recovery API. |
| `POST P/operations` | Flag-gated admission route (only registered when the boot snapshot has master + effective writes enabled; `EXTENSIONS_WRITE_PATH_INSTALLED=false` keeps that unreachable in shipped config). Requires cookie `JwtAuthGuard`, DB-fresh visible ACTIVE non-recovery ADMIN, and a live matching refresh cookie verified by `RefreshSessionVerifier` (invalid/expired refresh → `401`, state unavailable → `503`). Headers: canonical lowercase UUID `Idempotency-Key` and one strong `If-Match: "<64-hex inventory revision>"`. Exact body `{action,packageId,confirm:true}` plus `releaseId` only for install/update/rollback and `backupId` only for update/remove/rollback. Success `202 {operationId,state:'ADMITTED'}`; authorized exact replay (same actor/server/key and canonical intent hash) is `200` with the existing ID/state before mutable eligibility/proof checks and never redispatches; same key with changed canonical input/revision/scope is `409 ExtensionIdempotencyConflict`. Stale revision is `412 ExtensionRevisionStale`. Admission persists the operation row, immutable historical target/catalog/request fields, intent hash, audit `server.extension.intent` and system event `server.extension.operation.changed` in one transaction under the lifecycle fence. Update/remove/rollback require a `backupId` and a verified D-8 predecessor/checkpoint (increment 7); missing, stale, substituted or contradictory evidence refuses `409 ExtensionBackupRequired` without any effect. |

Response bounds: compact JSON ≤18,688 bytes total (`EXTENSIONS_GET_BUDGET_BYTES`), ≤256 bytes
per item, ≤512 bytes per release, 32 KiB hard cap; over-budget projections fail closed `503`.
Every response sets `Cache-Control: no-store, private`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`; `ETag`/`Last-Modified` are removed. No digest, path, container ID,
provenance, source metadata or raw JAR field is ever returned.

`GET P` availability order: unsupported provider or mismatched MC version → `unsupported`; no
usable control custody → `unavailable`; catalog drift → `412 ExtensionRevisionStale`, missing
catalog/marker → `503 ExtensionUnavailable`; host record with no DB enrollment, DB enrollment
with no matching host record, mismatched enrollment/profile/generation/hold, `retiring`/`retired`
or any recovery hold → `quarantined`; valid record with no set row → `ready` with
`inventoryRevision: null`; active operation row → `busy`. Positively absent leaf under a valid
control root with no DB row → `not_enrolled` (normal, no hold).

Errors use the SPEC §12 envelope `{statusCode,error,message,details,requestId}` with fixed
messages: `400 ValidationError` (bad path/query/body framing), `401 UNAUTHORIZED`,
`403 FORBIDDEN`, `404 NOT_FOUND`, `412 ExtensionRevisionStale`, `409 ExtensionBusy` /
`ExtensionProfileUnsupported` / `ExtensionQuarantined`, `422 ExtensionArtifactRejected` /
`InsufficientResources` (Gate B dispatch), `429 RATE_LIMITED` with real `Retry-After`,
`503 ExtensionUnavailable`, `504 ExtensionTimeout` (Gate B dispatch). Extension error codes are
registered in `ExtensionErrorCode` and `ExtensionsHttpFilter`.

### Ingress, CORS, CSRF and budgets

`extensionsIngress` runs before Nest body parsers, app init and listen, and handles the exact
subtree `/api/servers/<uuid>/extensions` (and `/operations/<uuid>`) plus every alias that resolves
into it (case, backslash, dot segments, percent-encoded separators, double slashes, trailing
slash, query string):

- Master off/invalid: `404` with empty body and `Cache-Control: no-store, private` over every
  method (GET/POST/DELETE/HEAD/OPTIONS/…) and malformed JSON, before parser/auth/throttle/DB/
  Docker/helper/egress/network. Zero route-attributable work.
- Master on: only exact canonical `GET`/`OPTIONS` paths proceed; unknown shapes, HEAD and
  non-GET methods return the same bodyless 404. `GET` with a query string, non-zero body framing
  (`Content-Length` ≠ 0, `Transfer-Encoding`), non-`identity` `Content-Encoding`, method-override
  headers or duplicate single-value sensitive headers (`Content-Length`, `Transfer-Encoding`,
  `Content-Encoding`, `Origin`, `Host`, override headers) is rejected `400 ValidationError`
  without reaching the handler.
- CORS for the subtree is owned by the ingress (global CORS delegate returns `origin: false`
  for the subtree). Exact configured `CORS_ORIGIN` only, with credentials and exposed
  `Retry-After, X-Request-Id`; `GET` from the canonical origin gets the headers. A missing
  `Origin` is allowed for CLI reads; a foreign or `null` `Origin` on a browser-marked GET returns
  `403`. Preflight is `204` only for canonical origin + allowed method/headers (`GET`; POST-only
  when a write path exists, which it does not in Gate A) + no body framing + no duplicate
  sensitive headers; anything else is the bodyless 404. Existing `CsrfOriginGuard` still applies
  to mutating methods on any future write route.
- Bounded read budget (`ExtensionsReadBudget`, in-process, 1,024 buckets, no active eviction,
  IPv6 `/64` source keys): 6 reads/min per authenticated user, 12/min per host key and 12/min per
  source IP, monotone 60 s windows; exhausted returns `429 RATE_LIMITED` with `Retry-After` and
  no service lookup. The existing global Nest IP throttle (10/min/IP/handler) is unchanged.
  Limits are not throughput guarantees.

`/api/info` advertises `capabilities.servers.extensions: {version: 1, manage: true, writes}` only
when master is on; `writes` is the effective snapshot flag (`false` in Gate A). Swagger includes
only effective extension paths (`GET` read routes when master is on, none when off) with cookie
security.

## Host custody and control store (Gate A reader)

Fixed layout (design §2.1), root/operator owned, mounted read-only at
`SERVER_EXTENSIONS_CONTROL_DIR`:

```
control/
  deployment.json          {version:1, installationId}
  catalog.json             {version:1, releases:[...]}       (≤128 KiB, ≤128 releases, ≤24/server)
  enrollments/<serverId>.json  host record (≤4 KiB)
```

`ExtensionsControlStore` checks the root directory mode `0750` and expected UID (`root`), each
canonical intermediate directory mode `0750` with matching UID/GID, opens leaves with
`O_NOFOLLOW`, requires regular one-link files mode `0440`, stable before/after `stat`
(device/inode/size/mtime/ctime) and ≤ max size, and rejects invalid UTF-8. `deployment.json`
must match the trusted installation ID (`FS_DEPLOYMENT_ID`). Missing/invalid marker, wrong mode,
hardlink, symlink, unreadable root or malformed JSON is `503 ExtensionUnavailable`; a malformed or
mismatched enrollment record is `409 ExtensionQuarantined`. A missing leaf is `unenrolled` only
when the `enrollments/` directory itself is present and valid; a missing directory, mount or
marker is `unavailable`.

Catalog snapshot is loaded once per process at boot; `verifyCatalogDrift` re-opens, re-hashes and
compares file identity before target reads, returning `stable`, `drifted` (`412`) or `unavailable`
(`503`). No live adoption of new approvals.

Strict parsers reject unknown/missing fields, duplicate keys, control characters, trailing
content, over-limit catalogs/arrays, duplicate release IDs, duplicate case-folded loader IDs
within a package, duplicate dependency pins, self-reference, `requires`/`conflicts` overlap,
canonical UUID v4 shape, bounded version (`[A-Za-z0-9._+-]{1,64}`), bytes `1..32 MiB`, 64-hex
SHA-256, bounded provenance/license text and the 512-byte release projection budget. The catalog
binds release UUIDs to explicit server UUIDs; loader IDs are unique per provider/package.

## Persistence and grants

Migration `drizzle/0037_extensions_gate_a.sql` (journal row 38 after `0036_cuddly_red_shift`),
forward-only, no legacy backfill, no backup schema change:

| Table | Keys / constraints | Runtime role grants |
|---|---|---|
| `server_extension_enrollments` | `server_id` PK/FK → `servers.id` ON DELETE RESTRICT; unique `enrollment_id`, canonical UUID/profile/generation CHECKs, `recovery_hold` | `SELECT` only |
| `server_extension_sets` | `server_id` PK/FK → enrollments ON DELETE RESTRICT; 64-hex `revision`, optional `verified_boot_generation`, `last_finalized_at` | `SELECT, INSERT, UPDATE` |
| `server_extensions` | `(server_id, package_id)` PK, FK → sets ON DELETE RESTRICT; `release_id`, `digest`, `size_bytes` ≤32 MiB, `state IN (enabled,disabled,removed)`, unique `(server_id, live_leaf)` with `live_leaf = 'mp-'||package_id||'.jar'`, predecessor triple/checkpoint CHECKs, `protected_until_boot`, `last_operation_id` | `SELECT, INSERT, UPDATE` (no DELETE) |
| `server_extension_operations` | `id` UUID PK, no FKs to servers/enrollments/actors/backups (historical, survives deletes); unique `(actor_id, server_id, idempotency_key)`, partial unique active target per server, partial unique active actor, partial unique `worker_slot_key`, indexed `(finished_at,id)` terminal retention index, partial `(deadline_at,id)` watchdog index, actor/created/state indexes, action/state/reason/UUID/hex/timestamp CHECKs plus `intent_hash` 64-hex CHECK and bounded `attempts` CHECK (`0..8`, default `0`) | `SELECT, INSERT, UPDATE, DELETE` (DELETE only for indexed terminal cleanup) |

Migration `drizzle/0038_extensions_gate_b_operations.sql` (journal row 39) is forward-only and
adds `server_extension_operations.intent_hash` (canonical request hash, NOT NULL + 64-hex CHECK;
no legacy rows exist because Gate A installed no write path), `active_actor_unique` and the
partial `(finished_at,id)` terminal cleanup index. No table-level grant change was needed (the
runtime role already has SELECT/INSERT/UPDATE/DELETE on the operations table; TRUNCATE/REFERENCES/
TRIGGER remain revoked). Admission persists `request_id`, `catalog_revision`, `target_container_id`,
`worker_slot_key`, `intent_hash`, action/package/release/backup and enrollment/actor/server IDs;
bounded retention cleanup deletes terminal rows older than 7 days (and trims terminal rows beyond
256/host) in batches of 100 while never deleting active or `AMBIGUOUS` unresolved rows.

Migration `drizzle/0039_even_speedball.sql` (journal row 40) is forward-only and adds
`server_extension_operations.attempts` (`integer NOT NULL DEFAULT 0`, CHECK `attempts >= 0 AND
attempts <= 8`; the code bound is `EXTENSIONS_MAX_OPERATION_ATTEMPTS = 4`) plus the partial
`server_extension_operations_watchdog_idx` on `(deadline_at, id)` for the active states
`ADMITTED, STAGED, PUBLISH_INTENT, RUNNING`. No grant change (same runtime privileges; TRUNCATE
remains revoked). Admission stamps `deadline_at` with the worker lease window (`90 s`) and the
worker CAS increments `attempts` per claimed incarnation.

Worker progression (Gate B increment 3, flag-off, service level only) keeps every transition in
a short transaction under the lifecycle fence (`pg_advisory_xact_lock(7332) -> server row FOR
UPDATE -> operation row FOR UPDATE`) with a strict CAS (`WHERE id = $1 AND state = $expected AND
attempts = $attempts AND incarnation = $incarnation RETURNING`); no filesystem, helper or Docker
I/O runs inside or across those transactions. `ADMITTED -> STAGED -> PUBLISH_INTENT -> RUNNING ->
SUCCEEDED` (or `FAILED` / `AMBIGUOUS`) is enforced by the shared state machine; terminal rows
(`SUCCEEDED`, `FAILED`, `RESOLVED`) are never matched by an update. Progression into
`STAGED`/`PUBLISH_INTENT`/`RUNNING` re-checks the target inside the same transaction (server
`STOPPED`, same container, matching enrollment without hold, no active backup/restore/file
operation and target idle per `RconAdmissionService.assertTargetIdleInTx`). Each committed transition
writes the `server.extension.result` audit row (`outcome FAILURE` for `FAILED`/`AMBIGUOUS`,
`SUCCESS` otherwise, `metadata {action, from, to, reason?}`; no paths, digests or payloads) and
the `server.extension.operation.changed` system event in the **same** transaction. `incarnation`
(64-hex per attempt) is the worker identity/lease token and `deadline_at` its expiry; a stale or
expired lease cannot advance or settle, and a new attempt may resume only `ADMITTED` (`STAGED`,
`PUBLISH_INTENT`, `RUNNING` and `AMBIGUOUS` refuse `OPERATION_STALE`). A `STAGED` lease belongs to
the attempt that staged it: it still advances within its own lease, and when it expires the
watchdog fails it `LEASE_EXPIRED`; `PUBLISH_INTENT`/`RUNNING`/`AMBIGUOUS` are reconcile/operator
disposition. No inventory projection or publication happens in this increment: `SUCCEEDED` only
records the verified-terminal operation state.

Pre-effect refusal after `202`: the dispatch recheck (`recheckDispatch`) re-reads DB-fresh and
from the host custody record: boot flag snapshot, drain, live lease/attempt, ADMIN/visibility
authority, catalog revision and exact release approval (shared resolver + transition evaluator),
enrollment/custody hold, target stopped state and container identity, active slot ownership and
the Gate A resource seam counters (`enrollments`, slots, enabled jars, JAR bytes, worker lane).
It fails closed with typed refusal codes `WRITES_DISABLED`, `HOST_DRAIN`, `OPERATION_STALE`,
`LEASE_EXPIRED`, `AUTHORITY_LOST`, `CATALOG_STALE`, `CATALOG_UNAVAILABLE`, `APPROVAL_REQUIRED`,
`HOST_CUSTODY`, `BACKUP_REQUIRED`, `TARGET_CHANGED`, `TARGET_BUSY`, `WORKER_LANE`,
`INSUFFICIENT_RESOURCES` and makes no Docker/helper/network call. `settlePreEffectRefusal` maps a
settleable refusal to a bounded `reason` code and records terminal `FAILED` plus audit and event
in a **separate committed short transaction** (the refusal is returned from the transaction, never
thrown inside it, so the evidence is never rolled back); a pre-effect refusal never sets
`AMBIGUOUS`. `WRITES_DISABLED`, `LEASE_EXPIRED` and `OPERATION_STALE` cannot settle (the write
path is off, or ownership is lost and the watchdog/operator path applies). A terminal row releases
the active actor/target/worker-slot unique indexes so a new admission succeeds immediately.

Worker lane, drain, watchdog and quarantine (admission-side, single-instance pilot): the
host-global lane keyed by trusted `installationId` is the existing `worker_slot_key` partial
unique plus `evaluateExtensionWorkerSlot`/`evaluateExtensionDispatchResources` on the Gate A
ceiling seam (`EXTENSIONS_WORKER_LANES = 1`). `ExtensionsDrainState` is an in-process host drain
flag: while drained, new admissions return `503 ExtensionUnavailable` before any admission DB/Docker
work, new claims return `HOST_DRAIN`, and existing operations still advance/settle (terminal
evidence is never mutated); resume reopens admission. `runWatchdog` is a bounded (`32`) explicit
service pass over expired active deadlines: `ADMITTED`/`STAGED` become `FAILED LEASE_EXPIRED`
(proved pre-effect), `PUBLISH_INTENT`/`RUNNING` become `AMBIGUOUS LEASE_EXPIRED` (durable intent,
unknown outcome; `finished_at` stays null), each via strict CAS with audit/event in the same
transaction; terminal rows and unexpired/undeadlined rows are untouched. No scheduler or
background loop is registered. Quarantine is fail-closed at admission (`409 ExtensionQuarantined`
on DB hold/custody mismatch) and at dispatch (`HOST_CUSTODY` on hold, non-active/missing/mismatched
host record, enrollment mismatch or installation/worker-slot mismatch).

`applyRuntimeGrants` re-applies the least-privilege grants **after** the blanket table/default
sweeps and verifies them with `has_table_privilege` checks that raise if the runtime role retains
forbidden privileges (idempotent across fresh/upgrade/re-grant). No runtime DDL/TRUNCATE/
REFERENCES/TRIGGER. De-enrollment/tombstone maintenance is an operator action in Gate B; Gate A
only enforces RESTRICT on server delete while enrolled and blocks delete unless a `retired`
host tombstone plus `server.extension.resolve` (`kind: 'retire'`) audit exists.

Audit/event vocabulary added (append-only): `server.extension.intent`,
`server.extension.result`, `server.extension.resolve` audit actions and
`server.extension.operation.changed` system event; the admission route
emits `intent` + `operation.changed` in the same transaction as the operation row (operations
history/retention never deletes audit/events). Gate A read routes emit no evidence rows.

Mutation ingress additions (still pre-parser): when the boot snapshot enables the write path, the
exact collection path `POST /api/servers/<uuid>/extensions/operations` is accepted only with
strict `application/json` identity framing (`Content-Length` 1..2048 bytes, no
`Transfer-Encoding`, no non-identity `Content-Encoding`, no method override, no query, no
duplicate sensitive headers including `If-Match`/`Idempotency-Key`/`Content-Type`), strict JSON
syntax (duplicate keys/control characters/trailing content rejected before Nest parsing), CORS
headers only for the exact configured origin and no browser-marked missing Origin (browser
requests without an Origin or with a foreign/null/same-host non-canonical Origin are `403`;
Origin-less CLI requests pass prior to CSRF checks). Mutations carry `6 reads/min/user` unchanged
plus `3 writes/min/user`, the shared `12/min/source` total, `12 reads/min/host` reads and the
global Nest 10/min/IP/handler throttle; `429 RATE_LIMITED` returns real `Retry-After`. Admission
also enforces one host-global worker slot keyed by trusted installation, one active operation per
server and per actor, and 24 newly admitted operations per rolling 24 hours (DB clock, `429` with
derived `Retry-After`). A second operation while one is active or while backup/restore/file/RCON
work is present returns `409 ExtensionBusy` (unique conflicts map to the same code). No dispatch,
worker, effect or publication is performed by admission.

## Reciprocal fences and unenrolled behavior

`src/servers/lifecycle-fence.ts` adds `ACTIVE_EXTENSION_OPERATION_STATES`,
`hasActiveExtensionOperation`, `hasAnyActiveExtensionOperation`, `hasExtensionEnrollment`,
`assertNoActiveExtensionOperation` (`409 ExtensionBusy`) and `assertNoExtensionEnrollment`
(`409 ExtensionQuarantined`). `hasActiveLifecycle`/`assertNoActiveLifecycle` and
`assertNoActiveFileOperation` now include active extension operations.

`ExtensionsFenceService` (optional injection, no-op when the module is absent; bounded custody
lookup otherwise) enforces:

- Start/restart/restore-owned start (`servers.service.startServer`, `restartServer`,
  `startRestoreOwned`): custody checked outside the transaction and rechecked in-tx. Hold or
  non-active record → `409 ExtensionQuarantined`; host/DB disagreement → `409`. Enrolled
  targets run the real prestart verifier (Gate B increment 6): the stopped-tree helper scan and
  final pre-Docker-start recheck, refusing with a typed `reason` before Docker start; the
  create path is gated too (`assertCreateStartAllowed`). Positively unenrolled targets keep
  existing behavior.
- Restore admission (`restores.service`): enrolled/quarantined/unavailable refuses with
  `409 ExtensionQuarantined`/`503` even with flags off, before extraction/exchange/replay.
- Backup (`backups.service` manual; `scheduler-backup.service` admission and final permit):
  active extension operation blocks (`ExtensionBusy`); ordinary stopped backups of active
  enrolled targets remain allowed, but hold/non-active custody refuses.
- Stop is never blocked by extension custody (break-glass stop). Delete requires a retired host
  tombstone and matching retirement audit, else `409 ExtensionQuarantined`.
- Reconciliation on boot skips transitions for enrolled targets.
- File enrollment/create/delete (`file-enrollment.service`, `file-create.service`) refuse
  enrolled targets and active extension operations (`ExtensionQuarantined`/`ExtensionBusy`);
  `FileEnrollmentService.retire` checks host custody outside the transaction and the in-tx
  enrollment/active-operation guards before any DB update (no partial retirement).
- RCON reservation/start (`rcon-admission.service`) treats an active extension operation as
  fenced (`RconTargetBusyError`).

Start/restart ordering: `restartServer` runs the custody guard and, for enrolled targets, the
outside-lock prestart preflight (host record, DB inventory digest, boot-pinned catalog/drift,
approvals, worker lane, helper availability) inside the `RUNNING → STOPPING` transaction before
any Docker stop, so a refusal leaves the container running; the stopped-tree scan runs only
after the stop and, on refusal, settles `STOPPED` without starting Docker. The start path
revalidates custody and runs the final pre-Docker-start recheck (fresh host record, catalog
identity/drift, stopped container state, then the `7332 → server row` transaction checking
enrollment/inventory digest, reservation/lease and fresh actor authority, with no FS/Docker I/O
inside SQL locks) before Docker start.

Delete tombstone contract: a `retired` host record (`recoveryHold` false) permits delete only
when the DB has no enrollment row, no live `server_extension_sets`/`server_extensions`
projections and no active/unresolved `server_extension_operations`, and the latest committed
`server.extension.resolve` audit row (`outcome: SUCCESS`, `metadata.kind: retire`) matches the
tombstone identity fields: `serverId`, `installationId`, `enrollmentId`, `bindingGeneration`,
`containerId` and `profile`. Missing or mismatched evidence (including a different binding
generation) refuses `409 ExtensionQuarantined`.

Custody revalidation (TOCTOU): every effect seat performs the outside-transaction custody read,
then the bounded in-tx DB guard, then a fresh fail-closed host revalidation
(`ExtensionsFenceService.revalidateCustody` or a fresh `assertBackupCustody` dispatch check)
immediately before the external effect — never filesystem I/O under SQL locks. Changed,
missing or malformed custody refuses before the effect (`409 ExtensionQuarantined`, unknown →
`503 ExtensionUnavailable`). The residual gap between that final host read and the Docker/helper
call is inherently bounded (the host rotation protocol creates the closed window; a host
operator bypassing rotation during those milliseconds is outside the panel's assurance, as SPEC
§17.2.1 already bounds revocation TOCTOU). Restore execution's later helper effect remains
gated through restore admission until Gate B wires the verifier/worker seat.

Target-changing configuration/replacement endpoints do not exist in this backend revision; the
fences are placed on every existing lifecycle/backup/restore/file/RCON path that can conflict.

## D-8 verify seam, clock/order assumptions and resource ceilings

`fs-helper/src/verify.rs` adds `verify_pair_dirfd(pair_dir, server_id, backup_id, evidence)`, a
narrow entry point that runs the existing `verify_pair` checks (nlink, fingerprints, manifest,
archive hash, before/after stability) against only the opened pair directory, with no
`Store::open`, game-data mount, shared flock or marker recovery. `verify_pair` shares
`verify_pair_files`; existing callers and D-8 format/schema are unchanged.

`src/extensions/extensions.d8.ts` (`evaluateD8BackupEvidence`) is the Gate A seam for the
update/remove backup evidence rule: exact container ID/binding/labels, `exited` with PID 0,
no pause/restart/dead, `RestartPolicy=no`, real `StartedAt < FinishedAt`, known clock continuity,
same-server `SUCCEEDED` backup with `containerIdAtClaim` match, `started_at` more than 5 s after
both binding attestation and run `FinishedAt`, `started_at ≤ finished_at ≤ dbNow`, and
`started_at` within 24 h of dispatch. It refuses with `ExtensionBackupRequired` (or
`CLOCK_UNTRUSTED`/`NOT_STOPPED`/`TARGET_MISMATCH`/`RUN_INVALID`) and never falls back to a
STOPPED row or manifest timestamp. Assumption (pilot): Docker, backend and PostgreSQL share the
host realtime clock; clock/boot continuity is qualified by the operator, not by a new clock
service.

`src/extensions/extensions.resources.ts` encodes the design §4 pilot ceilings as pure seams.
Admission enforces the DB-known subset (`evaluateExtensionAdmissionResources`: ≤4 enrolled,
≤24 slots, ≤16 active JARs, ≤32 MiB selected approved JAR, 24 admitted operations/rolling
day) and the measured storage floors (below), and the worker effect path re-checks the same
DB-countable subset, the measured storage counters and the host worker lane
(`evaluateExtensionResourceBudget`). The artifact-expanded/entry/ZIP/descriptor caps are
enforced at inspection/intake, and the ≤256 loader-entry ceiling is enforced by the prestart
helper scan of the live loader directory (`LIVE_ENTRY_CAP` refusal) and by the measured
top-level loader entry count from the storage probe.

**Measured storage floors (Gate C increment 2).** The host disk/inode floor and the project
quota are measured, not passed at the floor:

- `fs-helper` mode `storage-probe` (`fs-helper/src/storage_probe.rs`) is one bounded,
  networkless, read-only one-shot container (uid:gid `1000:1000`, 128 MiB / 0.5 vCPU / 32 PIDs,
  25 s deadline) that binds the state root `:ro` at `/state` and the profile loader tree `:ro`
  at `/loader`. It reports `statvfs(3)` free bytes/free inodes for the filesystem holding the
  extension state (`/state`) and walks the per-server private store
  (`<state>/<serverId>`, a missing leaf counts as empty) plus the loader tree to count used
  bytes, used inodes (files **and** directories, so pending/retained/displaced/orphan files all
  count) and top-level loader entries. It never writes, never follows symlinks, never opens a
  file, and refuses symlinks/special files, a missing loader tree, a tree over `65 536` entries
  and any `statvfs` failure (`COUNTERS_UNSUPPORTED`, `STATFS_FAILED`, `LOADER_UNAVAILABLE`,
  `UNSAFE_ENTRY`, `ENTRY_LIMIT`, `READ_FAILED`, `SCAN_TIMEOUT`). The counters source is
  injectable, so the unsupported-filesystem branch (`files == 0`, zero fragment size) is
  unit-tested without a real quota volume.
- `ExtensionsStorageProbeService` (`extensions-storage-probe.service.ts`,
  `extensions-storage-probe.ts`) runs that container through the existing
  `DockerService.createRestoreContainer` seam, proves image/labels/exactly two read-only mounts
  and binds the receipt to the exact server, then applies the shared rule
  `evaluateExtensionStorageFloors`: project used bytes + the ≥16 MiB evidence reserve ≤ 512 MiB,
  project used inodes + the ≥64 inode reserve ≤ 4,096, host free bytes ≥
  `max(MIN_FREE_DISK_MB, 1 GiB)` and host free inodes ≥ 1,024. The 1 GiB design floor is the
  minimum; the deployment's `MIN_FREE_DISK_MB` raises it when larger.
- **Enforcement:** admission runs the probe before its transaction; a measured floor/quota
  failure is `422 InsufficientResources` and an unmeasurable filesystem (unsupported counters,
  missing helper image/mounts, invalid receipt) is `503 ExtensionUnavailable`, both before any
  operation row, audit or event. The effect path runs the probe in its quota step before
  staging/`PUBLISH_INTENT`; the refusal settles a proved pre-effect `FAILED` with reason
  `INSUFFICIENT_RESOURCES` (measured) or the distinct `PROBE_UNAVAILABLE` (unmeasurable) and no
  custody, inspector, publish or prestart helper runs. `PROBE_UNAVAILABLE` is also a settleable
  dispatch refusal; there is no "assume ok" fallback and no counter is passed at the floor.
- **Honest limits:** the used bytes/inodes are a real walk of the mounted roots and the host
  free counters are a real `statvfs(3)`. What was actually executed on rpi-torino (flag-off,
  no container): the helper binary `storage-probe` run directly as uid 1000 against temporary
  roots (measured host counters and a real tree walk) and against the D-8 loop-mounted ext4
  `prjquota` volume at `/srv/minepanel-quota/stage` (project 42 inheritance `P`), plus the
  refusal/exit-code matrix (`LOADER_UNAVAILABLE` and `UNSAFE_ENTRY` exit 1 with a typed JSON
  refusal, bad config/extra arg exit 2). Still open: a real Docker run of the probe helper
  container (image/labels/two `:ro` mounts proof) and a **kernel-enforced** extension project
  quota with byte and inode `EDQUOT` at the design §4 512 MiB / 4,096 inode limit (setting that
  quota needs root/`setquota` on the loop-backed volume; the D-8 drill on that volume already
  showed both `EDQUOT`s are reachable there). The unit tests use an injectable counters
  source; the PG16 e2e mocks the Docker daemon and the helper container boundary (the probe
  receipt comes from the test responder).

**Real-Docker helper fixtures (Gate C increment 3).** `scripts/extensions-gate-c-docker-proof.mjs`
(`bun run extensions:gate-c-proof --out <file>`) runs the real `fs-helper` image built from
`fs-helper/Dockerfile` on a disposable host root and drives the wired pipeline flag-off through the
real `DockerService.createRestoreContainer` one-shot boundary (user `1000:1000`, `NetworkMode=none`,
`CapDrop=[ALL]`, `no-new-privileges`, read-only rootfs, 16 MiB `/tmp` tmpfs, 128 MiB / 0.5 vCPU /
32 PIDs) using the repository's own env/label/bind builders, receipt parsers and identity
verifiers; the inspector fixture calls the real `ExtensionsInspectorService.inspectSealedSlot`.
Fixtures: (1) custody intake on the single-file inbox bind with hardlink, symlink and
directory-at-leaf hostile variants refused `INBOX_UNSAFE`; (2) the networkless inspector on real
JAR bytes (valid plugin, missing descriptor, nested archive entry, 8,193-entry cap, 256 MiB
inflate budget) refused `ARTIFACT_REJECTED` with the exact reason; (3) install → enable → update →
prestart live-tree scan → D-8 verify-pair on a real checkpoint pair produced by the helper backup
producer → rollback from the sealed checkpoint with the inbox source removed; (4) a second full
pass plus idempotent repeats and a same-length tampered and a missing store leaf refused
(`STORE_HASH_MISMATCH`, `STORE_MISSING`) with zero publish. The harness asserts the live tree ends
with exactly the one `0400` managed leaf and no `.minepanel-tmp` residue and removes every
container and temporary root. Honest limits: the effect/worker services still run against a mocked
Docker boundary in PG16 e2e (the harness covers the helper containers, the real inspector service
and the receipt/refusal mappings); the host has cgroup v2 without the memory controller, so the
daemon discards `--memory 128m` (recorded as `memoryLimitSupported: false`, effective `Memory: 0`)
while CPU/PID/network/capability/mount limits stay effective; a bind mount *above* the trusted
`/inbox` root is accepted by intake (the leaf is a direct child of the root fd, so the parent
`NO_XDEV` refusal is only reachable in-process and is proven by
`fs-helper/tests/custody_bind_mount.rs`); no HTTP/route or production flag is touched.

## Verification

Gate A acceptance evidence is recorded in
`workspaces/hephaestus/minepanel-item14-extensions-a-GateA-20261227.md` (base/HEAD, commands,
results, residual risks). Gate B increment 1/2 evidence is recorded in
`workspaces/hephaestus/minepanel-item14-extensions-b-GateB-20261227.md`, and Gate C
increment evidence (increment 1 activation blockers, increment 2 measured storage floors and
increment 3 real-Docker helper fixtures)
in `workspaces/hephaestus/minepanel-item14-extensions-c-GateC-20261228.md`. Unit suites under
`src/extensions/` cover flags/control-dir parsing, strict JSON/catalog/host-record parsing,
anchored custody (mode/hardlink/symlink/mismatch), ingress off/on behavior (including the
operations-collection POST framing/origin/duplicate-header gates), Swagger/capability gating,
readiness/D-8/resource/read-budget seams, operation state/hash canonicalization (including
rollback fields), admission ordering (authorization → refresh → exact replay/conflict before
mutable context; flag-off fail-closed) and ZIP/descriptor/intake/prestart foundations.
`test/extensions-gate-a.e2e-spec.ts` runs against disposable PostgreSQL 16 through the real
bootstrap/runtime roles covering: disabled uniform 404 with zero DB/Docker/network work, enabled
bounded read surface (24 slots/24 releases/≤18,688 bytes), capability/Swagger gating, auth/
visibility/role/query/HEAD/preflight/origin behavior, catalog drift 412 and missing 503,
same-server/same-actor operation visibility with 7-day terminal retention, reciprocal fences,
in-tx refusal paths (enrolled active start/restart 503 with no Docker side effect, hold/custody
mismatch across start/backup/restore/file/delete `assert*InTx`, file-enrollment retire refusal
without partial DB update, delete requiring retired tombstone + matching committed retirement
audit/binding + no unresolved operations, changed custody between reads failing closed), and
fresh/upgrade/double-regrant migration/privilege assertions. `test/extensions-gate-b-operations.e2e-spec.ts`
uses a fresh role-separated PostgreSQL 16 database (owner/app roles, migration chain row 39,
runtime `TRUNCATE` denial) and a real root-owned custody fixture to cover: master-off and
writes-off bodyless 404 with zero DB/Docker/network work while reads remain; ADMIN/visibility/
refresh-session ordering; missing/duplicate/invalid headers and body-shape 400 envelopes;
202 admission persistence of immutable fields + audit/intent + operation.changed; exact replay
200 with one row; changed-input 409 `ExtensionIdempotencyConflict`; stale If-Match 412; 422 slot
ceiling; 503 unreadable custody; 409 busy for active target, actor/worker slot and non-stopped
target; same-server/same-actor GET visibility; write and rolling daily 429 budgets with
`Retry-After`; indexed retention cleanup (7-day expiry, unresolved preserved, 256-row cap) and
mutation-route Swagger gating. Service ordering regressions (restart refusal before stop;
revalidation refusal before start) are also unit-tested in `servers.service.spec.ts`.
`test/extensions-gate-b-worker.e2e-spec.ts` uses a second fresh role-separated PostgreSQL 16
database (migration chain row 40, runtime `TRUNCATE` denial) plus two root-owned custody roots to
cover: flag-off uniform 404 with zero worker DB/Docker/network work and unchanged capability and
Swagger surface; the happy path `ADMITTED → STAGED → PUBLISH_INTENT → SUCCEEDED` with the
`server.extension.result` audit and `server.extension.operation.changed` event written per
transition and terminal immutability; concurrent two-connection claim/advance races with one
winner and no duplicate audit; expired leases refused before CAS, watchdog `FAILED LEASE_EXPIRED`
(`ADMITTED`/`STAGED`) and `AMBIGUOUS LEASE_EXPIRED` (`PUBLISH_INTENT`), and the bounded attempts
limit; post-202 custody refusal committed as `FAILED` with audit/event and immediate slot reuse;
the dispatch refusal matrix (`AUTHORITY_LOST`, `TARGET_BUSY`, `TARGET_CHANGED`,
`INSUFFICIENT_RESOURCES`, `APPROVAL_REQUIRED`, `CATALOG_STALE`, `CATALOG_UNAVAILABLE`) each
settled pre-effect; quarantine admission refusal with no operation row; and drain refusing new
admission with zero admission SQL while the existing operation settles to `FAILED HOST_DRAIN`.
Unit `extensions-worker.spec.ts` covers the pure state machine, lease/CAS ownership, terminal
immutability, dispatch refusal matrix, Gate A ceiling seam, drain state and service fail-closed
paths. Increment 4 adds `extensions-inspector.spec.ts` (digest-pinned image/state-root/slot-path
parsing, container bind/labels/env, image/label/single-readonly-mount/stopped proof, bounded
receipt parsing and binding, flag-off `WRITES_DISABLED` with zero Docker calls, invalid
request/missing image/missing Docker refusals without side effects, slot rehash refusal before
any container start, networkless one-shot spec assertions — `cmd: ['inspect']`, only
`<slot>:/inspect/artifact.jar:ro`, 128 MiB / 0.5 vCPU / 32 PIDs, 25 s wait — and helper refusal
receipt, timeout and extra-mount identity mismatch mapped to refusals with container removal),
new artifact approval/ASCII-name/path-conflict/duplicate-JSON-key cases in
`extensions-artifact.spec.ts`, and a flag-off `ExtensionsInspectorService.inspectSealedSlot`
assertion in
`test/extensions-gate-b-worker.e2e-spec.ts` proving `WRITES_DISABLED` with zero DB/Docker/network
work. Rust `fs-helper/tests/inspect_fixture.rs` (7 tests) builds hostile archives in-test
(traversal, absolute, backslash, NUL, non-ASCII, symlink, executable mode, duplicate, case-fold,
nested archive, file/dir conflict, encrypted, unsupported method, bad CRC, truncated EOCD,
over-cap entry/descriptor, wrong size, custom YAML tags/anchors/aliases, duplicate YAML/JSON
keys, tab, `libraries`, wrong api-version, client-only Fabric, nested `jars`, approval
profile/ID/version/dependency/conflict mismatches, slot hash/size/unavailable) and covers
`cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test`.
Migration/roles/account-linking suites are updated for journal row 40, the `attempts`
column/CHECK/index and rejection of out-of-range attempts.

## Gate B and Gate C progress (flag-off, not enabled)

The write path is implemented behind the flag-off boot snapshot and **not enabled**:
`EXTENSIONS_WRITE_PATH_INSTALLED` remains `false`, both flags remain default `false`, and the
operator provisioned custody mount stays unprovisioned. What is still open is listed under
"Remaining gates" (real helper-container fixtures, real quota/`EDQUOT` drill, independent
review). The increments delivered so far:

- `src/extensions/extensions-artifact.ts`: bounded streaming ZIP validator (central/local header
  and CRC checks, encryption/ZIP64/multidisk/method refusal, traversal/absolute/backslash/NUL,
  unsafe mode/link/special refusals, duplicate/case-fold/path conflicts, nested-archive refusal,
  entry/expanded/descriptor budgets, no extraction) plus strict Paper `plugin.yml` YAML subset
  parser (no tags/anchors/aliases/duplicate keys/flow maps/block scalars) and Fabric
  `fabric.mod.json` validation (loader IDs, requires/conflicts, server environment, entrypoint
  class, rejects nested-JAR `jars` and client-only mods). Entry names are ASCII-only in both
  the panel library and the helper inspector so no Unicode normalization/case-fold ambiguity
  can hide a duplicate. `verifyExtensionArtifactApproval` cross-checks the descriptor against
  the supplied approval metadata (profile tuple, loader-native IDs, version, required loader
  IDs supplied by the exact pins, declared conflicts); any mismatch is a refusal
  (`ARTIFACT_PROFILE_MISMATCH`, `ARTIFACT_ID_MISMATCH`, `ARTIFACT_VERSION_MISMATCH`,
  `ARTIFACT_DEPENDENCY_MISMATCH`, `ARTIFACT_CONFLICT_MISMATCH`). All inspection limits live in
  `EXTENSIONS_ARTIFACT_LIMITS` (no spread magic numbers).
- **Networkless inspector execution path (increment 4, storage boundary closed in increment 5):** `fs-helper` gains an `inspect`
  one-shot mode (`fs-helper/src/inspect.rs`) that requires uid:gid `1000:1000`, opens the single
  sealed slot with `O_NOFOLLOW`, rehashes it against the approved digest with before/after
  `fstat`, runs the bounded ZIP/descriptor/approval validation (ASCII-only names, CRC/size/
  inflate budgets, encrypted/ZIP64/multidisk/method refusal, strict YAML subset or strict JSON
  with duplicate-key rejection) and prints one bounded JSON receipt line (`OK` or `REFUSED`
  with a fixed code). `ExtensionsInspectorService` (`extensions-inspector.ts` policy +
  `extensions-inspector.service.ts`, no DB, no route, no fallback) returns `WRITES_DISABLED`
  before any filesystem/Docker work while the flags are off; otherwise it validates the
  request, requires a digest-pinned `EXTENSIONS_INSPECTOR_IMAGE`, and starts one networkless
  one-shot container through the existing restore-ephemeral `DockerService.createRestoreContainer`
  pattern that bind-mounts the exact sealed slot read-only at
  `/inspect/artifact.jar` (the helper rehashes and strictly validates it in-container;
  the backend never opens, stats or reads the host store path, so a containerized backend
  that cannot see the store works, and the daemon resolves the host pathname) with
  `NetworkMode: none`, `CapDrop: ALL`,
  `no-new-privileges`, read-only rootfs, 16 MiB `/tmp` ≤ 32 MiB design bound, 128 MiB memory,
  0.5 vCPU, 32 PIDs, 25 s hard deadline; it proves image/labels/single read-only mount/stopped
  state, reads the bounded receipt line and binds it to server/op/slot/digest/policy plus the
  approval cross-check. Helper slot refusals (`SLOT_UNAVAILABLE`, `SLOT_UNSAFE`,
  `SLOT_SIZE_MISMATCH`, `SLOT_HASH_MISMATCH`, `SLOT_CHANGED`) stay typed and refuse without a
  host-local fallback. Worker failure, timeout, identity mismatch and receipt tampering are
  refusals; the container is always removed. New env vars: `EXTENSIONS_INSPECTOR_IMAGE`,
  `SERVER_EXTENSIONS_STATE_DIR` (off/empty defaults in Compose and `.env.example`).
- `src/extensions/extensions-transitions.ts`: pure dependency/transition validator enforcing one
  release per package, one owner per loader-native ID (case-fold), exact release pins, full
  proposed-enabled-set validation, reverse dependency/conflict/cycle checks, action field and
  backup-checkpoint requirements for update/remove/rollback, and pilot slot/active caps.
- `src/extensions/extensions-operation-state.ts`: bounded operation state machine
  (`ADMITTED → STAGED → PUBLISH_INTENT → SUCCEEDED/FAILED/AMBIGUOUS/RESOLVED` with `RUNNING`)
  and canonical request intent hashing for replay/conflict semantics (release/backup required
  sets match design §5, including rollback).
- `src/extensions/extensions-intake.ts`: bounded intake copy with exclusive `0600` store seal,
  fsync of file and parent, source stability/size/hash approval checks, destination re-verification
  on reuse, and sealed bounded v1 journal parser/writer (server/enrollment/op, orientation
  inode/digest, phase, seal).
- `src/extensions/extensions-prestart.ts`: bounded stopped-tree loader directory scanner (≤256
  entries, no link following, per-file SHA-256 ≤32 MiB) and pure prestart evaluator covering
  missing/mismatched bytes, unexpected/executable/symlink entries, scratch, hold, catalog drift,
  custody/approval and target mismatch.
- **Operations admission (increment 2):** `extensions-operations.controller.ts`,
  `extensions-operations.service.ts` and `extensions-operations.input.ts` wire the flag-gated
  `POST P/operations` route to `ExtensionsService` authorization/catalog/custody/revision,
  `ExtensionsFenceService` and lifecycle fence (`7332 → server row → operation rows`), profile
  tuple, transition/dependency validator, admission resource subset, canonical intent hash,
  replay/conflict (`200`/`409`), unique-violation mapping (`409 ExtensionBusy`), audit/event in
  the admission transaction, write/read/daily budgets, one active actor/target host-global slot
  and bounded `cleanupRetention`. Migration `0038` adds `intent_hash`, active-actor unique and the
  terminal `(finished_at,id)` cleanup index. The route/controller exists only when the boot
  snapshot's effective writes flag is true (production snapshot stays false via
  `EXTENSIONS_WRITE_PATH_INSTALLED=false`).
- **Operation worker and dispatch boundary (increment 3, service level only):**
  `extensions-worker.service.ts`, `extensions-dispatch.ts`, `extensions-drain.ts` and the
  `extensions.resources.ts` dispatch/worker-lane seam implement the bounded CAS state machine
  (`claim`/`advance`/`failPreEffect`), the dispatch-time recheck and post-202 refusal settlement,
  the bounded watchdog pass, the host drain flag and worker lane accounting. Admission now honours
  drain (`503`), the worker lane ceiling (same `409 ExtensionBusy`) and stamps `deadline_at`;
  migration `0039` adds `attempts` + the watchdog index. No real worker process, filesystem
  intake/store/journal or Docker/helper/D-8 effect is invoked.
- **Inspector container (increment 4, flag-off):** the helper `inspect` mode, the
  `ExtensionsInspectorService` runner and the artifact approval cross-check described above.
  Real Docker invocation of the inspector image (built helper image + Pi container run) is NOT
  yet exercised: the runner is unit-tested with the Docker seam mocked, and the helper
  inspection mode is covered by Rust offline fixtures (`fs-helper/tests/inspect_fixture.rs`).
- **Host custody intake/store/journal (increment 5, flag-off; wired into the effect path from increment 8):**
  `fs-helper/src/custody.rs` adds one-shot mode `custody <intake|verify|journal>` (same
  `minepanel-fs-helper` binary; no network, socket, DB or game mounts; requires uid:gid
  `1000:1000`). Every path is derived from validated canonical roots (`FS_CUSTODY_INBOX_ROOT`
  default `/inbox`, `FS_CUSTODY_STATE_ROOT` default `/state`) plus canonical UUIDv4 IDs and a
  lowercase SHA-256; every lookup uses the shared `openat2` BENEATH|NO_SYMLINKS|NO_MAGICLINKS|
  NO_XDEV wrapper, `fstat` identity/one-link/mode checks, `mkdirat`-created `0700` worker dirs
  and `renameat2` (`RENAME_NOREPLACE` publish, validated replace for journal phase updates).
  Intake opens `<releaseId>.jar` by dirfd, validates length/regular/one-link/no-write before
  copying, streams into the exclusive `0600` staging slot
  `<state>/<serverId>/.minepanel-tmp/<opId>/package.jar` while counting SHA-256, refuses
  mismatch/drift/churn, fsyncs and seals `0400`, publishes by `renameat2 NOREPLACE` to
  `<state>/<serverId>/packages/<packageId>/<sha256>.jar` (never overwrites) and rehashes the
  published leaf; `verify` re-hashes the retained sealed copy with no inbox/archive fallback;
  `journal` writes the strict bounded v1 JSON journal (`<state>/<serverId>/ops/<opId>/
  journal.json`, `0600`) with server/enrollment/op, expected/actual orientation inode+digest,
  durable phase and the same seal payload as the backend
  (`createSealedJournal`/`parseExtensionJournal`), refusing over-size, malformed, non-canonical,
  bad-seal, foreign-identity and phase-regressing journals, with fsync of the file and both
  parents. The shared fixture `fs-helper/tests/fixtures/extensions-custody-journal-v1.json`
  locks the Rust writer to the backend parser. `src/extensions/extensions-custody.ts` is the
  typed contract (env, labels, binds, container proof, strict per-verb receipt parser, helper
  refusal map); `ExtensionsCustodyService` builds the request from committed DB state
  (operation row: server/enrollment/operation/package/release), the host custody record, the
  boot catalog approval and the configured roots, runs one networkless one-shot helper container
  (`custody <verb>`; `intake` binds only `<inbox>/<releaseId>.jar:/inbox/<releaseId>.jar:ro`
  plus `<state>:/state:rw`, `verify`/`journal` only the state root) and writes one coarse
  audit row (`server.extension.result`, metadata `stage/verb/outcome/phase|reason`) with no
  digest, inode, path or byte count. It holds no SQL transaction or lock across the helper call
  (one bounded read completes first), was wired into the worker/effect path in increment 8, and
  returns `WRITES_DISABLED` with zero DB/control-dir/Docker/audit work while the flags are off.

- **Prestart verifier and lifecycle wiring (increment 6, flag-off):** `fs-helper` `prestart`
  mode (one-shot, `1000:1000`, networkless, only the exact loader subtree `:ro` at `/loader`;
  lists ≤256 entries via the root dirfd, refuses `.minepanel-tmp`, unexpected/non-regular/
  executable entries, missing artifacts and digest/size mismatches for every expected enabled
  `mp-<uuid>.jar`, hashing in 64 KiB chunks under a bounded deadline; prints one JSON receipt
  with `rootDevice`/`rootInode`, no paths). `src/extensions/extensions-prestart.ts` adds the
  typed request/env/labels/bind/receipt contract, inventory digest and issued proof/preflight
  tokens; `extensions-prestart.service.ts` (`ExtensionsPrestartService`, registered in
  `ExtensionsModule`) runs the verifier for enrolled targets even while both flags are off:
  bounded DB reads (enrollment, set revision, ≤24 slots, ≤16 enabled, live-leaf/digest/size
  checks), boot-pinned catalog drift and exact release/profile approvals, host-global worker
  lane (in-process one-lane guard plus active host worker count), helper identity proof
  (image/labels/single `:ro` `/loader` mount), receipt binding and `rootDevice`/`rootInode`
  match against the host record `loaderBind`. A 30 s scan deadline and missing proof fail
  stopped. `finalRecheck` runs fresh host custody, catalog identity/drift, a Docker inspect
  proving the target container is stopped, then a transaction in fence order `7332 → server row`
  checking the proof freshness, enrollment/inventory digest, server STARTING/container identity,
  DB-fresh actor ACTIVE/non-recovery/role authority, active backup/file/extension reservation
  and other restore rows (its own restore allowed for restore-owned start). No FS/Docker I/O
  happens inside SQL locks. Refusals are stable typed codes: `409 ExtensionQuarantined`
  (`CUSTODY_MISMATCH`, `HOLD_ACTIVE`, `TARGET_MISMATCH`, `ENROLLMENT_MISMATCH`,
  `INVENTORY_MISMATCH`, `SCRATCH_PRESENT`, `UNEXPECTED_ENTRY`, `BAD_ENTRY`, `EXECUTABLE_ENTRY`,
  `MISSING_ARTIFACT`, `DIGEST_MISMATCH`, `LOADER_ENTRY_CAP`, `HOST_BINDING_MISMATCH`,
  `TARGET_CHANGED`), `409 ExtensionApprovalRequired`, `412 ExtensionRevisionStale`
  (`CATALOG_DRIFT`), `409 ExtensionBusy` (`WORKER_LANE`, `ACTIVE_OPERATION`), `403 FORBIDDEN`
  (`AUTHORITY_LOST`) and `503 ExtensionUnavailable` (`CUSTODY_UNAVAILABLE`,
  `INVENTORY_UNAVAILABLE`, `CATALOG_UNAVAILABLE`, `LOADER_UNAVAILABLE`, `HELPER_UNAVAILABLE`,
  `SCAN_TIMEOUT`, `CONTAINER_UNAVAILABLE`, `PROOF_INVALID`/`PROOF_EXPIRED`). Wiring covers
  `startServer`, `restartServer` (preflight before stop, scan after stop), `startRestoreOwned`
  and the `createServer` start gate; boot reconciliation already skips enrolled rows.
  `assertStartInTx` remains fail-closed for an enrolled target without a fresh issued proof,
  and `assertRestartPreflightInTx` accepts only a preflight token. Positively unenrolled
  targets bypass the verifier with no helper container or extra DB work. The helper scan is
  exercised by Rust offline fixtures and backend unit + PG16 e2e with the Docker daemon mocked;
  a real-Docker/Pi helper container run is not yet part of the evidence.

- **D-8 pair receipt and verification/checkpoint/rollback transitions (increment 7, flag-off,
  no effect dispatch):** `fs-helper` mode `verify-pair` and `verify_pair_dirfd` open only the
  exact `<backupRoot>/v1/<serverId>/<backupId>` pair directory `:ro`, reuse the existing
  `verify_pair_files` checks (regular/one-link, pinned descriptor fingerprints before and after
  hashing, manifest and archive SHA-256, churn/missing-file refusal, 120 s deadline) and never
  call `Store::open`, take the shared helper flock, mount game data or perform marker recovery;
  the receipt is typed (no paths/digests) and existing long-lived helper invariants (a second
  `Store::open` → `NotReady`) are untouched. `src/extensions/extensions-d8verify.ts` is the typed
  helper contract (env, labels, single `:ro` `/pair` bind, container proof, strict receipt
  binding). `ExtensionsD8Service` (`extensions-d8.service.ts`, registered in `ExtensionsModule`)
  verifies the exact predecessor/checkpoint for update/remove/rollback outside any SQL
  transaction or lock: stopped-run proof (or a historical checkpoint receipt for rollback),
  trusted binding/run/id/ordering/clock/24 h age rules, the narrow pair verification, ancestor
  predecessor-protection inheritance, and reverification of the sealed off-tree checkpoint leaf
  through `custody verify` (no inbox/archive/other-release fallback; substitution or missing
  bytes refuses `409 ExtensionBackupRequired`). Admission and the dispatch-time worker recheck
  both run that verification under the same-server reservation; the dispatch recheck persists
  the verified receipt (`d8_receipt` jsonb ≤ 2048 bytes + 64-hex `d8_receipt_sha256`, migration
  `0040_whole_calypso.sql`, journal row 41) with a coarse audit/event in one short transaction,
  and enforces the 250 ms freshness window at that real check boundary (`CATALOG_STALE`, no
  effect). Rollback binds the stored predecessor identity (`predecessor_release_id`,
  `predecessor_backup_id`, `predecessor_receipt_sha256`) and the verified boot CAS retires a
  protected predecessor only for a fresh readiness proof on the exact revision. Existing typed
  transitions/checkpoints stay pure and unchanged; terminal entries remain immutable. Not wired:
  the effect dispatch itself (stage/publish/install) and its `RUNNING` effect-start 250 ms
  check, live refresh-row recheck inside the effect.

- **Long-lived worker process and error/timeout/leak sentinels (increment 10, flag-off):**
  `scripts/extensions-worker.mjs` (`bun run extensions:worker`) is the host-only long-lived
  worker entrypoint wired like the maintenance command: it resolves the same CLI policy and
  boot snapshot, refuses `WRITES_DISABLED` (exit 4) before any DB/Docker work while the
  effective write path is not installed, then runs a bounded loop of the landed durable
  drain + watchdog pass with configurable interval/jitter (`--interval-ms`, `--jitter-ms`,
  `--limit`, optional `--passes` bound; 0 = until signal). Single-instance is a dedicated
  PostgreSQL session advisory lock (key `7333`); a second process exits `WORKER_ALREADY_RUNNING`
  (exit 3). SIGTERM/SIGINT abort only between passes, so the in-flight pass settles its
  operation before exit; the guard is released in `finally` and is dropped automatically if
  the process dies. Output is one JSON line with bounded counters only (`passes`, `examined`,
  `succeeded`, `failed`, `ambiguous`, `refused`, `remaining`, `watchdog`, `stopped`), never
  a path, digest, byte count, URL or credential. No new SQL, schema, queue or state machine:
  the pass calls the same `runExtensionsDurableDrain`/effect path as `drain`. Flag-off
  evidence: `extensions-worker-cli.spec.ts` (argv/defaults/refusal matrix, loop bounds,
  jitter, abort-after-settle, guard busy/unavailable, release on failure, no secret/path in
  output) and PG16 `extensions-gate-b-maintenance.e2e-spec.ts` worker-lane cases (real
  bootstrap/owner/runtime roles, real advisory-lock single-instance refusal, one loop pass,
  crash/restart idempotency, helper timeout uncertain fencing to `AMBIGUOUS` with no
  projection or temp/journal residue, SIGTERM during an operation leaving a terminal row and
  no duplicate effect on restart, watchdog untouched live leases/terminal rows, audit/events
  free of digests/paths/credentials). Runbook and systemd example: "Extensions worker"
  below and `docs/deployment.md`.

- **PG17 e2e evidence and real helper-lock coexistence (increment 11, flag-off):** the full
  Gate B e2e surface (migrate + `test/extensions-gate-*.e2e-spec.ts` + `database-migration`,
  `database-roles`, `servers-lifecycle`) runs green on a disposable `postgres:17-alpine`
  container with no code, migration or test change and the same suite/test counts as PG16.
  `fs-helper/tests/lock_coexistence_fixture.rs` is the deterministic real-process drill: a
  live helper server holding `<backup-root>/.ops/helper.lock` refuses a second helper on the
  same roots (`fs-helper backup store is not ready`, exit 1) and leaves the backup root
  unchanged, keeps serving authenticated `/healthz` and `/v1/capacity`, and the one-shot
  `verify-pair` mode verifies a real `v1/<serverId>/<backupId>` pair tree while the store
  flock is held without opening the store, mutating the tree or disturbing the holder; after
  SIGTERM the lock is released and a fresh helper takes it on the same roots. Flags stay
  `false`; no route, schema, migration or activation change.

- **Operator maintenance command and durable drain (increment 9, flag-off):**
  `scripts/extensions-maintenance.mjs` (`bun run extensions:maintenance <verb>`) is the
  version-matched, host-only operator command from design §2.1/§5/§6 with five verbs: `enroll`,
  `rebaseline`, `retire`, `tombstone` and `drain`. It uses root for host custody and a separate
  owner/break-glass database connection (`EXTENSIONS_MAINTENANCE_DATABASE_URL`, never the
  API/runtime role), never exposes an HTTP route or daemon, and keeps both boot flags `false`.
  Every control-record write is atomic (`0600` temp in the validated `enrollments/` directory,
  fsync, `0440` + control-root GID, rename, directory fsync). `enroll`/`rebaseline` write the
  host hold first, then insert/update the DB enrollment and baseline `server_extension_sets`
  revision, append typed `server.extension.resolve` audit rows (`kind`/`phase`/operator `ticket`
  and the identity fields, never digests/paths/bytes), then clear the DB hold before releasing
  the host hold. `retire` preflights the stopped binding, final same-server `SUCCEEDED` backup
  (container match, `started_at >= attestedAt`, `finished_at <= now`), empty loader directory,
  private offline custody destination and retained-tree safety before writing the `retiring`
  host hold, moves `<state>/<serverId>` into
  `<custody-dir>/<serverId>/<retireId>/state` with a private `evidence.json`, then in one owner
  transaction under `7332 → server row → operation rows` deletes extension projections,
  set and enrollment rows and appends the retirement audit, preserving operation history/audit;
  `tombstone` publishes the `retired` host record only after committed readback matches the
  latest `server.extension.resolve` (`kind: retire`) identity. `drain` composes the real
  extension services in a minimal Nest application context (no HTTP) and calls
  `runExtensionsDurableDrain`: a bounded pass (1–16, default 4) that claims and runs pending
  `ADMITTED` operations through the existing worker/effect state machine under the `7332`
  fence and CAS/lease rules, then runs the bounded watchdog (expired `STAGED` → `FAILED
  LEASE_EXPIRED`, expired `PUBLISH_INTENT`/`RUNNING` → `AMBIGUOUS LEASE_EXPIRED`). Terminal rows
  and live leases are never selected, `PUBLISH_INTENT`/`RUNNING` are never re-executed, no
  terminal state is overwritten and the command writes no SQL of its own. Refusals are typed
  codes with exit `2` usage, `3` policy/precondition, `4` flag/write-path gate and `5`
  environment/database/custody unavailable; `drain` refuses `WRITES_DISABLED` (exit 4) while
  the effective write path is not installed. SQL/role/custody authorities stay with the owner
  role; host custody refuses a non-root process. Tests: `extensions-maintenance.spec.ts`,
  `extensions-maintenance-drain.spec.ts` and PG16
  `test/extensions-gate-b-maintenance.e2e-spec.ts` (verb matrix, refusals, escrow tree,
  durable drain end-to-end with the mocked Docker boundary, lock contention, crash fencing,
  CLI process exit codes; the CLI gate refuses flag-off). See "Operator maintenance" below.

- **Independent-review fixes for the custody intake/publish boundary (increment 12, flag-off):**
  - `custody intake` opens the single approved inbox leaf through the narrow final-component
    mount exception (`open_beneath_with(..., allow_final_mount = true)`; the parent still
    resolves with `NO_XDEV` and the final `openat` keeps `O_NOFOLLOW`), because the backend
    binds exactly that file read-only (design §2.1) and the leaf is therefore a mount point.
    Every `fstat` check (regular, `nlink == 1`, not group/other writable, exact length,
    before/after identity) is unchanged; symlink, hardlink, cross-mount parent and directory
    bind still refuse (`custody_bind_mount.rs` is a harness-less test binary that re-executes
    itself and enters a private user+mount namespace from `main`, since `unshare(CLONE_NEWUSER)`
    is refused on libtest's worker thread; the child reports a machine-checkable outcome
    (`verified`, or a `skipped` marker carrying the errno) and the parent accepts a skip only
    when its own fresh-process capability probe also cannot unshare, printing an explicit
    `SKIPPED: unprivileged-userns-unavailable (errno N)` line; a skip the probe cannot confirm,
    a failed child or a missing verified marker still fails the run).
  - Intake is idempotent for a **verified identical** content-addressed leaf: on
    `rename_no_replace` `AlreadyExists` the staged copy is dropped, the existing leaf is
    verified (regular, `nlink == 1`, `0400`, euid-owned, exact length + SHA-256, stable
    identity) and the receipt reports `store: "verified"` (journal `written|verified`); a
    mismatched, tampered or foreign leaf still refuses `STORE_EXISTS`. Nothing is ever
    overwritten, so rollback/re-apply and retry after a refused publish reuse the sealed copy
    (`custody_publish_fixture.rs` install A → enable A → update B → rollback A and
    retry-after-failed-publish cases; PG16 `extensions-gate-b-effect.e2e-spec.ts` install A →
    update B → rollback A and retry cases). The backend receipt parser accepts
    `store: created|verified` for intake.
  - `STAGED` is no longer resumable: only `ADMITTED` can be claimed (`STAGED` refuses
    `OPERATION_STALE` and its expired lease is failed by the watchdog). `advance` still accepts
    a `STAGED` lease so the staged operation progresses within its own lease.
  - `ExtensionsCustodyService` boot-pins the catalog and refuses drift exactly like
    `ExtensionsService`/`ExtensionsPrestartService` (`CATALOG_STALE`, mapped to a proved
    pre-effect refusal), instead of re-reading the approval catalog per helper call.
  - Docs corrected: admission/effect time do not enforce a host or project filesystem floor
    (see the ceilings paragraph above).

- **Gate C increment 1 (flag-off activation-blocker fixes):**
  - **Networkless inspector in the real effect pipeline.** `ExtensionsEffectService` now runs
    the existing `ExtensionsInspectorService.inspectSealedSlot` as a mandatory gate on the
    approved release's sealed store leaf (`<state>/<serverId>/packages/<packageId>/<sha256>.jar`,
    bound `:ro` at `/inspect/artifact.jar`, expectation from the boot-pinned catalog release)
    after the stage custody step and **before** any durable `PUBLISH_INTENT`, helper publish or
    live-tree mutation. Every action path (install, update, rollback of a stored leaf, enable,
    disable, remove) passes it, so retries, resumed `ADMITTED` attempts and the durable
    operator drain cannot publish without a passing receipt. A policy refusal settles the
    operation `FAILED` pre-effect with reason `ARTIFACT_REJECTED`; any other fail-closed
    inspector refusal (missing/unstable slot, helper/container/identity/receipt failure)
    settles `FAILED` `INSPECTOR_UNAVAILABLE`. No publish helper is called, no inventory
    projection is written and audit/events carry only the bounded code (no path, digest or
    byte count. The publish boundary itself refuses (`APPROVAL_REQUIRED`) unless the caller
    hands it an inspection proof bound to the same operation, server, sealed digest and byte
    length (`isEffectInspectionBound`; widened to the attempt-scoped proof in increment 4).
  - **Predecessor D-8 receipt survives enable/disable.** `completeEffect`'s projection upsert
    keeps `predecessor_receipt` when the predecessor identity (release, backup ID, receipt
    SHA-256) is unchanged and the new operation carries no receipt of its own, so update
    A→B followed by enable/disable of B no longer drops the receipt JSON that rollback
    admission and `ExtensionsD8Service.verifyTransitionBackup` require. Rollback still clears
    the predecessor columns; update/remove replace them with their own receipt.
  - **Rollback from the verified sealed checkpoint.** The stage step for `rollback` now runs
    `custody verify` on the already sealed store leaf plus a `STAGED` journal write instead of
    `custody intake`; the inbox source is never mounted or opened for a rollback, so removing
    the original inbox artifact does not block it. A missing or tampered sealed leaf still
    refuses fail-closed at the inspector gate (and in production also at the helper verify).
  - **Effect-boundary authorization freshness and session re-check.**
    `ExtensionsWorkerService.verifyEffectBoundary` runs after the `RUNNING` transition and
    before the publish call: it refuses `CATALOG_STALE` when the dispatch authorization record
    is older than the 250 ms window (delayed dispatch), refuses `AUTHORITY_LOST` when the live
    `refresh_tokens` row of the admission is gone or expired (session revoked between dispatch
    and effect), re-reads DB-fresh ADMIN/visibility authority, target, enrollment, custody
    record and catalog approval, and returns a new authorization proof whose `checkedAtMs`
    starts at the earliest of those fresh reads. `ExtensionsCustodyService.runPublish` then
    re-verifies, immediately before it creates the helper container, the authorization
    binding to that exact operation attempt, the live refresh-session row and the 250 ms
    freshness window (`verifyPublishBoundary`); a refusal there is a proved no-change
    `FAILED` with the typed reason and zero Docker/FS effect. Operation reasons
    `ARTIFACT_REJECTED`, `INSPECTOR_UNAVAILABLE` and (increment 2) `PROBE_UNAVAILABLE` were
    added to the bounded reason set (no migration: the column CHECK is a code regex).

- **Gate C increment 2 (flag-off: measured storage floors, operator docs sync):**
  - **Host disk/inode and project-quota probe, implemented and enforced.** `fs-helper` gains
    the `storage-probe` one-shot mode (`fs-helper/src/storage_probe.rs`) and the backend gains
    the typed contract (`extensions-storage-probe.ts`) plus `ExtensionsStorageProbeService`.
    The probe measures host `statvfs(3)` free bytes/inodes on the extension state filesystem
    and walks the per-server private store plus the profile loader tree for used bytes,
    inodes and top-level loader entries; the shared rule `evaluateExtensionStorageFloors`
    applies the 512 MiB / 4,096 inode project quota (with the 16 MiB / 64 inode evidence
    reserve) and the host floor `max(MIN_FREE_DISK_MB, 1 GiB)` / 1,024 free inodes.
  - **Admission and effect enforcement.** Admission runs the probe after authorization,
    replay, transition validation and (for update/remove/rollback) the D-8 proof, and before
    its transaction: a measured failure is `422 InsufficientResources`, an unmeasurable
    filesystem is `503 ExtensionUnavailable`, and neither writes an operation row, audit or
    event. The effect path runs the probe in its quota step and feeds the real counters into
    `evaluateExtensionResourceBudget`; a refusal settles a proved pre-effect `FAILED` with
    `INSUFFICIENT_RESOURCES` or the new distinct `PROBE_UNAVAILABLE` reason (added to the
    operation reasons and to the settleable dispatch refusals) and no custody/inspector/
    publish/prestart helper runs.
  - **Fail closed, never "assume ok".** A filesystem that cannot report its counters
    (`files == 0` or zero fragment size), a failed `statvfs`, a missing loader tree, an
    over-limit walk, a symlink/special entry, a container identity mismatch, a timeout or an
    unreadable receipt are all typed refusals; `COUNTERS_UNSUPPORTED`/`STATFS_FAILED` map to
    their own `COUNTERS_UNSUPPORTED` probe refusal and every other unmeasurable case is
    `PROBE_UNAVAILABLE`.
  - **Tests.** Rust unit tests in `storage_probe.rs` cover request parsing, the injectable
    counters source (including the unsupported-filesystem and failed-`statvfs` cases), the
    tree walk (bytes/inodes/top-level entries, symlink and entry-cap refusals), the
    missing-`loader`/empty-store cases, exact receipt/refusal JSON and the `run_cli`
    exit-code matrix (`0`/`1`/`2`). Backend unit coverage lives in
    `extensions-storage-probe.spec.ts` (contract, receipt parsing, container identity proof,
    the floor/quota decision matrix, the runner's refusal matrix and the
    `MIN_FREE_DISK_MB` floor) plus new cases in `extensions-effect.spec.ts` and
    `extensions-operations.service.spec.ts`; PG16 e2e adds the admission 422/503 refusal
    (`extensions-gate-b-operations.e2e-spec.ts`) and the pre-effect effect refusal
    (`extensions-gate-b-effect.e2e-spec.ts`), and every existing helper-sequence assertion
    now includes the admission and effect probe containers.
  - **Measured versus injectable-only.** Measured: the host counters are a real `statvfs(3)`
    and the used bytes/inodes come from a real walk of the mounted roots in the helper. Not
    measured / enable gate: a kernel-enforced ext4 project quota with byte and inode `EDQUOT`
    (needs root/loop-mount quota setup), and any real Docker/Pi helper-container run — the
    PG16 e2e mocks the Docker daemon and the helper container boundary.

- **Gate C increment 3 (flag-off: real-Docker helper fixtures):**
  `scripts/extensions-gate-c-docker-proof.mjs` (`bun run extensions:gate-c-proof --out <file>`)
  runs the real `fs-helper` image from `fs-helper/Dockerfile` through the real
  `DockerService.createRestoreContainer` one-shot boundary and the real
  `ExtensionsInspectorService` class, covering intake bind topologies, the networkless
  inspector on real JAR bytes, install/enable/update/prestart/D-8 verify-pair/rollback, a
  second full pass, idempotent repeats and tampered/missing store-leaf refusals with zero
  publish. Details, fixture list and honest limits: "Real-Docker helper fixtures (Gate C
  increment 3)" above; recorded evidence in the Gate C report.

- **Gate C increment 4 (flag-off: activation blockers P1-04, P1-05, P1-02):**
  - **Stopped-container identity proof and start-edge gate (P1-04).** Every custody helper
    dispatch (`publish` and `intake`/`journal`/`verify`) creates the exact container first,
    proves its identity while it is still `created`, and only then runs the live gate and
    calls `startContainer`: pinned image, labels, binds, the exact helper env contract (no
    unexpected `FS_` variable) and container id must match, otherwise the helper refuses
    `PRE_START_IDENTITY_MISMATCH` and the never-started container is removed. The gate runs
    after the proof and immediately before start: for publish it requires the admitting
    authorization to still be inside the **monotonic** 250 ms window (`performance.now()`, not
    just the wall clock; a slow create refuses `CATALOG_STALE`), then re-reads the live lease,
    DB-fresh ADMIN/target authority, session/refresh row, access expiry and catalog
    (`verifyLiveBoundary`) and re-runs the full publish boundary; a revocation while create is
    outstanding refuses `AUTHORITY_LOST`. No SQL lock is held across the Docker I/O.
  - **Access expiry carried and enforced (P1-05).** Admission persists only the trusted token
    expiry coordinate (`server_extension_operations.access_expires_at`, migration
    `0042_concerned_wilson_fisk.sql`, journal row 43; never the credential) and caps the
    permitted dispatch deadline to the earliest of the lease, the access expiry and the live
    refresh-token expiry. Dispatch refuses `AUTHORITY_LOST` when the access expiry has passed
    even if the refresh row is still live; the copy inserted at pre-start is updated after
    the refresh-row recheck.
  - **Bounded preparative staging residue (P1-05).** All stage-side mutating custody dispatches
    (`intake`, `verify`, `STAGED` journal) are now behind the same live lease/authority/session/
    access/catalog gate before helper start, so an expired or revoked session produces zero
    helper start, zero loader mutation and zero projection. If authority is lost while a helper
    is already running, the only permitted residue is private state-root data (a sealed
    content-addressed store leaf and/or the helper-owned journal entry plus empty
    `.minepanel-tmp/<opId>` directories); the live loader tree, the inventory projection and
    audit/events are never touched outside the gated publish step.
  - **Attempt-scoped inspection proof and DB-derived publish plan (P1-02).** The inspection
    proof now binds operation, attempts, incarnation, server, package, release, policy,
    catalog SHA-256, slot digest and byte length, profile and inspection receipt SHA-256
    (`isEffectInspectionBound`); `runPublish` no longer accepts action, desired orientation,
    release/digest/size, previous leaf or live path/device/inode from the caller. It rebuilds
    the full plan from the locked `RUNNING` operation row, slot/set/enrollment rows, custody
    record and boot-pinned catalog, compares the derived inventory revision and refuses every
    mismatch with zero publish. The Rust helper publish path now requires the matching durable
    `PUBLISH_INTENT` journal record (missing journal or a pre-intent phase refuses
    `JournalIntentRequired`, mapped to `JOURNAL_REFUSED`).
  - **Coverage.** Unit mismatch matrix + happy path in `extensions-custody.spec.ts`, attempt/
    incarnation/proof binding in `extensions-worker.spec.ts`, monotonic window and gate wiring
    in `extensions-effect.spec.ts`, env-proof fixtures in prestart/D-8/storage-probe specs;
    PG16 e2e in `extensions-gate-b-effect.e2e-spec.ts` (daemon records every create/start:
    slow create and revocation during create → no start, container removed, no live-tree/slot/
    projection; pre-start env tamper → `PRE_START_IDENTITY_MISMATCH`; expired access with live
    refresh row → pre-effect `AUTHORITY_LOST` with zero helper calls; deadline/refresh cap
    asserted; happy path publishes once), journal-count fixtures bumped to 43, Rust
    `publish_requires_a_matching_durable_publish_intent_journal`. Flags stay `false`.

- **Gate C increment 5 — activation blockers (flag-off):**
  - **Inspector storage boundary (P1-01).** `ExtensionsInspectorService` no longer opens or
    rehashes the host slot path in the backend process: the exact sealed leaf is bind-mounted
    read-only into the networkless helper container (`inspect.rs` hashes before parsing) and
    only a strict receipt is accepted. Slot refusals map to typed refusals with no local
    fallback; unit tests assert no host-path open and a containerized topology whose store path
    is unreadable still inspects through the helper.
  - **Revocation must not block reduction (P1-03).** `ExtensionSlotSnapshot` carries each
    slot's recorded `digest`/`sizeBytes`, and `validateEnabledSet` requires current catalog
    approval only for actions that introduce or activate bytes (`install`, `update`, `enable`,
    `rollback`). Quarantine-only `disable`/`remove` accept a delisted outgoing release, use the
    recorded digest/length and custody orientation, skip the inspector gate and settle the slot
    without loading any bytes; reverse-dependency checks stay, and boot prestart still refuses
    any remaining enabled item lacking current approval. `ExtensionsCustodyService.run()`
    accepts only `intake|verify|journal`; `publish` is refused `INVALID_REQUEST` before any
    DB/FS work and `runPublish` is the sole publish entry (P2.4).
  - **Stopped target and complete anchored pre-state (P1-06).** Every publish action (not only
    update/remove) proves the exact stopped target twice: at worker dispatch
    (`ExtensionsD8Service.verifyStoppedTarget` → container id, managed/server labels, exited
    state with no live PID, restart policy `no`, real run tuple) and again at the custody
    publish boundary. The historical-receipt age/run exemption remains limited to the D-8
    backup evidence. Rust `publish` verifies the complete anchored live pre-state under its
    reservation before any rename: every expected sibling leaf (supplied as
    `FS_CUSTODY_EXPECTED_LIVE`) is hash/length/identity checked, and any unexpected name
    (including managed-looking `mp-<uuid>.jar`) or drift refuses pre-effect with a typed
    reason and zero live-tree change. Inspection proofs are re-validated through the strict
    inspector receipt parser against the derived publish target inside `runPublish` (the lock
    proves the receipt bytes, not caller-supplied fields) (P2.5).
  - **Coverage.** Unit: no-host-open/containerized inspector; transition matrix (delisted
    disable/remove/approved rollback refused activation); custody `run()` publish refusal,
    quarantine-only publish env/recorded digest, per-action Docker target refusal matrix and
    tampered-receipt matrix; Rust `publish_verifies_complete_anchored_prestate_before_mutation`
    (clean sibling, drifted sibling, unexpected managed name, missing sibling, missing env).
    PG16 e2e updated for reduction without inspector, fresh stopped-target proof including
    rollback, and dispatched target-proof refusals. Flags stay `false`; `SPEC.md`,
    `ROADMAP.md` and `roadmap.json` untouched.

- **Real worker effect dispatch, projection, effect-start freshness and quotas (increment 8,
  flag-off):** `fs-helper` extends the `custody` mode with one bounded `publish` verb driven
  only by the typed trusted-request payload (server/enrollment/op/package/release, expected
  digest+size, previous digest+size, action): it places verified bytes into the enrolled
  loader layout under fixed `mp-<packageId>.jar` names with root-managed ancestors and
  `0400`/`0600` leaf modes, atomically (`renameat2` exchange/no-replace, fsync of files and
  parents), writes the op journal phase in the same sequence, reverifies the retained store
  bytes before use (no inbox/archive/other-release fallback) and refuses traversal/symlink/
  magiclink/XDEV, unexpected entries, scratch, size/entry ceilings, byte mismatch/churn or a
  non-stopped target. Rollback restores the verified off-tree checkpoint. Typed receipts only
  (no paths/bytes). `ExtensionsEffectService` (`extensions-effect.service.ts`, registered in
  `ExtensionsModule`) runs the admitted operation through the real effect: claim → dispatch
  recheck → effect-time quota budget → `STAGED` + custody intake/journal → `PUBLISH_INTENT` +
  journal → live refresh-row recheck and 250 ms freshness at the `RUNNING` boundary → custody
  publish/rollback → post-effect prestart live-tree scan → terminal `SUCCEEDED` with the
  inventory projection (`server_extensions` release/digest/size/state/live leaf/predecessor
  binding, set revision bump) and coarse audit `server.extension.result` +
  `server.extension.operation.changed` event in the same transaction. Custody writes one
  `stage: 'custody'` audit row per verb; no digest, path or byte count enters audit/events.
  Proved no-change refusals settle `FAILED` with a typed reason; helper timeouts and
  post-verify failures fence `AMBIGUOUS EFFECT_UNCERTAIN`; terminal operations refuse replay.
  Migration `0041_sticky_toxin.sql` adds `refresh_row_id` (journal row 42). Admission enforces
  the DB-known subset (4 enrolled / 24 slots / 16 active JARs / 32 MiB JAR / 24 admitted
  operations per rolling day) and the effect path re-checks the DB-countable subset plus the
  host worker lane; refusals are pre-effect with zero helper/Docker calls. The 256
  loader-entry ceiling is enforced by the prestart helper scan of the live loader directory.
  Increment 8 itself passed `loaderEntries`, `projectUsed*` and `hostFree*` at the floor;
  Gate C increment 2 (below) replaced that with the measured storage probe. With the flags off
  the effect path performs zero DB/control/Docker/helper work. Tests: Rust
  `custody_publish_fixture.rs` (12 cases),
  `extensions-effect.spec.ts`, PG16 `extensions-gate-b-effect.e2e-spec.ts` (real
  bootstrap/runtime roles; only the Docker daemon/helper container boundary is mocked).

Not installed yet after Gate B + Gate C increments 1–3 (remaining, not claimed): a real Docker run of
the `storage-probe` helper container, a real kernel-enforced ext4 project-quota / `EDQUOT` drill
(needs root/loop-mount quota setup), and the independent gate review. The effect and worker
services still run against a mocked Docker daemon/helper-container boundary in PG16 e2e; Gate C
increment 3 (below) covers the real helper containers, the real inspector service and the typed
receipt/refusal mappings on the host. Gate C increments 1–2 (above) are implemented flag-off with
unit and PG16 e2e coverage; the storage probe now measures the design §4 host disk/inode floor and
the project quota at admission and at the effect boundary, but its own real helper-container and
quota-volume evidence is still open. The durable operator drain, the
`extensions-maintenance` command/de-enrollment/tombstone flow (increment 9), the gated
long-lived `extensions-worker` process with its loop/bounds/single-instance/shutdown and
error/timeout/leak sentinel coverage (increment 10), the PG17 e2e evidence plus real
helper-lock coexistence drill (increment 11) and the independent-review fixes (increment 12)
are implemented flag-off.

## Operator maintenance (`extensions-maintenance`, flag-off)

Version-matched, host-only runbook for design §2.1/§5/§6. There is **no HTTP endpoint and no
daemon**: the command is a one-shot process run from the repository checkout whose version
matches the database migrations (the runtime image ships only `dist/`, so run it on the host
checkout). Run custody verbs as root with a separate owner/break-glass database URL; never the
API/runtime role (the runtime role is refused `DATABASE_ROLE_INSUFFICIENT`).

```
EXTENSIONS_MAINTENANCE_DATABASE_URL=postgresql://<owner-role>:<password>@host:5432/<db> \
FS_DEPLOYMENT_ID=<installation-id> \
SERVER_EXTENSIONS_CONTROL_DIR=/var/lib/minepanel/extensions-v1/control \
SERVER_EXTENSIONS_STATE_DIR=/var/lib/minepanel/extensions-v1/state \
MC_DATA_BIND_SOURCE=/srv/mc-data \
bun run extensions:maintenance <verb> [flags]
```

| Verb | Flags | Authority and preconditions | Effect |
|---|---|---|---|
| `enroll` | `--server <uuid> --ticket <id>` | Server exists, DB `STOPPED`, supported pinned profile (`paper`/`fabric` + MC version), managed stopped container with `RestartPolicy=no`, existing data dir and **empty** loader dir (`plugins/`/`mods/`), valid control root + deployment marker + absent enrollment leaf, `<state>/<serverId>` absent, no DB enrollment/sets/slots, four-server ceiling. | Writes the host record with `recoveryHold: true` (`state: active`) first, then in one `7332` owner transaction inserts the enrollment (`recovery_hold: true`) and the baseline set revision and appends a `server.extension.resolve` audit (`kind: enroll`, `phase: hold`); a second transaction clears the DB hold and audits `phase: release`; finally the host record is rewritten with `recoveryHold: false`. An interrupted bootstrap stays fenced. |
| `rebaseline` | `--server <uuid> --ticket <id>` | Enrolled target with an `active` host record (hold allowed), DB `STOPPED`, stopped managed container, no active/unresolved operation, loader dir matching the DB enabled slots exactly (managed `mp-<uuid>.jar` leaf, no execute bit, size + SHA-256 match, no extra/disabled/removed files), valid state root. | New `bindingGeneration`, fresh container/data/loader binds, new set revision bound to the inventory; same host-hold → DB hold + audit (`kind: rebaseline`, `phase: hold`) → DB release + audit → host hold release. |
| `retire` | `--server <uuid> --ticket <id> --backup-id <uuid> --custody-dir <dir>` | De-enrollment **for deletion only**: active host record without hold matching the DB enrollment (id/profile/binding/container), DB `STOPPED`, stopped managed container, **no active/unresolved operation** (`ADMITTED/STAGED/PUBLISH_INTENT/RUNNING/AMBIGUOUS` refuse `OPERATION_ACTIVE`), a final same-server `SUCCEEDED` backup for the bound container with `started_at >= attestedAt` and `finished_at <= now`, empty loader dir, private `0700` custody destination, safe retained state tree. | Preflights the custody destination (no side effect on refusal), fsyncs the `retiring` host hold, moves `<state>/<serverId>` to `<custody-dir>/<serverId>/<retireId>/state` beside a `0400 evidence.json` (identity, backup id, ticket, `stateMoved`), then one owner transaction under `7332 → server row → operation rows FOR UPDATE` re-checks everything, deletes `server_extensions`, `server_extension_sets`, `server_extension_enrollments` (never operations/history/audit) and appends the `server.extension.resolve` `kind: retire` audit with the identity fields; readback is asserted after commit. `stateMoved` rename requires the custody directory on the same filesystem (`ESCROW_FAILED` otherwise). |
| `tombstone` | `--server <uuid> --ticket <id>` | Host record `retiring` with hold, no DB enrollment/sets/slots and no active operation, latest `server.extension.resolve` (`kind: retire`, `outcome: SUCCESS`) matching the record identity exactly. | Publishes the `retired` host record (`recoveryHold: false`) and appends a `phase: release` audit carrying `retirementAuditId`. The tombstone blocks start, restore, re-enrollment and recreation for that server ID and outlives server deletion; the delete fence then accepts a normal server delete. |
| `drain` | `[--limit <1..16>]` (default 4) | Effective extension write path enabled (`SERVER_EXTENSIONS_ENABLED` + `SERVER_EXTENSIONS_WRITES_ENABLED` + installed write path); while `EXTENSIONS_WRITE_PATH_INSTALLED=false` it refuses `WRITES_DISABLED` (exit 4) before any DB/Docker work. | Builds a minimal Nest application context (no HTTP/controllers/guards) with the backend extension services against the maintenance database URL and the host Docker socket, then runs `runExtensionsDurableDrain`: bounded claim/effect pass over resumable `ADMITTED` operations, followed by the bounded watchdog. See below. |

No path, digest, byte count, container ID, URL or credential is ever printed: success is one
JSON line (`ok`, `verb`, `serverId`/`enrollmentId`/`state`, or the bounded drain counters and
per-operation `{operationId, ok, state, stage, refusal}`), failures print
`{"ok":false,"verb":"…","refusal":"<CODE>"}` on stderr. Refusal classes and exit codes:

- `2` usage (`USAGE` + static reason: unknown verb, malformed/missing/duplicate flag, bad
  UUID/ticket/limit/custody dir);
- `3` policy/precondition (`CONFIG_REQUIRED`/`CONFIG_INVALID`, `CUSTODY_MISMATCH`,
  `DATABASE_ROLE_INSUFFICIENT`,
  `SERVER_NOT_FOUND`, `SERVER_NOT_STOPPED`, `PROFILE_UNSUPPORTED`, `TARGET_CHANGED`,
  `ALREADY_ENROLLED`, `NOT_ENROLLED`, `ENROLLMENT_MISMATCH`, `LOADER_DIR_INVALID`,
  `EXECUTABLE_INVENTORY_PRESENT`, `LOADER_INVENTORY_MISMATCH`, `OPERATION_ACTIVE`,
  `BACKUP_REQUIRED`, `INSUFFICIENT_RESOURCES`, `STATE_DIR_UNSAFE`, `ESCROW_INVALID`,
  `TOMBSTONE_PRESENT`, `RETIREMENT_REQUIRED`);
- `4` flag/write-path gate (`WRITES_DISABLED`);
- `5` environment/database/custody unavailable (`CUSTODY_NOT_ROOT`, `CUSTODY_UNAVAILABLE`,
  `DATABASE_UNAVAILABLE`, `TARGET_UNAVAILABLE`, `ESCROW_FAILED`, `READBACK_MISMATCH`,
  `IO_FAILED`, `UNKNOWN`).

**Authority and operator protocol.** Host operator uses root for custody and the separate
owner/break-glass DB connection for audited actions. Before any verb, fence ingress,
supervised/direct starts and stale workers, verify the exact stopped binding and files, and
preserve evidence; the command fsyncs every host change. Disagreement or interruption stays
fenced (no silent repair): a host record with hold and no DB row, a DB enrollment without a
host record, or a `retiring` record without committed retirement evidence all refuse further
progress until inspected. Only a positively absent leaf under a valid `enrollments/`
directory is `not enrolled`; a missing parent, mount or marker is `CUSTODY_UNAVAILABLE`.

**Durable drain (out-of-process).** `drain` is the durable operator drain for design §2.1/§6
rotation, kill-switch and rollback flows. One invocation is one bounded pass (no daemon, no
scheduler, no queue): it selects up to `--limit` pending `ADMITTED` operations that are
unclaimed or whose pre-intent lease expired (`ORDER BY created_at, id`), calls the existing
`executeOperation` path for each (claim → dispatch recheck → effect → terminal CAS with
audit/events as already documented), and then runs the bounded watchdog for any remaining
expired leases. Guarantees: every transition keeps its own `7332` advisory fence, CAS and
lease; the drain itself writes no SQL; a live lease is skipped; a post-intent
`PUBLISH_INTENT`/`RUNNING` attempt is never re-executed (the watchdog fences it `AMBIGUOUS
LEASE_EXPIRED`, only an audited operator disposition resolves it); terminal rows are never
selected or overwritten; a second pass is a no-op once rows are terminal. Invoke it with the
write-path flags enabled at the operator's decision time; monitor by the exit code, the JSON
counters (`examined/succeeded/failed/ambiguous/refused/remaining`, `watchdog`) and the existing
`server.extension.result` / `server.extension.operation.changed` rows. Under `7332` contention
the claim uses the bounded lock budget and reports a typed refusal instead of a duplicate
effect. The command composes its own application context; it is not a backend route or a
long-lived worker.

**Rollback and rollback-tree expectations.** `retire` leaves an offline rollback tree:
`<custody-dir>/<serverId>/<retireId>/evidence.json` (identity, backup id, ticket, timestamp,
`stateMoved`) plus `state/` with the moved retained bytes and journals (`0700` directories,
`0400`/`0600` files). Nothing restores that tree automatically: recovery is an operator
procedure (preserve it, verify against the current catalog/custody, reconstruct approved JARs
through normal stopped transitions under a matching recovery hold, or keep the target stopped).
The `retired` tombstone is not reversible by the panel: a re-run of `enroll` for that server
ID refuses `TOMBSTONE_PRESENT`; only an explicit operator decision with a new enrollment
identity can move forward, and the tombstone must never be deleted to clear a hold. Restoring
an older database snapshot does not clear fences: a restored DB enrollment without a matching
host record re-fences (`ExtensionQuarantined`), and a host `retiring`/`retired` record without
the committed evidence refuses. To roll back the code, follow design §6: close write intake,
drain/seal exact work with this command, restart with writes off (or both flags off), and keep
the enrollment/boot fences, owned proof/helper, schema and recovery tools until safe
disposition. Never run an older unfenced image while an enrolled or unknown target is
reachable.

**What stays flag-off.** Both boot flags remain `false`, `EXTENSIONS_WRITE_PATH_INSTALLED`
remains `false`, the operator-provisioned custody mount stays unprovisioned in
`docker-compose.yml`/`.env.example`, and `drain` refuses `WRITES_DISABLED` until enablement
evidence and explicit owner approval exist. Unit tests prove the verb/refusal/exit-code matrix
and the drain ordering/clamps/bounded stop; PG16 e2e proves enroll/rebaseline/retire/tombstone
against real bootstrap/runtime roles (runtime role refused for operator verbs, non-root refused
for custody), escrow/evidence tree, preserved operation history and the durable drain end to
end with the mocked Docker boundary (`SUCCEEDED` projection, AMBIGUOUS crash fencing, live
lease skip + resume, terminal immutability, `7332` contention, CLI exit codes and flag-off
gate). Real-Docker helper containers and the independent Argus review remain open Gate B
items; the gated long-lived worker process is increment 10 below.

## Extensions worker (`extensions-worker`, flag-off)

Host-only, version-matched long-lived worker process for design §6. It uses the same
operator environment and write-path gate as the maintenance command (owner/break-glass
`EXTENSIONS_MAINTENANCE_DATABASE_URL`, never the runtime role; `FS_DEPLOYMENT_ID`,
`SERVER_EXTENSIONS_CONTROL_DIR`, `SERVER_EXTENSIONS_STATE_DIR`,
`MC_DATA_BIND_SOURCE`/`MC_DATA_PATH`). While the effective extension write path is not
installed (`EXTENSIONS_WRITE_PATH_INSTALLED=false`) it refuses `WRITES_DISABLED` (exit 4)
before any database or Docker work, exactly like `drain`; both boot flags stay `false`.

```
bun run extensions:worker [--interval-ms <100..3600000>] [--jitter-ms <0..600000>] \
  [--limit <1..16>] [--passes <0..9999>]
```

- **Loop:** each pass is one `runExtensionsDurableDrain` call (bounded batch + bounded
  watchdog); the next pass starts only after `interval + jitter` (jitter must not exceed the
  interval), so an idle pass never spins. `--passes 0` (default) runs until a signal; a
  positive value bounds the loop. No queue, no new SQL, no schema and no second state machine.
- **Single instance:** a session advisory lock (PostgreSQL key `7333`) is held on a dedicated
  connection for the process lifetime. A second worker exits with the typed refusal
  `WORKER_ALREADY_RUNNING` (exit 3) before any pass; the lock is released on shutdown and
  automatically dropped if the process dies.
- **Shutdown:** `SIGTERM`/`SIGINT` stop the loop between passes so the in-flight pass settles
  its operation (resumable `ADMITTED` or terminal/`AMBIGUOUS`, never half-written). A restart
  after a crash does not duplicate an effect: terminal rows and live leases are never
  selected, and post-intent attempts fence `AMBIGUOUS LEASE_EXPIRED`.
- **Output and exit codes:** one JSON line on stdout
  (`ok`, `verb: "worker"`, `passes`, `examined`, `succeeded`, `failed`, `ambiguous`,
  `refused`, `remaining`, `watchdog`, `stopped`); refusals print
  `{"ok":false,"verb":"worker","refusal":"<CODE>"}` on stderr. Exit codes match the
  maintenance command: `0` ok, `2` usage, `3` policy/precondition (including
  `WORKER_ALREADY_RUNNING`, `DATABASE_ROLE_INSUFFICIENT`), `4` flag/write-path gate
  (`WRITES_DISABLED`), `5` environment/database unavailable (`DATABASE_UNAVAILABLE`,
  `UNKNOWN`). No path, digest, byte count, URL or credential is ever printed, and audit/event
  rows stay coarse (`action`/`from`/`to`/`reason`).
- **Gating:** keep both extension flags `false` and the custody mount unprovisioned. The
  worker is inert until enablement evidence and owner approval exist; it is a host process
  run from the repository checkout (the runtime image ships only `dist/`), not an HTTP route.

Suggested systemd unit (example only; do not enable while the flags stay off):

```ini
[Unit]
Description=MinePanel extensions worker (Item 14, flag-off)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/minepanel-backend
EnvironmentFile=/etc/minepanel/extensions-worker.env
ExecStart=/usr/local/bin/bun run extensions:worker --interval-ms 5000 --jitter-ms 1000 --limit 4
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=120
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target
```

The environment file carries the same operator variables as the maintenance runbook plus
`SERVER_EXTENSIONS_ENABLED=false` and `SERVER_EXTENSIONS_WRITES_ENABLED=false` until
enablement; never place the URL in a command line.

## Remaining gates (not started here)

- **Gate B:** flag-off write path — remaining work: real-Docker helper fixtures (inspector,
  custody publish, prestart scan, D-8 verify-pair and the storage probe) and the independent
  Argus review. Operations admission (increment 2), the service-level
  worker/dispatch/drain/watchdog enforcement (increment 3), the prestart verifier wiring
  (increment 6), the D-8 pair receipt + verification/checkpoint/rollback transitions
  (increment 7), the real worker effect dispatch with inventory projection, effect-start
  freshness and quota ceilings (increment 8), the operator `extensions-maintenance` command
  with its durable out-of-process drain (increment 9), the gated long-lived
  `extensions-worker` process with error/timeout/leak sentinel coverage (increment 10), the
  PG17 e2e evidence plus real helper-lock coexistence drill (increment 11) and Gate C
  increments 1–2 (inspector gate, sealed rollback, predecessor receipt, effect-boundary
  authorization, measured storage floors) are implemented behind the flag-off boot snapshot
  and do not by themselves complete Gate B.
- **Gate C:** controlled integration on disposable real Docker with exact digests, Caddy/TLS,
  backup/restore refusal and quarantined recovery drills, EDQUOT/same-FS probes (the
  kernel-enforced project-quota and byte/inode `EDQUOT` drill is still open; the storage probe
  measures usage and host free counters in-helper), crash/restart behavior, and the real
  helper-container fixtures of the wired pipeline.
- **Gate D:** operational/activation gates, host routing and isolation proof, load/soak
  measurements and explicit owner approval. Keep both flags `false` and the custody mount
  absent until then.
