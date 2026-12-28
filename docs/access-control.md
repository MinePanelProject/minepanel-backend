# Access Control Architecture

> Phase 1.5 Round 1 — per-server authorization spine shipped.

---

## Overview

Access control in MinePanel operates at two independent levels:

1. **Panel account** — global, open registration. One account per panel instance.
2. **Server access** — per-server, controlled by the admin.

These are separate concerns. A user having a panel account does not automatically grant access to any specific server.

---

## Guard Pipeline

Every HTTP request passes through guards in this order:

```
CsrfOriginGuard  → validates Origin on mutating requests
JwtAuthGuard     → validates access token, sets req.user = { id, username, role }; carries verified token expiry separately on the request for foreground brokers (console/future lane)
RolesGuard       → checks @Roles(): ADMIN bypasses, USER gets 403 on admin routes
PermissionsGuard → for MOD: checks mod_permissions table against @RequiresPermission()
ThrottlerGuard   → rate limiting
```

- `CsrfOriginGuard` rejects cross-site mutating requests that present an Origin header not matching the canonical frontend origin or the API's own origin.
- `JwtAuthGuard` also enforces current `status` and `role` by re-reading the user row on every verification; PENDING/BANNED users are rejected here, and a `mustChangePassword` temporary token is restricted to the password-change endpoint. DB-unavailable failures fail closed to `401`.
- `RolesGuard` passes routes with no metadata. ADMIN bypasses any `@Roles()` list. Missing principal or non-matching role gets `403`.
- `PermissionsGuard` passes routes with no `@RequiresPermission()` metadata. ADMIN bypasses. MOD users get one indexed existence query against `mod_permissions` (global `server_id IS NULL` or scoped to `request.params.id`). DB failures fail closed to `503 ServiceUnavailableException('Permission check unavailable')`.
- `ThrottlerGuard` applies global rate limits last.

---

## Server Access Model

Each server has an `accessType` field:

| accessType | Behaviour                                                  |
|------------|------------------------------------------------------------|
| `OPEN`     | All authenticated panel users can see and access it        |
| `REQUEST`  | User submits a request, admin approves before access       |
| `PRIVATE`  | Only users explicitly assigned by admin can see/access it  |

### ServerAccess table

Links users to servers for `REQUEST` and `PRIVATE` servers.

| Field      | Type     | Notes                                              |
|------------|----------|----------------------------------------------------|
| id         | String   | UUID PK (Drizzle `crypto.randomUUID()` default)    |
| userId     | String   | FK → User (cascade delete)                         |
| serverId   | String   | FK → Server (cascade delete)                       |
| status     | Enum     | PENDING \| APPROVED                                |
| createdAt  | DateTime | request timestamp                                  |
| approvedAt | DateTime | set atomically on approval (null for PENDING)      |

A total CHECK enforces: `(status='PENDING' AND approvedAt IS NULL) OR (status='APPROVED' AND approvedAt IS NOT NULL)`.

For `OPEN` servers no row is needed — visibility is implicit.
For `REQUEST`/`PRIVATE` servers, a row with `status: APPROVED` is required for visibility and PBAC.

### Request flow (REQUEST servers)

```
user    →  POST /servers/:id/request-access
server  →  creates ServerAccess row with status: PENDING (insert-on-conflict, race-safe)
admin   →  GET /servers/:id/access-requests  (sees pending list)
admin   →  POST /servers/:id/access-requests/:userId/approve
server  →  updates status to APPROVED atomically
user    →  can now see and access the server
```

- `POST /:id/request-access` returns `409` for admins, `OPEN` servers, duplicate pending requests, and already-approved rows; returns `404` for PRIVATE servers (non-disclosure).
- `GET /:id/my-access-request` returns the user's own projection or `404` (no row / OPEN server / PRIVATE server hidden).
- `GET /:id/access-requests` (ADMIN) lists pending requests joined to sanitized user fields; `409` for non-REQUEST servers.
- `POST /:id/access-requests/:userId/approve` (ADMIN) approves an existing PENDING row, or for PRIVATE servers inserts an APPROVED row; `404` when no request exists on a REQUEST server, `409` when already approved.
- `DELETE /:id/access-requests/:userId` (ADMIN) deletes the row (reject or revoke); `404` when no row exists.

All state transitions are race-safe: the write uses `INSERT ... ON CONFLICT DO NOTHING RETURNING` or a conditional `UPDATE ... WHERE status='PENDING'`, and zero-row results trigger a re-read before returning any conflict/not-found response.

---

## MOD Granular Permissions (PBAC)

Simple role checks are insufficient for MODs — an admin needs to assign specific capabilities per MOD, optionally scoped to a specific server.

### Permission enum

