# Servers Architecture

> Phase 1 — Docker module + Servers module.

---

## Overview

The NestJS backend manages Minecraft server containers via the Docker socket. Each MC server is an independent container spawned and controlled by the backend.

The socket path is configurable via `DOCKER_SOCKET` (default: `/var/run/docker.sock`). **Rootful Docker is the shipped default**; rootless Docker and Podman are optional host-local Unix-socket overrides. `DockerService` reads the path from `ConfigService` at startup, never hardcoded.

> **Implemented (Phase 1 slice):** socket connection, ping, hardened container create/start/stop/remove, container inspect, host RAM/CPU via `docker.info`, host disk via `fs.statfs`, server lifecycle endpoints (`ServersService`) with atomic CAS state transitions, resource guardrails, startup reconciliation, managed-container recovery, and RCON-aware graceful stop with player warning.
>
> **Implemented (Phase 1.5 Round 1):** server visibility (`OPEN`/`REQUEST`/`PRIVATE`), `ServerAccess` request/approval/revocation, MOD granular permissions (`PermissionsGuard` + `mod_permissions`), and lifecycle enforcement (`SERVER_LIFECYCLE`).
>
> **Deferred (Phase 3 slices):** container stats, log streaming, pluggable non-Docker RCON transports, and backend-managed RCON credential ownership. The Slice 1/2 console command broker exists behind `SERVER_CONSOLE_ENABLED=false`: ADMIN as before; MOD with a global or scoped `SERVER_CONSOLE_EXECUTE` grant on a visible target (see RCON below and `SPEC.md` §17.2.1).

```
NestJS backend
  └── DockerService (via Dockerode + /var/run/docker.sock)
        ├── creates containers  (itzg/minecraft-server image)
        ├── starts / stops / removes containers
        ├── inspects containers
        └── reads host info / disk space
```

---

## Docker Module

`DockerService` wraps Dockerode and exposes methods used by `ServersService`.

### Container config per server

| Setting          | Value                                                          |
|------------------|----------------------------------------------------------------|
| Image            | `itzg/minecraft-server`                                        |
| Network          | Shared managed bridge `minepanel_network` (env: `DOCKER_NETWORK`); Docker ICC enabled by default, per-server networks proposed |
| Volume           | `{MC_DATA_BIND_SOURCE}/{serverId}:/data`                         |
| Port mapping     | `{server.port}:25565`                                          |
| Memory limit     | `Server.memoryLimitMb` MB (min 512 MB)                         |
| Restart policy   | `unless-stopped`                                               |
| Container name   | `mc-{serverId}`                                                |
| Labels           | `minepanel.server-id={serverId}`, `minepanel.managed=true`     |
| Privileged       | `false` (hardcoded)                                            |
| Capabilities     | none (`CapAdd: []`, hardcoded)                                 |
| Env vars         | `EULA=TRUE`, `ENABLE_RCON=TRUE`, `TYPE`, `VERSION`, `MEMORY`, `MAX_PLAYERS`, `DIFFICULTY`, `MODE`, `ONLINE_MODE`, `VIEW_DISTANCE`, `ALLOW_FLIGHT`, `PVP`, `MOTD`, `SEED` |

> **The backend and Minecraft containers use two views of one physical data root.** Compose mounts `${MC_DATA_PATH_HOST}` read-only at the fixed backend path `/mc-data`, passes `MC_DATA_BIND_SOURCE=${MC_DATA_PATH_HOST}` to the backend, and the daemon binds the host source into each Minecraft container. `MC_DATA_PATH` is therefore the backend's container path; it is not required to equal the host bind-source spelling. This preserves host-path compatibility, including Docker Desktop paths.
>
> **Operator prerequisites:** the default host root is `$HOME/.minepanel/mc-data`. Existing installs can retain their location by setting `MC_DATA_PATH_HOST` to an absolute host path. Root-docker operators should pre-create and `chown` the root for the Minecraft container runtime user. On SELinux, label the directory per local policy — never embed `:Z` in `MC_DATA_PATH_HOST`.

### DockerService methods

Implemented:

```ts
createContainer(server: Server): Promise<string>   // returns containerId
startContainer(containerId: string): Promise<void>
stopContainer(containerId: string, stopTimeoutSeconds = 30): Promise<'stopped' | 'already-stopped'>
executeRconCommand(containerId: string, command: readonly string[]): Promise<void>
removeContainer(containerId: string): Promise<void>
inspectContainer(containerId: string): Promise<ContainerInspectState>
getHostInfo(): Promise<{ totalRamMb: number | null; cpuCount: number | null }>
getHostDiskInfo(): Promise<{ totalDiskMb: number | null; freeDiskMb: number | null }>
getHostFreeMemoryMb(): number | null   // node:os.freemem() floor to MiB
ping(): Promise<boolean>
```

Host metrics (`totalRamMb`, `usedRamMb`, `freeDiskMb`, `cpuCount`) are delivered to ADMIN WebSocket clients as the `system.stats` event every 10 seconds. See [docs/realtime.md](./realtime.md).

Deferred (future slices):

```ts
getContainerStats(containerId: string): Promise<ContainerStats>
streamLogs(containerId: string): Promise<Readable>
execCommand(containerId: string, cmd: string): Promise<string>
```

---

## Graceful degradation

If the Docker socket is unavailable at startup or becomes unreachable at runtime:

- `DockerModule` no longer exits the process; it logs a warning and continues.
- `GET /health` returns HTTP 503 with `{ status: 'degraded', docker: 'error' }`.
- Operational `DockerService` methods (create/start/stop/remove/inspect, host info) throw `ServiceUnavailableException('Docker daemon unreachable')`, which the global exception filter renders as HTTP 503 `{ statusCode: 503, message: 'Docker daemon unreachable' }`. `ping()` is the exception: it catches daemon failures and returns `false`, which drives `/health` to 503.
- Read-only DB endpoints (`GET /servers`, `GET /servers/:id`) continue to function normally.
- `getHostInfo` and `getHostDiskInfo` return `null` fields when the daemon or filesystem returns malformed/unreadable data instead of fabricating numbers.

---

## Servers Module (Phase 1 delivered)

`ServersService` owns the lifecycle state machine and resource guardrails. `ServersController` is a thin delegation layer.

### Endpoints

| Method | Path                                  | Auth         | Description                                  |
|--------|---------------------------------------|--------------|----------------------------------------------|
| POST   | /servers                              | ADMIN        | Create and start a new server                |
| GET    | /servers/requestable                  | JWT          | List REQUEST servers available to discover and request |
| GET    | /servers/:id                          | JWT          | Get single server details                    |
| POST   | /servers/:id/start                    | ADMIN \| MOD | Start a stopped server (needs `SERVER_LIFECYCLE`) |
| POST   | /servers/:id/stop                     | ADMIN \| MOD | Stop a running server (needs `SERVER_LIFECYCLE`)  |
| POST   | /servers/:id/restart                  | ADMIN \| MOD | Restart a running server (needs `SERVER_LIFECYCLE`) |
| POST   | /servers/:id/console/commands         | ADMIN \| MOD | Execute allowlisted console command (needs `SERVER_CONSOLE_EXECUTE`, flag `SERVER_CONSOLE_ENABLED`, SPEC §17.2.1) |
| DELETE | /servers/:id                          | ADMIN        | Delete server + remove container             |
| POST   | /servers/:id/request-access           | JWT          | Request access to a REQUEST server           |
| GET    | /servers/:id/my-access-request        | JWT          | Get own access request status                |
| GET    | /servers/:id/access-requests          | ADMIN        | List pending access requests                 |
| POST   | /servers/:id/access-requests/:userId/approve | ADMIN | Approve/assign access for a user    |
| DELETE | /servers/:id/access-requests/:userId  | ADMIN        | Reject pending request or revoke access      |