```
SERVER_LIFECYCLE      // start, stop, restart servers
SERVER_CONFIG         // modify server settings (future route)
SERVER_CONSOLE_EXECUTE // execute allowlisted console commands (list/say) via the broker; never grants visibility
SERVER_CONSOLE_READ    // reserved for read-only console/log streaming; grantable via existing endpoints, unused until streaming lands (SPEC §17.2.2)
PLUGIN_MANAGEMENT     // install/remove plugins (future route)
WHITELIST_MANAGEMENT  // whitelist management (inventory existing grants before activation; no auto-grant)
SERVER_PLAYER_ROSTER_READ // read online roster (MOD, assignable explicitly; never auto-granted)
SERVER_PLAYER_BAN         // persistent native ban with fixed reason MinePanel (MOD, explicit grant only)
SERVER_PLAYER_PARDON      // persistent native pardon (MOD, explicit grant only)
SERVER_PLAYER_KICK        // transient kick (MOD, explicit grant only)
USER_MANAGEMENT       // view/manage users assigned to a server (future route)
FILE_MANAGER          // reserved enum only, no route in this round
```

### ModPermission table

| Field      | Type     | Notes                                             |
|------------|----------|---------------------------------------------------|
| id         | String   | UUID PK                                           |
| userId     | String   | FK → User (role must be MOD; cascade delete)      |
| permission | Enum     | see above                                         |
| serverId   | String?  | FK → Server (null = global; cascade delete)       |
| createdAt  | DateTime |                                                   |

Unique constraints:
- `(userId, permission)` where `serverId IS NULL` (partial unique index)
- `(userId, permission, serverId)` for scoped grants

Redundant global+scoped rows are allowed and combine with logical OR.

### Admin management endpoints

| Method | Path                                | Auth  | Description                              |
|--------|-------------------------------------|-------|------------------------------------------|
| GET    | /admin/users/:id/permissions        | ADMIN | List grants for a user                   |
| POST   | /admin/users/:id/permissions        | ADMIN | Grant a permission (global or scoped)    |
| DELETE | /admin/users/:id/permissions/:permId| ADMIN | Revoke a grant (IDOR-safe via userId)    |

Grants are serialized under `LAST_ADMIN_LOCK_KEY` (7331); the target user must exist and have role `MOD`; a non-null `serverId` must reference an existing server. Duplicate exact-scope grants return `409` (including concurrent attempts). Revocation deletes `WHERE id AND userId`, preventing cross-user revocation.

### Role transition invariant

`AdminService.updateRole` deletes **all** `mod_permissions` rows for the user in the same transaction as the role change, under the same `LAST_ADMIN_LOCK_KEY`. This keeps grants aligned with the user's actual role. PENDING/BANNED status changes do not delete grants — `AccessTokenService` already blocks those users.

### Usage in code

```ts
@Roles('ADMIN', 'MOD')
@RequiresPermission('SERVER_LIFECYCLE')
@Post(':id/start')
async startServer(...) {}
```

Guard logic for a MOD hitting this route:
1. `RolesGuard` — role is MOD, passes
2. `PermissionsGuard` — checks `mod_permissions` table for `{ userId, permission: SERVER_LIFECYCLE }`
   - If `serverId` is null → permission applies to all servers → allow
   - If `serverId` matches `request.params.id` → allow
   - Otherwise → 403

The console command route (`POST /api/servers/:id/console/commands`) carries `@Roles('ADMIN', 'MOD')` and `@RequiresPermission('SERVER_CONSOLE_EXECUTE')`, but also `@DeferPermissionCheck()`: the global guard skips it so the broker can evaluate visibility first. The broker reuses the same DB-fresh `hasModPermission` lookup after visibility: hidden `REQUEST`/`PRIVATE` targets return 404 (no disclosure), visible targets without the grant return 403, and global/scoped `SERVER_CONSOLE_EXECUTE` grants allow the command only on accessible targets. A grant never grants visibility, and `SERVER_LIFECYCLE`/`SERVER_CONFIG`/`ownerId` never substitute for it.

---

## User Account Status

`User.status` is enforced by `AccessTokenService.verify` on every authenticated request. A banned or pending user is rejected even if their JWT is valid.

| Status  | Behaviour                                    |
|---------|----------------------------------------------|
| ACTIVE  | Full access                                  |
| PENDING | `403 { error: 'AccountPending' }`            |
| BANNED  | `403 { error: 'AccountBanned' }`             |

Registration defaults to `ACTIVE` unless `REQUIRE_ADMIN_APPROVAL=true`, in which case new users start as `PENDING`.

---

## Minecraft Account Linking

Item 12 Microsoft Minecraft account linking is **Gate B implemented, flag-off**
(`MINECRAFT_ACCOUNT_LINKING_ENABLED=false`, `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false`):
local persistence/self-service plus the Microsoft proof flow, cookie-independent callback, return
receipt, preview and confirm behind provider-local configuration. Effective provider intake is
accepted only when both flags are exactly `true` and the provider config validates; no real
provider call, credential or enablement is claimed. See
[docs/minecraft-account-linking.md](./minecraft-account-linking.md) for the exact contract.