> MODs require the `SERVER_LIFECYCLE` permission (global or scoped to the server) for start/stop/restart, and `SERVER_CONSOLE_EXECUTE` for console commands; grants never grant visibility (hidden targets stay 404). ADMIN bypasses PBAC; ADMIN visibility is any non-CREATING server. See [access-control.md](./access-control.md) and SPEC §17.2.1.

### State machine

All transitions are conditional `UPDATE ... WHERE id AND expected_status RETURNING` (atomic CAS). A zero-row update means the claim was lost and the call returns the relevant 409 conflict without touching Docker.

```
STOPPED  ──start──► STARTING ──► RUNNING
RUNNING  ──stop──► STOPPING ──► STOPPED
RUNNING  ──restart──► STOPPING ──► STARTING ──► RUNNING
[CREATING / STARTING / STOPPING] ──Docker command with unknown outcome──► ERROR
ERROR    ──startup reconciliation──► RUNNING or STOPPED
```

- `CREATING` rows are not externally visible and are reconciled on startup.
- `ERROR` is a recoverable state: it records that a command may have changed reality and requires the next startup reconciliation to settle the truth by inspecting the container.

### Resource guardrails

Before any create/start/restart claim or Docker mutation:

- `MIN_FREE_DISK_MB` (default 2048) vs `getHostDiskInfo().freeDiskMb`.
- `MAX_MEMORY_RATIO` (default 0.90) vs `floor(getHostInfo().totalRamMb * ratio)`; the running aggregate of `memoryLimitMb` is recomputed under a Postgres advisory transaction lock (`pg_advisory_xact_lock(7332)`, distinct from the admin lock `7331`).
- Malformed config or null host measurements fail closed with 503 `Host resource information unavailable`.
- Genuine shortages return 422 `{ statusCode: 422, error: 'InsufficientResources', message, details: { resource, availableMb, requiredMb, totalMb } }`.

### Create server flow

```
POST /servers (ADMIN only)
  1. validate DTO and parse resource config
  2. preflight disk + memory checks
  3. under advisory lock: recompute allocation, insert CREATING row with ownerId from the auth context
  4. DockerService.createContainer(server) → containerId
  5. persist containerId conditionally (id + CREATING + containerId null)
  6. DockerService.startContainer(containerId)
  7. conditional CREATING → RUNNING
```

Compensation: if create returns an ambiguous result, a deterministic managed-container lookup (`mc-{serverId}` + `minepanel.managed`/`minepanel.server-id` labels) is used. Confirmed absent → delete the provisional row; confirmed present → attach the containerId and leave the row in `ERROR` for reconciliation; unconfirmable (daemon unreachable) → retain the `CREATING` row.

### Start server flow

```
POST /servers/:id/start
  1. fetch visible Server for the requester, 404 if absent/hidden/CreaTING
  2. 409 if not STOPPED; 409 'Server container is not provisioned' if containerId is null
  3. preflight disk + memory checks (excluding target server)
  4. under advisory lock: recompute allocation, CAS STOPPED → STARTING
  5. DockerService.startContainer(containerId)
  6. CAS STARTING → RUNNING
  7. ambiguous Docker failure → CAS STARTING → ERROR
```

Visibility and PBAC are enforced before any Docker call. A MOD without `SERVER_LIFECYCLE` on the server gets `403` from `PermissionsGuard`; a non-owner USER without visibility gets `404`.

### Stop server flow

```
POST /servers/:id/stop
  1. fetch visible Server for the requester, 404 if absent/hidden/CreaTING, 409 if not RUNNING
  2. parse STOP_WARN_SECONDS (default 30, range 0-300); malformed → 503, no mutation
  3. CAS RUNNING → STOPPING
  4. graceful stop helper:
       a. RCON exec rcon-cli say '§cServer closing in {warnSeconds} seconds...'
       b. if warning succeeded and warnSeconds > 0: wait warnSeconds
       c. RCON exec rcon-cli save-all
       d. wait 3s (bounded grace period, not a guaranteed durability flush)
       e. DockerService.stopContainer(containerId, 15)   // SIGTERM
     any RCON step fails → skip remaining RCON delays/commands → DockerService.stopContainer(containerId, 10)
  5. CAS STOPPING → STOPPED
  6. ambiguous Docker failure → CAS STOPPING → ERROR; known Docker rejection → restore RUNNING
```

Visibility and PBAC are enforced before any Docker call.

The bundled image manages its own RCON credentials for `docker exec rcon-cli`; no password is stored in the backend today. **RCON today:** graceful stop keeps using `ServersService.gracefulStopContainer` and the existing `DockerService.executeRconCommand` (fixed argv, output discarded, 10 s timeout) unchanged; the new console broker does not reuse that `Cmd` construction and adds no `User`, `--` or watchdog to the graceful-stop path. **Console broker (Slice 1/2):** `POST /api/servers/:id/console/commands` accepts exact `list` or `say <text>` commands behind `SERVER_CONSOLE_ENABLED=false` by default. ADMIN runs without a permission query; MOD needs a DB-fresh global or scoped `SERVER_CONSOLE_EXECUTE` after visibility (the grant never grants visibility: hidden targets stay 404, visible without grant 403, revocation applies to the next request and pre-start recheck). The broker revalidates the fresh principal and visibility/state; immediately before start it repeats the shared target/fence locks and decides the final role/status/visibility/action-grant/access-expiry policy as one fresh narrow SQL snapshot, commits that decision together with `server.console.dispatch`, records monotonic time immediately before the policy query, and at the single `exec.start` call edge requires the acknowledged commit, an unexpired access credential and at most 250 ms since that timestamp including the final runtime check. Late or uncertain confirmation returns not-started with no automatic redo; revocation committed before the snapshot denies, while revocation between snapshot/commit and start may allow one already-confirmed start (documented bounded residual). After reply, with the ticket still held, the broker reruns fresh caller policy before releasing output: hidden/absent `404`, visible revoked role/permission/recovery `403`, expired session `401`, uncertain policy `503`, known target drift `409`; output/names are discarded with no payload/log/audit leak or success event, the pre-start dispatch audit is preserved, and a best-effort `server.console.execute` FAILURE (`reason: 'result_withheld'`, `phase: 'finished'`) is recorded only when terminal exit is proven, never claiming the command did not run. The broker then runs one fixed non-root `docker exec` argv (`User: 1000:1000`, `timeout -k 1s 7s`, single argument after `--`) with a 10 s budget and bounded multiplex output, and commits terminal `server.console.execute` + `server.console.completed` only after verified exit 0. **Availability and retry semantics (unknown/drain hold):** the 10 s cooldown is a minimum, not a release guarantee. Every enabled ticket is single-use and every terminal result carries an opaque `ExecutionReceipt` bound to the exact ticket, server, reservation generation, process epoch, run identity, exec ID (when created) and inspection sequence. Missing, forged, mismatched, stale or regressing receipts never release capacity. An unknown start keeps the affected server and its charged slot beyond 10 s until verified drain proof arrives (a strictly newer terminal inspection for the exact exec) or a safe operator disposition is completed, whichever is later; no automatic retry or daemon polling loop runs, and late results are discarded. While held: same-server retries and conflicting lifecycle/backup/restore/filesystem/scheduled-backup claims return `409` (`409 ConsoleBusy` at the console; existing domain busy envelopes elsewhere); exhausted slots return `429 RATE_LIMITED` **without** a finite `Retry-After`; the per-user/global rate window keeps its finite `Retry-After`; ownership, shutdown and boot barriers remain `503`. Best-effort failure audit stays `phase: 'unknown'` and no terminal-success audit or success event is emitted when proof later arrives. Operational warnings/metrics are `start_outcome_unknown`/`drain_hold` with bounded lane/reason/minimum-elapsed labels only (never command, output, IDs, server/exec identity or liveness claims). Streaming log/console subscriptions and TCP RCON remain deferred to later slices; backend credential ownership is still undecided.

#### Console unknown/drain-hold incident drill