The legacy `users.minecraftUUID`, `minecraftName` and `minecraftVerified` fields remain in the
public projection (`minecraftVerified=false`) and are **not** Item 12 authority; no code writes
them and they never count as proof. Offline UUID linking belongs to Item 13 and remains separate.

---

## Offline player UUID linking (Item 13, flag-off)

Item 13 records one self-asserted, server-local offline Java name/UUID claim per MinePanel account
per eligible server behind `MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED=false`,
`MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED=false` and an empty
`MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS` allowlist. It is not Microsoft/Java profile proof,
not MinePanel identity and grants no permission: it never reads or mutates native rosters,
whitelists, bans, ops, worlds, player data or telemetry, and does not drive moderation, recovery,
de-duplication, login or telemetry attribution. Item 12 `microsoft_java` evidence and Item 13
`offline_self_asserted` claims are separate namespaces (tables, DTOs, intents, audit/events,
flags); equal name/UUID across them triggers no merge, conflict, disclosure or fallback, and
legacy `users.minecraftUUID/minecraftName/minecraftVerified` never participate in Item 13
uniqueness or proof.

Authorization stays own-only for every role: ACTIVE ADMIN, MOD and USER manage only their own
rows with access+refresh cookies, no forced recovery, fresh local step-up (current password bcrypt
or, for passwordless linked Google accounts, a fresh nonce-bound ID token; live TOTP when
enabled) and an exact staged-intent confirmation bound to the live user, refresh row, boot epoch
and two-minute expiry. Target admission needs the DB-current server to be in the boot allowlist,
`VANILLA` `1.21.1`, `online_mode=false` and `RUNNING`/`STOPPED`, on top of the existing server
visibility rule (ADMIN every non-creating server; MOD/USER `OPEN` or own `APPROVED` access; MOD
grants and ownership never substitute). Hidden or absent targets share `404`; visible ineligible
targets and closed intake are `409 OfflinePlayerLinkUnavailable`; own stale incarnations are
`409 OfflinePlayerLinkChanged`; a foreign reservation is one generic `409 OfflinePlayerLinkConflict`
without owner, name or subtype. Own claims stay listed and unlinkable after visibility or
enrollment loss, with the server ID redacted to `null`. ADMIN has no list/search, force-link,
verify, override or transfer API; support removals and user erasure are version-matched
break-glass SQL runbooks only.

The whole subtree `/api/me/offline-player-links` (GET read, POST prepare, POST confirm) is gated
by the master flag: off returns a uniform bodyless no-store `404` before parsing/auth/DB with no
feature job; `/api/info` exposes `capabilities.identity.offlinePlayerUuidLinking` additively next
to Item 12 and Swagger lists the routes only with the master flag on. Full contract, errors,
persistence, evidence, budgets and runbooks: [docs/offline-player-uuid-linking.md](./offline-player-uuid-linking.md).

## Extensions (Item 14, flag-off)

Item 14 plugin/mod management is behind boot-only `SERVER_EXTENSIONS_ENABLED=false` and
`SERVER_EXTENSIONS_WRITES_ENABLED=false` (exact `true`/`false`; invalid disables with a static
warning). Gate A installs the flag-off contract: schema/grants, host custody reader, pre-parser
ingress, ADMIN-only read routes and reciprocal fences. Gate B implements the flag-off write path
behind the boot snapshot: `POST /api/servers/:id/extensions/operations` admission, the
worker/effect state machine, networkless inspector/custody/prestart/D-8 helper boundaries, the
operator `extensions-maintenance` command and the `extensions-worker` process; Gate C
increment 1 wires the mandatory inspector gate, sealed-checkpoint rollback, the preserved
predecessor receipt and the effect-boundary authorization check; Gate C increment 2 adds the
measured design §4 storage floors. `EXTENSIONS_WRITE_PATH_INSTALLED=false` keeps effective
writes disabled in shipped config, so no effective write path/enrollment exists and every
mutation shape is still a bodyless `no-store` `404` even if the writes flag is requested.

Authorization is **ADMIN only**, even for reads and mutations, with the existing DB-current
ACTIVE/non-recovery authority and shared visibility ordering (`queryCallerPolicySnapshot`, no
MOD permission): hidden/absent/`CREATING` targets share `404`, visible non-ADMIN is `403`,
missing auth `401`. `PLUGIN_MANAGEMENT` (existing MOD permission) is inert for these routes, as
are ownership, roles, server access rows, native privileges, lifecycle, RCON and file-manager
grants; no later delegation is implied. When a test snapshot enables the write path, the
mutation route additionally requires a live matching refresh cookie (`RefreshSessionVerifier`,
invalid/expired → `401`) before DB-fresh ADMIN/visibility and canonical UUID `Idempotency-Key` /
strong `If-Match` admission; authorization ordering remains hidden/absent `404` before non-ADMIN
`403` and the same transaction records `server.extension.intent` + `operation.changed`.