There is **no API reset, force-unlock or automatic force-stop**. The 10 s minimum is not an availability SLO; do not promise callers that 10 s frees the server.

1. Confirm the affected server is returning `409 ConsoleBusy` (or `429 RATE_LIMITED` without `Retry-After` when held slots exhaust capacity) and inspect the bounded `start_outcome_unknown`/`drain_hold` warning plus the best-effort `server.console.execute` failure row (`phase: 'unknown'`). Do not treat elapsed time, a process restart, a stream EOF, a watchdog exit or same-ID container restart as drain proof.
2. Fence all old invocations of that exact backend/target (no overlapping replicas or old binary writes). Obtain verified terminal proof for the recorded exec, or independently invalidate that exact old binding's authority to start (for example verified removal of that exact old container/run, not a same-ID restart). Preserve game data.
3. Only after verified drain or exact-binding invalidation, perform a supervised single-process re-entry (one backend process against the database; the boot barrier still applies to pre-existing targets). Never retarget a replacement or replay the command.
4. Rollback to an older unfenced binary only after verified drain and exclusive ownership. Keep the `ExecutionReceipt`/hold semantics in place; no public endpoint is added for clearing holds.

#### Console authority-lifetime notes

- A late (`>250 ms` from the policy query timestamp) or uncertain start confirmation fails closed as not-started (`503` state/authorization refusal; no `exec.start`, no automatic retry). Re-issue the command as a new request after confirming the session/authority state.
- `result_withheld` (`phase: 'finished'`) means the command's terminal exit was proven but its output was not released because the caller policy changed or became uncertain after reply; console effects are not rolled back and the success audit/event are not written. Treat it like any other completed command whose output was withheld.
- Revocation committed before the final policy snapshot denies the start. A revocation committed after that snapshot but before `exec.start` may still allow that one already-confirmed start; it does not authorize any later request and the after-reply policy rerun still withholds output.
- `401` at start/reply means the trusted access credential expired; `403` means visible but role/recovery/action-grant revoked; `404` means hidden/absent (indistinguishable); `503` means uncertain policy; `409 ConsoleTargetUnavailable` means known target drift. No operator reset exists for withheld output or expired authority.

### Restart server flow

```
POST /servers/:id/restart
  1. fetch visible Server for the requester, 404 if absent/hidden/CreaTING, 409 if not RUNNING
  2. parse STOP_WARN_SECONDS (default 30, range 0-300); malformed → 503, no mutation
  3. CAS RUNNING → STOPPING
  4. graceful stop helper (same sequence as stop)
  5. re-run disk + memory admission (excluding target server)
  6. CAS STOPPING → STARTING
  7. DockerService.startContainer(containerId)
  8. CAS STARTING → RUNNING
  9. stop-phase ambiguous failure → ERROR; post-stop admission/start failure → STOPPED
```

Visibility and PBAC are enforced before any Docker call.

Restart never uses the Docker restart primitive; it always stops the container first and only admits the start phase after `stopContainer` confirms the container is stopped.

### Delete server flow

```
DELETE /servers/:id (ADMIN only)
  1. fetch visible Server for the requester, 404 if absent/hidden/CreaTING, 409 if not STOPPED
  2. CAS STOPPED → STOPPING
  3. if containerId is set, DockerService.removeContainer(containerId)
  4. DELETE FROM servers WHERE id AND status = STOPPING
  5. remove failure: inspect container — confirmed absent → delete row;
     confirmed running → ERROR (reconciliation heals); unconfirmable → ERROR, keep row
```

Visibility is enforced before any Docker call. ADMIN-only route; no PBAC permission applies.

### Startup reconciliation

On module init the backend queries every non-STOPPED row (`CREATING`, `STARTING`, `RUNNING`, `STOPPING`, `ERROR`), inspects all known containers in parallel, and falls back to the managed-container lookup for rows with a null/stale `containerId`. If any inspection reports daemon unavailability, a single degraded-startup warning is logged and **no** reconciliation writes are made in that pass.

Every reconciliation write compares the full observed snapshot (`status`, `containerId`, `updatedAt` as read) and sets `updatedAt = now()` in the database, so a later lifecycle transition cannot be overwritten.

> **Phase 1 single-process invariant:** exactly one backend process performs startup reconciliation before serving requests. This is what allows the enum-only forward migration (`ALTER TYPE ... ADD VALUE 'CREATING'`) to be safe during rollout.

### Deferred to later slices

- Per-container stats, log streaming, and real-time container events (host `system.stats` is delivered — see [docs/realtime.md](./realtime.md)).
- Streaming console/log subscriptions (after D-6) and optional TCP RCON remain deferred. The Slice 1/2 console command broker is implemented behind `SERVER_CONSOLE_ENABLED=false` by default: ADMIN as before, MOD with a global or scoped `SERVER_CONSOLE_EXECUTE` grant and visible target (a grant never grants visibility; hidden targets stay 404).
- Backups, world/version management, and delayed volume cleanup.

---

## Server Model (Drizzle schema)

The authoritative, column-complete definition of `servers` — every column, type, default and
constraint, including `memoryLimitMb`, `onlineMode`, `viewDistance`, `allowFlight`, `motd`,
`levelSeed`, `rconPassword` and the unused-by-code columns — is [`SPEC.md`](../SPEC.md) §6.1, backed by
`src/db/schema.ts`. Do not mirror the table here; the schema moves and this document would silently
drift.

Fields with product-level meaning beyond the schema:

| Field | Note |
|-------|------|
| `provider` | `VANILLA` \| `PAPER` \| `PURPUR` \| `FABRIC` \| `FORGE`; passed to the container as itzg `TYPE` |
| `version` | Minecraft version string, passed to the container as `VERSION` |
| `port` | Unique host port; must fall within `MC_PORT_MIN`–`MC_PORT_MAX` |
| `containerId` | Set only after a successful Docker create; null while unprovisioned |
| `status` | Lifecycle state machine (§State machine above) |
| `accessType` | `OPEN` \| `REQUEST` \| `PRIVATE` — the visibility model |
| `ownerId` | Records the creator; confers **no** visibility or ownership rights |
| `worldPath`, `rconPassword` | Exist in the schema but are never written by any code path |

---

## GET /servers — Filtering by access

The list endpoint applies the same visibility predicate to both the row query and the count:

```sql
status != 'CREATING'
AND (
  role = 'ADMIN'
  OR accessType = 'OPEN'
  OR EXISTS (
    SELECT 1 FROM server_access
    WHERE userId = :principalId
      AND serverId = servers.id
      AND status = 'APPROVED'
  )
)
```

- **ADMIN** → sees all non-CREATING servers.
- **MOD / USER** → sees only:
  - servers with `accessType: OPEN`
  - servers where they have an approved `ServerAccess` record

`CREATING` rows are never visible. Hidden, absent, or provisional targets always return `404 'Server not found'` — never `403` — so access type and existence are not disclosed.

The total returned matches the filtered row set. Pagination (`limit`/`offset`) is applied after filtering and ordering by `createdAt, id`.

---

## Environment Variables

| Variable       | Description                          | Default                      |
|----------------|--------------------------------------|------------------------------|
| DOCKER_SOCKET  | Path to Docker socket                | /var/run/docker.sock         |
| DOCKER_NETWORK | Docker network for MC containers     | minepanel_network            |
| MC_DATA_PATH_HOST | Host data root (compose only) | $HOME/.minepanel/mc-data |
| MC_DATA_PATH   | Backend container path for read-only admission checks | /mc-data |
| `MC_PORT_MIN`    | Minimum allowed MC server port       | 25565                        |
| `MC_PORT_MAX`    | Maximum allowed MC server port       | 25665                        |
| `STOP_WARN_SECONDS` | Graceful shutdown warning seconds (0-300) | 30                     |
| `SERVER_CONSOLE_ENABLED` | Console broker flag (exact `true`/`false`; default off) | `false` |