The effect boundary re-checks that authority: the dispatch authorization record must be at most
250 ms old at the effect start and again immediately before the publish helper container is
created, and the admission's live `refresh_tokens` row is re-read there — a delayed dispatch
refuses `CATALOG_STALE`, a revoked/expired session refuses `AUTHORITY_LOST`, both as proved
pre-effect `FAILED` settlements with zero Docker/FS effect. Role, session or catalog changes
after dispatch do not cancel an already-started effect. The design §4 storage gate is also a
refusal before any write: a measured host floor or project-quota failure refuses admission
`422 InsufficientResources`, and an unmeasurable filesystem (unsupported counters, missing
helper/mounts, invalid receipt) refuses `503 ExtensionUnavailable`; nothing is persisted and no
audit/event row is written for either refusal.

`GET /api/servers/:id/extensions` returns only the bounded committed inventory and approved
release projections (no digest/path/source), and
`GET /api/servers/:id/extensions/operations/:operationId` is same-server and same-actor only
(no admin browse/recovery). The `/api/servers/:id/extensions` subtree is intercepted before body
parsers/auth/throttle/DB/Docker; while master is off it is a uniform bodyless `no-store` `404`
with zero route-attributable work, and `/api/info` omits `capabilities.servers.extensions`
(advertised only when master is on; `writes` is the effective flag, `false` in shipped config).

Reciprocal fences block conflicting work on an active extension operation (lifecycle start/
restart, restore-owned start, manual/scheduled backup, restore, file enrollment/create/delete,
RCON reserve/start, reconciliation, delete) and restore/file/delete refuse any enrolled target or
host/DB mismatch; a `retired` host tombstone plus `server.extension.resolve` (`kind: 'retire'`)
audit is required for server delete. Enrolled targets run the real prestart verifier at
start/restart (hoisted preflight before the stop, stopped-tree scan after it, final
host/catalog/Docker/authority recheck before Docker start) with typed refusal codes; custody
holds, non-active records and host/DB disagreement still refuse fail-closed even with the
extension flags off. Positively unenrolled targets keep their existing behavior apart from
bounded enrollment lookups. Full contract, flags, custody layout, ingress/limits, proof seams
and remaining Gates B–D: [docs/extensions.md](./extensions.md).

---

## Key IDs

- `LAST_ADMIN_LOCK_KEY` = 7331 (role/status transitions + mod permission grants)
- `LIFECYCLE_LOCK_KEY` = 7332 (server create/start/restart resource admission)
- Migration lock = 7333 (database migrations)

Total DB outage behaviour is unchanged: `JwtAuthGuard`/`AccessTokenService` fail closed to `401` because current role/status cannot be verified without the database.

## Player telemetry permission

`SERVER_PLAYER_TELEMETRY_READ` grants a MOD read access to the default-off
player telemetry summary/events routes for the exact server or globally where
the grant is global. ADMIN does not require the grant; visibility is still
resolved before the grant. The value is additive in migration 0013 and is
grantable through the existing ADMIN endpoints.

## Player management read permissions (B2.2)

`GET /api/servers/:id/player-management/online` (`roster.list`) requires a visible
target and either ADMIN or MOD with a global/exact `SERVER_PLAYER_ROSTER_READ` grant.
`GET /api/servers/:id/player-management/whitelist` (`whitelist.list`) is **ADMIN-only**
in this increment: existing `WHITELIST_MANAGEMENT` rows do not authorize either route
and grant no visibility; legacy global/scoped grants are not modified and their
Aether/operator inventory and disposition remain a pending gate before any future MOD
activation. Console/telemetry/lifecycle grants and server ownership never substitute.
Visibility is resolved DB-fresh before grant decisions, and hidden/absent targets share
`404`; visible targets without a permitted role/grant return `403`. Both routes share a
provisional in-process HTTP budget (6 charged attempts/min per `req.user.id`, 12/min per
client host/IP from trusted-proxy `req.ip`, bounded 1,024-bucket maps, fixed monotone
60 s windows, fail closed to the next clean window when full, no durable quota), charged
after the global guards and before any service DB/proof lookup. Exhaustion returns fixed
`429 RATE_LIMITED / Too many requests` with `Retry-After`, no-store and applicable route
CORS exposure, without service/DB/proof/Docker lookup. This budget is separate from the
global Nest IP throttle and B1 lane capacity holds; the latter omits `Retry-After` because
release time is not reliable. Both flags remain `false` pending the merge/enablement gates.
