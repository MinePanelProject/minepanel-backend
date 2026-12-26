# MinePanel — Project Specification

## 1. Document purpose, authority and status legend

This document is the authoritative, internally consistent source of truth for the MinePanel project: product vision, intended behavior, accepted architecture, accepted implementation backlog, future proposals and open decisions. When this specification disagrees with any other repository document, this specification wins.

**Implementation truth vs normative contract.** The two are separate authorities and neither silently overwrites the other:

* **Currently implemented behavior** is evidenced by production code, database migrations and schema, automated tests, and runtime/deployment configuration — in that order of specificity.
* **Intended product contracts, invariants and required behavior** are defined by this document.

The code tells us what the system currently *does*; this specification tells us what the system is *required* to do. When they conflict, the discrepancy MUST be investigated and classified as exactly one of: an implementation defect; an intentionally changed contract that requires a specification update; a stale or incorrect specification; or an unresolved discrepancy. Never rewrite this specification merely because the code currently behaves differently, and never treat an implementation as correct merely because it exists. Equally, never state that specification behavior is implemented without implementation evidence.

**Canonical document set for this repository.** Each file has exactly one responsibility; do not duplicate one file's content into another.

| Document | Owns |
|----------|------|
| `SPEC.md` (this file) | Contract-level truth: intended observable behavior, invariants, status markers, decisions, security requirements |
| `ARCHITECTURE.md` | How the **current** implementation satisfies this specification (structure, flows, boundaries); it must track the actual codebase |
| `ROADMAP.md` | Future/planned work: what is next, committed, conditional or exploratory, with dependencies and acceptance conditions. It is never evidence that functionality currently exists |
| `DEVELOPMENT.md` | The **current** development, build and validation workflow |
| `AGENTS.md` | Coding-agent working rules and red lines |
| `roadmap.json` | Machine-readable published projection of `ROADMAP.md`, consumed by the website |

§16 and §17 below state contract-level status and future design constraints only. **`ROADMAP.md` is authoritative for roadmap state, scope, sequencing, dependencies, gates and acceptance conditions**; when this file and `ROADMAP.md` disagree about planning, `ROADMAP.md` governs and this file is corrected.

Every feature statement below carries one of these status markers:

| Marker | Meaning |
|--------|---------|
| `[IMPLEMENTED]` | Verified in the code, schema, migrations and tests at the explicitly named audit revision/date at the top of this document and in Appendix B. |
| `[ACCEPTED]` | Approved target behavior or architecture that is not yet implemented; tracked in the backlog registry (§16) and `ROADMAP.md`. |
| `[PROPOSED]` | Future design that still requires validation or a product/architecture decision; phase-marked in `ROADMAP.md`, with the binding constraints in §17. |
| `[CONTRADICTED]` | A previous specification or configuration claim disproved by current code; the observed current behavior is recorded and the disagreement is classified per this section rather than assumed to be a specification error. |
| `[DECISION REQUIRED]` | An unresolved choice that materially affects security, compatibility, product behavior or deployment. Silently picking one is forbidden; see the decision register (§19). |

Normative language, defined once and used consistently:

- **MUST** — a required invariant or contract; violating it is a defect or a security hole.
- **SHOULD** — a strong recommendation; a valid exception must be justified in the code or docs.
- **MAY** — optional behavior; no default obligation either way.

## 2. Status, revision evidence and license

- **Status: stable-v1 hardening implemented.** Foundation / Next items B-NEXT-1 through B-NEXT-7 are implemented and tested; their required seven-item scope is complete. Hosted-browser compatibility expansion remains conditional future work and does not block this milestone.
- **Stable-v1 implementation evidence:** master merge commit `7a184f63da49d2a8be7c4319d91a2dbe770441f8` and master CI run `33647554764`.
- **Documentation revision:** this document, `ARCHITECTURE.md`, `ROADMAP.md` and `DEVELOPMENT.md` were consolidated and re-verified at backend revision `6b703c935ac9ee843d2c98bd902ae7946d9f13f9` (branch `perf/sql-allocation-host-info`, 2026-09-11). Re-verification evidence: §B.2.
- **Phase 2A completion evidence (2026-12-18, working tree on `b3608cb`):** `audit_log` and `system_events` schema, migrations `0007_phase2a_audit_system_events` and `0008_cool_silver_samurai`, `AuditService` and `SystemEventsService`, centralized vocabulary (`src/audit/audit-actions.ts`), `AsyncLocalStorage` request context (`src/common/request-context.ts`) and service-level call-site wiring for 28 of 30 mutating HTTP endpoints (2 documented exceptions in §15) plus non-HTTP mutations (bootstrap, startup reconciliation, create compensation/lifecycle transitions and session revocations) are implemented. The contract is §6.1.1; verification passed `bun run lint:ci`, `bun run build`, 49 unit suites (816 tests), and 14 PostgreSQL e2e suites (98 tests, including 9 migration e2e tests and the new audit-wiring suite); the real-Docker lifecycle was not re-run in this pass. Phase `2a` is `completed` (progress 100, both items done) in `roadmap.json` and `ROADMAP.md` §4.
- **DB role separation implementation evidence (2026-12-18, working tree on `214a4f7`):** Phase 3 prerequisite implemented in `src/db/roles.ts`, `src/db/migrate-cli.ts`, `src/main.ts`, `drizzle.config.ts`, `docker-compose.yml` and `.env.example`: three PostgreSQL roles (`minepanel` break-glass superuser, `minepanel_owner` migrator/schema owner, `minepanel_app` runtime DML role), idempotent provisioning/ownership sweep/grants via `ADMIN_DATABASE_URL`, runtime privilege enforcement on append-only tables independent of triggers, and one-shot `migrate` Compose service. Contract is §6.1.1 ("Database role separation"); verification evidence is §B.5.
- **Documentation ownership:** `SPEC.md` owns contracts and invariants, `ARCHITECTURE.md` owns the current implementation structure, `ROADMAP.md` owns planning state and gates, `DEVELOPMENT.md` owns the developer workflow. Planning disagreements are resolved in `ROADMAP.md`.
- **Version truth (B-P2-6, `[IMPLEMENTED]`):** `package.json` `version` (`1.0.0` now) is the single source; `PANEL_VERSION` is an optional display override and defaults to the package version for `GET /api/info`, `/health` and Swagger; the Swagger fallback is the same resolved version (no `N/A`). CI e2e sets `PANEL_VERSION=1.0.0`.
- **License:** the repository is MIT-licensed. `package.json` declares `"license": "MIT"` and `LICENSE` is present. `private: true` controls package publication and does not change the license.

## 3. Product scope and supported clients

MinePanel is self-hosted Minecraft server management for admins and players — one panel, two perspectives. A single `docker compose up` on the operator's own host brings up the backend, PostgreSQL, Caddy (HTTPS) and the Minecraft container runtime. The backend manages PostgreSQL for state, controls Minecraft server containers through the Docker socket, and exposes a REST + WebSocket API. Administrators manage their servers and infrastructure; players access their server-specific statistics, activity and future features. MinePanel remains self-hosted, open source, multi-backend and independent of any required cloud service. Documentation and clients MUST distinguish implemented backend capabilities from currently available client features.

**Clients — implemented vs planned:**

| Client | Repo | Tech | Status |
|--------|------|------|--------|
| Web dashboard (hosted PWA) | `minepanel-pwa` | React 19 + Vite 7 + TypeScript + Tailwind 4 | `[IMPLEMENTED]` — hosted React PWA at `app.minepanel.xyz` with multi-backend discovery and a protocol-1 auth/management surface; current hosted auth uses cross-origin HttpOnly CHIPS cookies and Web Locks on supported browser environments; not part of this backend's compose file |
| Mobile app | `minepanel-mobile` | KMP + Compose Multiplatform (iOS + Android) | `[PROPOSED]` — exploratory; no repository exists and no roadmap phase is assigned (`ROADMAP.md` §7.3) |
| Backend API | `minepanel-backend` (this repo) | NestJS 11 + PostgreSQL | `[IMPLEMENTED]` |

The backend is client-agnostic. Role-based guards (`ADMIN` / `MOD` / `USER`) plus per-server access rules and MOD granular permissions enforce access at the API level.

**Hosted multi-backend dashboard (`app.minepanel.xyz`)** — `[IMPLEMENTED]` hosted React PWA with multi-backend discovery and the delivered protocol-1 auth/management surface. The supported hosted-browser contract is current browser environments that provide the required secure-context, partitioned-cookie, and Web Locks behavior. Auth uses cross-origin HttpOnly CHIPS cookies coordinated by Web Locks; PKCE is not implemented, is not required for Stable-v1, and remains only a conditional future compatibility option. Universal, legacy-browser, arbitrary embedded-WebView, and private/LAN-origin compatibility are not claimed.

Direct browser access from `https://app.minepanel.xyz` to LAN/private-network instances (RFC1918 addresses, `.local` hostnames, or other browser-untrusted origins) is **not automatically guaranteed** by the generic HTTPS multi-backend architecture: browsers apply stricter mixed-content and certificate rules to such origins. The intended hosted path is browser-trusted public HTTPS backend origins; private-network endpoints are a separate compatibility concern requiring validation.

**Key design decisions (accepted):**

- **Self-hosted first**: backend + database + MC servers run on the operator's machine. External calls are optional (Discord webhooks, Mojang UUID API, Hangar/Modrinth metadata in future phases).
- **No external queue or cache**: PostgreSQL is the only stateful dependency. No Redis, no BullMQ, no CDN.
- **Not admin-only**: regular players have a dedicated portal surface in the roadmap (access requests, player profile, notifications — exploratory, `ROADMAP.md` §7.3).
- **`[ACCEPTED]`** the backend data mount is **read-only**; every future write feature (backups, file manager, plugins) must route through the write architecture adopted in §10.4 (D-8 adopted 2026-12-18; remains read-only until implemented).

**Development phases.** The canonical phase list, current status, dependencies and gates live in [`ROADMAP.md`](./ROADMAP.md). Phase names used in this specification (`Foundation / Next`, `Phase 1.5`, `Phase 2A`, `Phase 2B`, `Phase 3`, `Backend 2.0`, `MCP Server / Agent Interface`) correspond to the published `roadmap.json` phase ids `1`, `next`, `1.5`, `2a`, `2b`, `3`, `identity-future`, `later`, `backend-2` and `mcp-server`; `ROADMAP.md` §1.1 maps them. Do not restate phase progress here — use `ROADMAP.md`.

## 4. Deployment topology and trust boundaries

### 4.1 Compose topology `[IMPLEMENTED]`

```text
Operator runs: docker compose up -d

┌──────────────────────────────────────────────────────────────┐
│                       Docker Host                            │
│                                                              │
│  ┌───────────────┐    app network (minepanel-app-network)    │
│  │ caddy         │──80/443 (only published ports)──► Internet│
│  │ (TLS, HTTPS)  │                                           │
│  └───────┬───────┘                                           │
│          │ reverse_proxy nestjs:3000                         │
│  ┌───────▼───────┐                                           │
│  │ minepanel-    │ expose 3000; non-root uid 10001;           │
│  │ nestjs        │ cap_drop ALL; read_only; tmpfs /tmp;      │
│  │ (Bun runtime) │ docker socket mounted; NOT on mc network  │
│  └──┬──────┬─────┘                                           │
│     │      │                                                 │
│     │      └── Docker socket: DOCKER_SOCKET → /var/run/      │
│     │          docker.sock (rootful default; rootless via    │
│     │          DOCKER_SOCKET override — see §10.2)           │
│     ▼                                                        │
│  ┌───────────────┐   app network                             │
│  │ postgres:16   │   (no published ports)                    │
│  └───────────────┘                                           │
│                                                              │
│  ┌───────────────────────────────────────────────────────────┐│
│  │ mc network (minepanel_network / DOCKER_NETWORK)           ││
│  │  ┌────────────┐  ┌────────────┐  ┌────────────┐           ││
│  │  │ mc-{id}-1  │  │ mc-{id}-2  │  │ mc-{id}-N  │           ││
│  │  │ itzg image │  │ port 2556x │  │ :/data bind│           ││
│  │  └────────────┘  └────────────┘  └────────────┘           ││
│  └───────────────────────────────────────────────────────────┘│
│  (created by the backend via the Docker socket — the backend  │
│   itself has no mc-network membership; RCON uses docker exec)  │
└──────────────────────────────────────────────────────────────┘
```

Compose services (`docker-compose.yml`):

| Service | Image | Notes |
|---------|-------|-------|
| `nestjs` | `$MINEPANEL_IMAGE` (default `ghcr.io/minepanelproject/minepanel-backend:latest`) | `pull_policy: missing`; `expose: 3000` only; non-root `10001:10001` from the image; `group_add: DOCKER_GID` (default 999) for the Docker socket; `security_opt: no-new-privileges`; `cap_drop: [ALL]`; `read_only: true`; `tmpfs: /tmp`; healthcheck `curl /health`; depends on healthy postgres, completed `migrate` and completed `minecraft-image` prefetch |
| `migrate` | `$MINEPANEL_IMAGE` | one-shot `bun dist/src/db/migrate-cli.js`; non-root `10001:10001`; `security_opt: no-new-privileges`; `cap_drop: [ALL]`; `read_only: true`; `tmpfs: /tmp`; no volumes/ports/Docker socket; database URLs only |
| `postgres` | `postgres:16-alpine` | volume `postgres-data`; healthcheck `pg_isready`; no published ports |
| `caddy` | `caddy:2-alpine` | publishes 80/443 (+443/udp); auto-HTTPS from `$DOMAIN`; proxies to `nestjs:3000`; serves `./Caddyfile` |
| `minecraft-image` | `${MINECRAFT_IMAGE}` (required; `.env.example` pins a verified multi-arch digest) | one-shot prefetch (`entrypoint: ["/bin/true"]`) using the exact identity passed to managed containers |

The backend image release contract is explicit: pushes to `master` publish
`edge` and an immutable `sha-<full-40-character-commit-sha>` tag, never
`latest`. A `vX.Y.Z` tag publishes `X.Y.Z`, `X.Y`, `X`, `latest`, and the
matching immutable SHA tag. Deployment assets are fetched from versioned raw
GitHub refs; a stable image and its `docker-compose.yml`, `.env.example`, and
`Caddyfile` MUST use the same semver tag. There is no stable release at the
current revision: the first stable release, `v1.0.0`, is planned at closure of
ROADMAP phase `3`; until then `edge` is the supported pre-stable channel.

### 4.2 Trust boundaries `[IMPLEMENTED]` — MUST be preserved

1. **Internet ↔ Caddy.** TLS termination and the only published ports (80/443). The backend is never published; `postgres` publishes nothing. Publishing backend port 3000 directly breaks the `trust proxy = 1` assumption (`main.ts`) — `X-Forwarded-For` becomes spoofable, which defeats per-IP throttling and the CSRF same-origin check. Deployment docs MUST forbid it (§13).
2. **Caddy ↔ backend.** Plaintext HTTP on the `app` bridge; single-host assumption; backend sets `trust proxy = 1` (`main.ts`).
3. **Backend ↔ postgres.** Password auth, no TLS, app-network only — acceptable single-host.
4. **Backend ↔ Docker daemon (crown jewels).** The mounted socket gives the backend root-equivalent capability on the host. The container-creation guardrails (§10.3) are normative defense-in-depth. `DOCKER_SOCKET` is a local Unix socket path only — `tcp://` endpoints are rejected at production preflight (`main.ts`).
5. **MC containers and the managed bridge.** Untrusted, modded game code. Each runs unprivileged, memory-capped, with no added Linux capabilities, on one shared user-defined bridge network (`DOCKER_NETWORK`, default `minepanel_network`). Docker inter-container communication (ICC) is enabled by default on that bridge: managed Minecraft containers can reach each other on any listening container port, and can reach outbound networks through the bridge NAT; their game ports are published on the host within `MC_PORT_MIN`–`MC_PORT_MAX`. Per-server network isolation and ICC disablement remain `[PROPOSED]` (B-P2-4): they are not implemented because changing the shared bridge driver option affects existing attached containers/network recreation and outbound connectivity must be preserved; the current gap is documented truthfully rather than overclaimed.
6. **Data volume.** Host directory owned via daemon binds; itzg entrypoint chowns to its runtime user at container start; the backend reads it `:ro`.

### 4.3 Hardening backlog relevant to these boundaries

- **B-NEXT-1 through B-NEXT-7 (all `[IMPLEMENTED]`):** stable-v1 API errors/request IDs, password semantics, throttle configuration, progressive login abuse protection, CPU/PID isolation, reproducible Minecraft image identity, and trusted lifecycle coverage. No item gates the completed milestone. Identifier registry: §16.1.
- **B-P2-4 (`[IMPLEMENTED]` documentation; restriction `[PROPOSED]`):** the shared managed Minecraft bridge documents its current Docker ICC behaviour and implications in §4.2/§10.3; per-server networks and ICC restriction remain proposed and are not claimed. This remains a documented trust-boundary limitation.
- **B-P2-5, B-P2-6 (`[IMPLEMENTED]`):** `nestjs` and `migrate` run as fixed non-root uid/gid `10001:10001` with `group_add: DOCKER_GID` for the socket, `cap_drop: [ALL]`, `read_only: true` and a `/tmp` tmpfs; `package.json` is the single version source (`PANEL_VERSION` override allowed) and Swagger gating/version are aligned. Tracked in `ROADMAP.md` §8.

## 5. Accepted architectural invariants

These invariants are non-negotiable; future work MUST preserve them.

1. **Single authoritative schema.** All tables and enums live in `src/db/schema.ts`; migrations are generated from it and MUST stay in sync (§6).
2. **Access and refresh session tokens only in HttpOnly cookies for web clients.** `PublicUser` responses carry no session tokens. The 2FA `pre-auth` challenge is the narrow exception: it is a five-minute response-body Bearer credential that MUST authorize only `POST /api/auth/2fa/verify`. Any future bearer/ticket mechanism (§8.5, §8.6) MUST preserve the cookie-only session-token path.
3. **Refresh tokens are server-revocable and rotated.** Rotation is atomic: exactly one concurrent rotation of a presented token succeeds, and replay or consumption of an already-used token yields 401 (see §8.3).
4. **Lifecycle transitions are compare-and-swap on status.** Every server state change runs through a CAS update; concurrent conflicting operations fail with 409 (§11.2).
5. **Resource admission has operation-specific ordering.** Create and start admission occurs before their state mutation. Restart performs its graceful stop first, then admission; a 422 admission failure leaves the target STOPPED (§11.4).
6. **Docker unavailability degrades without silent state claims.** Read paths keep working; initial daemon failures return 503. A lifecycle operation whose daemon outcome is uncertain MAY settle its own row as `ERROR` (§10.5, §11.1).
7. **Setup creates exactly one administrator** — the secure bootstrap invariant (§8.1) — under any concurrency and failure pattern.
8. **The backend data mount stays read-only** until the adopted D-8 write boundary (§10.4) is implemented and verified.
9. **At least one active ADMIN always exists** (advisory-lock serialized last-admin guard, §8.7).
10. **Fail closed** on authorization/DB uncertainty: guards reject when the database cannot confirm status/role/permission (§8.4).

---

## 6. Current data model

### 6.1 Tables `[IMPLEMENTED]`

Nine tables, all defined in `src/db/schema.ts`; migrations `0000`–`0008` in `drizzle/` cumulatively match the schema exactly (no drift). Primary keys are `text` UUIDs generated by `crypto.randomUUID()` — not cuid.

**`users`**

| Column | Type | Constraints |
|--------|------|-------------|
| `id` | text | PK, UUID |
| `email` | varchar(254) | not null, unique (case-sensitive) |
| `username` | varchar(32) | not null, unique (case-sensitive) |
| `passwordHash` | text | **nullable** — null on provider-only accounts; password login on null-hash fails generically |
| `googleId` | text | unique, null — verified Google `sub` (D-5 challenge-bound) |
| `githubId` | text | unique, null — reserved; GitHub login not implemented |
| `minecraftVerified` | boolean | not null, default false |
| `role` | enum `ADMIN`\|`MOD`\|`USER` | default `USER` |
| `status` | enum `ACTIVE`\|`PENDING`\|`BANNED` | default `ACTIVE` |
| `totpSecret` | text | null; AES-256-GCM encrypted |
| `totpEnabled` | boolean | default false |
| `totpBackupCodes` | text | null; JSON array of bcrypt-hashed backup codes |
| `tempPasswordHash` | text | null; admin-generated recovery credential |
| `tempPasswordExpiresAt` | timestamptz | null |
| `mustChangePassword` | boolean | default false |
| `minecraftUUID` | text | unique, null — column exists, **no code path writes it today** |
| `minecraftName` | text | null — column exists, no code path writes it today |
| `createdAt` / `updatedAt` | timestamptz | default now; updatedAt auto-updates |

**`refresh_tokens`**

| Column | Type | Constraints |
|--------|------|-------------|
| `id` | text | PK, UUID |
| `tokenIdHash` | text | not null, unique — SHA-256 of the random `jti`; the raw refresh token is never stored |
| `userId` | text | not null, FK → users, `onDelete: cascade` |
| `expiresAt` | timestamptz | not null |
| `createdAt` | timestamptz | default now |

> There are **no** `userAgent` / `lastUsedAt` columns; session metadata remains future work (§8.3). Indexes exist on `userId` and `expiresAt`.

**`setup_state`** — singleton row (`id = 'singleton'`): `initialAdminCreated` boolean, `createdAt`, `updatedAt`.

The pre-authentication `POST /api/setup/init` path writes a best-effort `FAILURE` `setup.admin.bootstrap` audit row when `X-Setup-Token` is missing or wrong (only the stable `reason` is stored, never the token). The route is bounded by the setup throttle (5 attempts per 10 s per client); this bounded denial-audit volume is part of the retention discussion (§6.1.1, Phase 3 follow-up).

**`servers`**

| Column | Type | Constraints |
|--------|------|-------------|
| `id` | text | PK, UUID |
| `name` | text | not null |
| `provider` | enum `VANILLA`\|`PAPER`\|`PURPUR`\|`FABRIC`\|`FORGE` | not null |
| `version` | text | not null |
| `port` | integer | not null, unique |
| `containerId` | text | unique, null until provisioned |
| `status` | enum `STOPPED`\|`CREATING`\|`STARTING`\|`RUNNING`\|`STOPPING`\|`ERROR` | default `STOPPED` |
| `maxPlayers` | integer | default 20 |
| `difficulty` | enum `PEACEFUL`\|`EASY`\|`NORMAL`\|`HARD` | default `NORMAL` |
| `gamemode` | enum `SURVIVAL`\|`CREATIVE`\|`ADVENTURE`\|`SPECTATOR` | default `SURVIVAL` |
| `pvp` | boolean | default true |
| `memoryLimitMb` | integer | default 2048 |
| `motd` | text | null |
| `levelSeed` | text | null |
| `onlineMode` | boolean | default true |
| `viewDistance` | integer | default 10 |
| `allowFlight` | boolean | default false |
| `worldPath` | text | null — unused by code |
| `rconPassword` | text | null — **column exists but is not written**; future credential ownership is undecided |
| `ownerId` | text | not null, FK → users (creator) |
| `accessType` | enum `OPEN`\|`REQUEST`\|`PRIVATE` | default `OPEN` |
| `createdAt` / `updatedAt` | timestamptz | |

> No `pendingDeleteAt` column exists (the old SPEC's deletion design was never built; §11.6) and no `discordWebhook` column exists (Phase 3 notification feature).

**`server_access`** — join table: `userId` FK cascade, `serverId` FK cascade, `status` enum `PENDING`\|`APPROVED`, `createdAt`, `approvedAt`. Constraints: unique `(userId, serverId)`; CHECK `(status = 'PENDING' AND approvedAt IS NULL) OR (status = 'APPROVED' AND approvedAt IS NOT NULL)`; indexes on `(serverId, status, createdAt, id)` and `(userId, serverId)`. There is no `DENIED` status — rejection is represented by deleting the row.

**`mod_permissions`** — `userId` FK cascade, `permission` enum (`SERVER_LIFECYCLE`, `SERVER_CONFIG`, `PLUGIN_MANAGEMENT`, `WHITELIST_MANAGEMENT`, `USER_MANAGEMENT`, `FILE_MANAGER`, `SERVER_CONSOLE_EXECUTE`, `SERVER_CONSOLE_READ`, `SERVER_PLAYER_TELEMETRY_READ`, `SERVER_PLAYER_ROSTER_READ`, `SERVER_PLAYER_BAN`, `SERVER_PLAYER_PARDON`, `SERVER_PLAYER_KICK`), `serverId` nullable FK cascade, `createdAt`. Partial unique index on `(userId, permission)` where `serverId IS NULL`; unique on `(userId, permission, serverId)`; index on `(userId, permission, serverId)`.

**`oauth_challenges`** — single-use Google-OAuth challenge binding (D-5): `id` PK (UUID), `provider` (constrained to `google`), `challengeHash` (unique — SHA-256 of the raw challenge; the raw value is returned once and never stored), `expiresAt` (5-minute TTL), `createdAt`. Consumption is an atomic `DELETE … RETURNING` keyed by provider + hash + unexpired timestamp; concurrent attempts yield exactly one success. Indexes: unique challenge hash + expiry.

**`audit_log`** — append-only record: `id` UUID PK, `seq` bigserial unique (insertion order, non-transactional), `occurredAt` timestamptz default `now()` (transaction start), `actorType` enum `USER|SYSTEM|AGENT`, `actorId` nullable, `action` and `targetType` machine codes, `targetId` nullable, `outcome` enum `SUCCESS|FAILURE`, `requestId` nullable, `metadata` jsonb object (application 16 KiB cap; CHECK `jsonb_typeof(metadata) = 'object'`). Indexes: `(occurredAt, seq)`, `(actorType, actorId, occurredAt)`, `(targetType, targetId, occurredAt)`, `requestId`. Triggers `audit_log_append_only_guard` and `audit_log_no_truncate_guard` (function `minepanel_append_only_guard`) reject UPDATE/DELETE/TRUNCATE with SQLSTATE `42501`.

**`system_events`** — framework-neutral event log: same ordering/actor/target/request fields plus `type` machine code and `payload` jsonb object (CHECK `jsonb_typeof(payload) = 'object'`, application 16 KiB cap), with the same append-only triggers. Services persist the row before best-effort in-process fanout; the row is the source of truth. `seq` is non-transactional: consumers must page by `(occurredAt, seq)`, not treat `seq` as a commit cursor. No retention/purge policy exists yet.

#### 6.1.1 Audit and system-event call-site contract `[IMPLEMENTED]`

**Central vocabulary.** `src/audit/audit-actions.ts` is the single source of audit action codes, target types, system-event types, and the `userActor` / server-access target helpers. Every value is a machine code matching `EVENT_CODE_PATTERN`; services must use these constants rather than inline strings.

**Request context and requestId.** `src/common/request-context.ts` wraps Node `AsyncLocalStorage` with one field, `requestId`. `requestIdMiddleware` resolves and validates the request ID, sets the `X-Request-Id` response header, and runs `next()` inside `runWithRequestId`. `AuditService.record` and `SystemEventsService.emit` read `currentRequestId()` when the caller omits `requestId`; outside a request the value is `null`, and an explicit `requestId: null` overrides an active context. Audit and event signatures carry no NestJS or HTTP types; controllers pass only the authenticated principal id where a service needs attribution (admin and server-access actions).

**Attribution.** `USER` carries the authenticated principal id known to the service, or the known account id for account-scoped authentication events (register, login success/failure for a known identifier, 2FA completion/failure, OAuth login/link, session operations, password/profile/2FA changes). `SYSTEM` is used for first-admin bootstrap (`setup.admin.bootstrap`), startup reconciliation (`server.reconcile`), internal transitions with no authenticated actor, and unauthenticated failures with no known account id. `AGENT` remains in the schema but no producer exists.

**Atomicity rule.** For a successful privileged mutation, the audit entry is inserted in the same Drizzle transaction as the mutation whenever the service already uses a transaction; mutation committed implies audit present, and rollback implies no audit entry. This covers setup bootstrap, admin status/role/permission grant/revoke/password reset/2FA removal, forced-recovery password completion and session revocation, server lifecycle transitions, reconciliation, create compensation and final deletion, and Google identity linking. Services without an existing transaction (AuthService session and credential operations, ordinary password change, ServerAccessService race-retry writes, ServersService high-level create completion after Docker side effects, GoogleOAuthService provider login after identity resolution) write the audit entry immediately after the successful write; the deliberate reason is recorded in the Phase 2A review report. `FAILURE` entries for login failure, 2FA failure, invalid/duplicate setup bootstrap and denied last-active-admin attempts are best-effort outside the transaction: audit errors are caught and never mask the original authentication or conflict error.

**Fail-closed side effects.** If the audit/event insert inside a transaction fails after an external Docker side effect (for example final delete or a lifecycle transition), the DB mutation rolls back while the Docker action has already occurred; the server row stays in its non-terminal `STOPPING`/`ERROR` state until startup reconciliation (§11.7) repairs it. The API never returns an un-audited success.

**System events.** `SystemEventsService.emit(input, executor?)` inserts through the same optional transaction executor and then fans out to in-process subscribers; the persisted row is the source of truth. State-changing mutations emit `server.status.changed` (with `from`/`to`), `server.deleted`, `server.access.requested|approved|revoked`, `user.registered`, `user.status.changed`, `user.role.changed`, `user.two_factor.changed`, `mod.permission.granted|revoked`, `setup.completed`, and `auth.session.revoked` where applicable. Session rotation (`POST /auth/refresh`) and ephemeral OAuth challenge creation (`POST /auth/oauth/challenge`) are deliberately not audited; see §15.

**Metadata.** `metadata` and `payload` are object-only JSON snapshots capped at 16 KiB by `parseEventMetadata`; producers pass only minimal discriminants (role, status/from/to, accessType, permission, scope flags). Secrets, credentials, TOTP secrets/backup codes, reset passwords, password hashes and tokens are never written. Request-supplied free-text values (usernames, profile values) are not copied into metadata; profile updates record only changed field names. Denial metadata records only a stable reason code, never the supplied identifier.

**Database role separation `[IMPLEMENTED]`.** Production deployment separates PostgreSQL privileges into three roles: `minepanel` (superuser, `POSTGRES_USER` unchanged, break-glass and optional one-time `ADMIN_DATABASE_URL`), `minepanel_owner` (migrator; owns the database, `public`/`drizzle` schema objects, enums and guard function; used only by the one-shot `migrate` service) and `minepanel_app` (runtime; DML `SELECT/INSERT/UPDATE/DELETE`, `USAGE/SELECT` on sequences, no superuser/createdb/createrole/inherit/replication/bypassrls, no role memberships, no DDL, no trigger disable, no `session_replication_role`, no `drizzle` schema access). Role names are derived from the usernames in `MIGRATION_DATABASE_URL` and `DATABASE_URL` (`minepanel_owner`/`minepanel_app` are documented defaults, not code constants); passwords come from the decoded URLs and reject empty strings, control characters, backslash, `<` and `>`; the database name in all three URLs must be a lowercase identifier matching `^[a-z_][a-z0-9_]{0,62}$`, and all three URLs must target the same database and `host:port`. `provisionDatabaseRoles` rejects an admin URL whose role matches the migration or runtime role before opening any connection (`ADMIN_DATABASE_URL role must differ from the migration and runtime roles`), so provisioning cannot demote the lone superuser. Provisioning is explicit and idempotent: only `ADMIN_DATABASE_URL` permits ownership changes; without it, `migrate-cli`/`assertOwnership` fails closed with `Database objects are not owned by the migration role; run once with ADMIN_DATABASE_URL` when the database or objects are not owned by the migration role. The ownership sweep covers tables/sequences/views/matviews/foreign tables (owned-table sequences follow their table), enum/domain/range types and functions in `public`/`drizzle`; `public` stays owned via `pg_database_owner`. Runtime grants dynamically find every table carrying a non-internal trigger on `minepanel_append_only_guard()` and revoke `UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER`, leaving `SELECT/INSERT`, plus default privileges for future owner-created tables/sequences and a fail-closed self-check that rejects residual write privileges on `audit_log`/`system_events`. At the privilege level the app role cannot rewrite append-only rows even if the owner disables triggers; the app role retains no `drizzle` migration-table access and cannot escalate. `main.ts` runs boot migrations only when `MIGRATION_DATABASE_URL` is a non-empty trimmed string (production preflight validates it when present), otherwise logging `Database migrations delegated to the migrate service`; when that boot path runs and the runtime role differs from the migration role, boot also calls `applyRuntimeGrants` (dynamic append-only revoke and self-check) so future append-only tables stay covered, while initial provisioning/ownership sweep still requires `migrate-cli` with `ADMIN_DATABASE_URL` once. Compose runs `migrate-cli` one-shot before `nestjs` and withholds migration/admin URLs from `nestjs`. `migrate-cli` logs only constant configuration diagnostics from the roles/CLI allowlist (missing env, invalid URL/role/password, host/database mismatch, ownership guard) and prints generic `Database migration failed` for driver/database errors, so URLs and passwords never reach the logs; failures use `process.exitCode = 1` without truncating logs. Existing single-role deployments upgrade explicitly in one Compose up with the three URLs, then remove `ADMIN_DATABASE_URL`; `minepanel` remains superuser for rollback. No new migration was added; migration ordering `0000`–`0008` is untouched. Evidence: `src/db/roles.spec.ts`, `test/database-roles.e2e-spec.ts`, §B.5.

### 6.2 Tables that do NOT exist yet `[ACCEPTED]/[PROPOSED]`

The old SPEC listed these as current models. They are future work, defined in §17: `Ban`, `MagicLinkToken`, `ApiKey`, `Webhook`, `MetricSnapshot`, `Backup`, `ScheduledTask`, `Notification`, `ServerPlugin`, `ServerMod`, `ServerProxy`. `servers.discordWebhook` remains a future column. `AuditLog` and `SystemEvent` are delivered as Phase 2A foundation tables in §6.1. Google identity columns (`users.googleId`, `users.githubId`, `users.minecraftVerified`) and nullable `users.passwordHash` are delivered in Phase 1.5 (§6.1, §17.1).

### 6.3 Enums

`role`, `user_status`, `server_provider`, `server_status`, `server_difficulty`, `server_gamemode`, `access_type`, `server_access_status`, `mod_permission`, `actor_type`, `audit_outcome` — exact values in §6.1.

---

## 7. Current HTTP and WebSocket API

Global prefix `api` (except `/health`); Swagger UI and JSON spec at `/docs` and `/docs-json` only when `SWAGGER_ENABLED` resolves enabled (default off only for the literal `NODE_ENV=production`, on otherwise; explicit `true`/`false` overrides, `false` is the kill switch on host-run deployments; disabled returns 404; enabled production `/docs` is unauthenticated on the panel origin). All routes below are `[IMPLEMENTED]`; `[PROPOSED]` endpoints live in §17 and are never mixed into these tables.

### 7.1 Public

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness: `{ status: 'ok'\|'degraded', db, docker, version }`; 503 when degraded. Uses `SELECT 1` + `docker.ping()`. |
| GET | `/api/info` | Protocol-1 capability discovery: `{ name, version, api: { protocolVersion: 1 }, capabilities: { auth: { partitionedCookies: true, pkceAuthorizationCode: false, googleOAuth }, realtime: { websocketTicket: false }, servers: { requestableDiscovery: true } } }`; `googleOAuth` is true only when `GOOGLE_CLIENT_ID` is configured; sends `Cache-Control: no-store`. |
| GET | `/docs`, `/docs-json` | Swagger UI and JSON spec; 404 when Swagger is disabled (production default; B-P3-3) |

**Capability discovery `[IMPLEMENTED]`** — `GET /api/info` is the version-independent protocol contract for hosted clients. `partitionedCookies: true` means the production auth cookie paths emit CHIPS `Partitioned`; `googleOAuth` truthfully reports whether the trusted `GOOGLE_CLIENT_ID` configuration enables Google ID-token login; `servers.requestableDiscovery` advertises `GET /api/servers/requestable`. PKCE authorization-code fallback and WebSocket tickets remain `false` until their future implementations ship. Clients MUST use these flags rather than infer compatibility from `version`.

### 7.2 Setup

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/setup/status` | Public | `{ initialAdminCreated, nextStep: 'register_admin'\|'complete' }` |
| POST | `/api/setup/init` | Public, `X-Setup-Token`, throttle 5/10 min per IP | Create first admin atomically; missing or wrong token returns 401 `SetupTokenInvalid`; a valid token after completion returns 409 `SetupAlreadyComplete`. `SETUP_TOKEN` is used verbatim when configured; otherwise a base64url token is generated once per incomplete process and logged once. |

### 7.3 Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/auth/register` | Public, throttle 5/10s | 201 `{ message }`; PENDING if `REQUIRE_ADMIN_APPROVAL=true`, else ACTIVE; 409 `User already exists` |
| POST | `/api/auth/login` | Public, throttle 5/10s | 200 `PublicUser` + cookies, or `{ requiresTwoFactor, preAuthToken }`; 401 `Wrong credentials` (timing-equalized); 403 `AccountPending`/`AccountBanned` |
| POST | `/api/auth/refresh` | Public, throttle 5/10s | Rotates refresh token, sets new cookies. Missing/malformed/expired/replayed refresh → 401 with machine codes; never 500 (B-P1-2) |
| POST | `/api/auth/logout` | JWT | Revokes the presented refresh row, clears cookies |
| POST | `/api/auth/logout-all` | JWT | Revokes all refresh rows, clears cookies |
| GET | `/api/auth/profile` | JWT | Current user (`req.user` shape) |
| PATCH | `/api/auth/profile` | JWT | Update **username only** (email is not editable through any endpoint today); 400 `No changes` when identical |
| PATCH | `/api/auth/password` | JWT | Change password; body is `{ oldPassword, newPassword }` (the DTO field is `oldPassword`, not `currentPassword`); keeps current session, revokes others (normal flow) or all (forced recovery flow) |
| GET | `/api/auth/sessions` | JWT | List **unexpired** refresh-token rows (id, userId, expiresAt, createdAt); expired rows filtered (B-P1-3) |
| DELETE | `/api/auth/sessions/:id` | JWT | Revoke own session; silently succeeds for missing rows |
| POST | `/api/auth/2fa/setup` | JWT | Returns `{ secret, uri }`; secret encrypted at rest |
| POST | `/api/auth/2fa/confirm` | JWT | Verifies first code, enables 2FA, returns 8 single-use backup codes |
| POST | `/api/auth/2fa/verify` | Pre-auth Bearer, throttle 5/600s | Completes 2FA login, sets cookies |
| DELETE | `/api/auth/2fa/disable` | JWT | Requires valid TOTP or backup code |
| POST | `/api/auth/oauth/challenge` | Public, throttle 5/10s | Google-only single-use 5-minute challenge. The raw challenge is returned once and stored only as a hash; the frontend supplies it as the Google `nonce`. |
| POST | `/api/auth/oauth/google/login` | Public, throttle 5/10s | Local-JWKS-verified Google ID token with a consumed Google challenge. Returns `PublicUser` plus normal session cookies, or `{ status: 'LinkConfirmationRequired' }` without a session when its verified email matches an existing account. |
| POST | `/api/auth/oauth/google/link` | JWT, throttle 5/10s | Verifies and consumes a fresh Google challenge, then atomically links the verified `sub`; a conflicting `google_id` returns 409. |

### 7.4 Admin (user management lives here — there is no `/users` controller)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/admin/users` | ADMIN | List, filter by `status`/`role` |
| PATCH | `/api/admin/users/:id/status` | ADMIN | Approve/ban/unban; last-active-admin guard; **ban deletes all refresh sessions** |
| PATCH | `/api/admin/users/:id/role` | ADMIN | Change role; last-active-admin guard; clears mod permissions |
| POST | `/api/admin/users/:id/reset-password` | ADMIN | Returns one-time `{ tempPassword }` (16 chars base64url, 24h TTL, forces change, revokes all sessions) |
| DELETE | `/api/admin/users/:id/2fa` | ADMIN | Emergency 2FA removal |
| GET | `/api/admin/users/:id/permissions` | ADMIN | List MOD permission grants |
| POST | `/api/admin/users/:id/permissions` | ADMIN | Grant (global or per-server); 409 on duplicate |
| DELETE | `/api/admin/users/:id/permissions/:permId` | ADMIN | Revoke; 404 if missing |

### 7.5 Servers

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/servers` | ADMIN | **Create and start** in one operation; 201; resource checks 422; rolls back on Docker failure |
| GET | `/api/servers` | JWT | List visible servers; `?limit&offset` (default 20, max 100); `{ data, total }` |
| GET | `/api/servers/requestable` | JWT | List REQUEST servers available to discover and request; excludes CREATING and already-approved servers; returns `{ data, total }` |
| GET | `/api/servers/:id` | JWT | Get visible server; 404 for non-visible |
| POST | `/api/servers/:id/start` | ADMIN \| MOD + `SERVER_LIFECYCLE` | 409 unless STOPPED; container must exist |
| POST | `/api/servers/:id/stop` | ADMIN \| MOD + `SERVER_LIFECYCLE` | Graceful stop (RCON warn → save-all → docker stop) |
| POST | `/api/servers/:id/restart` | ADMIN \| MOD + `SERVER_LIFECYCLE` | Stop sequence then start sequence |
| POST | `/api/servers/:id/console/commands` | ADMIN \| MOD + `SERVER_CONSOLE_EXECUTE` | Console broker behind `SERVER_CONSOLE_ENABLED=false` default; exact `{ command: "list" \| "say <text>" }`, fresh principal/visibility/state rechecked, MOD permission checked after visibility, bounded output, audited, `Cache-Control: no-store` (§17.2.1) |
| POST | `/api/realtime/ticket` | ADMIN \| MOD + `SERVER_CONSOLE_READ` (deferred) | Single-use read-only console-stream ticket behind `SERVER_CONSOLE_STREAM_ENABLED=false` default; body exact `{ serverId }`, both ordinary cookies verified without rotation, DB-fresh visibility/permission/state, 60s redeem TTL, `Cache-Control: no-store`; `401 ConsoleSessionInvalid`, `403`, `404`, `409 ConsoleTargetUnavailable`, `429 RATE_LIMITED`, `503 ConsoleStateUnavailable` (§17.2.2) |
| DELETE | `/api/servers/:id` | ADMIN | Returns **202 but is fully synchronous**: removes container and DB row; **data directory is retained on the host** (§11.6) |

### 7.6 Server access

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/servers/:id/request-access` | JWT | REQUEST servers: create PENDING row (201); OPEN → 409; PRIVATE → 404 (non-disclosure); ADMIN → 409 |
| GET | `/api/servers/:id/my-access-request` | JWT | Own row (`{ status, requestedAt, approvedAt }`); 404 for OPEN/PRIVATE/none |
| GET | `/api/servers/:id/access-requests` | ADMIN | Pending requests for REQUEST servers |
| POST | `/api/servers/:id/access-requests/:userId/approve` | ADMIN | PENDING → APPROVED, or direct APPROVED insert (PRIVATE/REQUEST); ADMIN target → 400 |
| DELETE | `/api/servers/:id/access-requests/:userId` | ADMIN | Reject or revoke (row deleted; no DENIED status) |

### 7.7 WebSocket `[IMPLEMENTED — minimal]`

- Default namespace (`/`), socket.io v4, CORS locked to the canonical origin (adapter `allowRequest`: handshakes carrying an Origin must match exactly; header size limits).
- **Auth:** `access_token` cookie in the handshake, or one `auth` event `{ accessToken }` within 5 seconds; otherwise silent disconnect. Reservation cap 100 pending connections.
- **Eligibility:** ADMIN only, excluding temporary-auth sessions (`mustChangePassword`).
- **Events:** one event today — `system.stats` `{ totalRamMb, usedRamMb, freeDiskMb, cpuCount }` every 10s (volatile, cached ≤10s), token re-validated each tick. `totalRamMb` and `cpuCount` come from Docker `info` (`MemTotal`, `NCPU`); `freeDiskMb` is `fs.statfs(MC_DATA_PATH)` (`/mc-data` in Compose); `usedRamMb = totalRamMb − os.freemem()` as reported inside the backend container. Two independent sources are combined, so the derived value is display telemetry only, never an admission or authorization input, and a runtime that reports cgroup-scoped `/proc/meminfo` instead of host memory would skew it (documented caveat, B-P2-8).
- **Contradiction to fix:** JS cannot read the HttpOnly access token, so the `auth`-event fallback is unusable by browsers; and the adapter rejects cookie-carrying handshakes without an Origin (mobile clients). Accepted fix: one-time WS ticket (B-P1-4, §8.6). The richer event set in the old SPEC (server.status/log/console, subscribe) is `[PROPOSED]` Phase 3 (§17.2).

---

## 8. Authentication and session security

### 8.1 First-run setup invariant `[IMPLEMENTED]`

`POST /api/setup/init` now requires the one-time `X-Setup-Token` header before hashing or touching the database. Missing and wrong headers are indistinguishable 401 `SetupTokenInvalid` responses; after setup completes, a valid token receives 409 `SetupAlreadyComplete`.

The write path is one transaction under `pg_advisory_xact_lock(7330)`: it re-reads `setup_state`, inserts the ADMIN row, and sets `initialAdminCreated`; any failure rolls back both writes. The route is throttled to 5 attempts per 10 minutes per IP. A configured non-empty `SETUP_TOKEN` is used verbatim and never logged; when it is absent, a 24-byte base64url token is generated once per incomplete process and emitted once in the service log for operator retrieval. Generated tokens are process-local and change on restart.

This closes the former concurrent-admin and insert/flag failure races. D-2 is adopted: setup authorization is mandatory.

### 8.2 Cookies and tokens `[IMPLEMENTED]`

- Cookie names: `access_token` (15 min TTL), `refresh_token` (7 days). Both are `HttpOnly`, explicitly `Path=/`, and use `Secure; SameSite=None; Partitioned` in production. Development uses `HttpOnly; Path=/; SameSite=Lax` and omits `Secure`/`Partitioned`.
- Access JWT: `{ sub, type: 'access', username, role, temporaryAuth? }` — TTL from `JWT_EXPIRES_IN` via `JwtModule` `signOptions`.
- Refresh JWT: `{ sub, type: 'refresh', jti, temporaryAuth? }` — TTL from the single parsed `JWT_REFRESH_EXPIRES_IN` (B-P1-5). The random `jti` is the DB row key (SHA-256 digest stored); the raw refresh token is never stored, and the DB never leaks a reusable credential.
- `type` claims pin token purpose: only `type: 'refresh'` may rotate; only `type: 'access'` passes the JWT guard; `pre-auth` is a five-minute response-body Bearer token restricted to `POST /api/auth/2fa/verify`.
- Login and refresh return `PublicUser` plus session cookies. A 2FA-required login instead returns `{ requiresTwoFactor: true, preAuthToken }` without setting session cookies; the browser-visible pre-auth exception is scoped by invariant 2 in §5.

### 8.3 Refresh rotation contract `[IMPLEMENTED]` — remaining session metadata accepted

Every refresh rotates inside one transaction, keyed by the JWT `jti` SHA-256 digest. The transaction verifies the user state, deletes the presented row with `DELETE … RETURNING`, and inserts the successor; zero deleted rows means replay and returns 401. Concurrent refreshes with the same token produce exactly one successor. Refresh failures return stable 401 machine codes: `RefreshTokenMissing`, `RefreshTokenMalformed`, `RefreshTokenExpired`, `TokenWrongPurpose`, or `RefreshTokenInvalid`, never 500.

`JWT_REFRESH_EXPIRES_IN` is parsed once and supplies the JWT expiry, database `expiresAt`, and cookie `maxAge`. Expired rows for the user are lazily swept during rotation; a daily sweep remains deferred until a scheduler is justified. `GET /sessions` filters `expiresAt > now()`. Indexes cover `user_id` and `expires_at`. The frontend should single-flight refresh requests because strict rotation intentionally invalidates the losing concurrent request.

Migration `0004` deletes legacy refresh rows because the old format has no derivable `jti`; existing sessions therefore require login again after upgrade. Session metadata (`userAgent`, `lastUsedAt`) and refresh-family theft detection remain future work.

### 8.4 Guard pipeline `[IMPLEMENTED]`

Global order in `app.module.ts`:

1. `CsrfOriginGuard` — mutating requests carrying an `Origin` header must match the canonical `CORS_ORIGIN` (or the API's own origin, e.g. Swagger); mismatch/`null`/repeated → 403 `{ error: 'CsrfOriginForbidden' }`. No-Origin requests (curl/CI) pass. Socket.IO is intercepted by the adapter before Nest routing.
2. `JwtAuthGuard` — reads `access_token` cookie; `@Public()` bypasses. Verifies via `AccessTokenService` (JWT verify + DB-fresh `status`/`role`/`mustChangePassword`; **fails closed** on DB error; PENDING → 403 `AccountPending`, BANNED → 403 `AccountBanned`). Forced-recovery sessions are allowed only on `PATCH /api/auth/password`, else 403 `PasswordChangeRequired`.
3. `RolesGuard` — `@Roles('ADMIN', …)`; ADMIN always passes; route without roles passes.
4. `PermissionsGuard` — `@RequiresPermission('SERVER_LIFECYCLE')`; ADMIN passes; MOD must have a `mod_permissions` row (global `serverId IS NULL` or scoped to `:id`) through the shared DB-fresh lookup in `src/auth/mod-permission-policy.ts`; fails closed 503 `Permission check unavailable` on DB error. Routes marked `@DeferPermissionCheck()` (console command broker) defer the permission check to the service/broker so visibility/non-disclosure is evaluated first.
5. `ThrottlerGuard` — see §13.

Known nuance (B-P3-4): a MOD with a global `SERVER_LIFECYCLE` grant can pass the guard but still get 404 on a PRIVATE server without an approved `server_access` row (visibility is separate from action permission).

Console route cross-reference: `POST /api/servers/:id/console/commands` uses `@Roles('ADMIN', 'MOD')` and `@RequiresPermission('SERVER_CONSOLE_EXECUTE')`; the global `PermissionsGuard` sees `@DeferPermissionCheck()` and does not pre-empt the broker. Inside `ConsoleBrokerService`, flag off yields the uniform 404 before body parsing; then the broker revalidates the DB-fresh principal role (`ADMIN`/`MOD`, `ACTIVE`, no forced recovery), evaluates visibility, and only for a visible target checks MOD `SERVER_CONSOLE_EXECUTE` with the same shared lookup used by the guard (a grant never grants visibility; hidden `REQUEST`/`PRIVATE` target without approved access returns the same 404 as absence; visible target without grant returns 403; USER returns 403 from `RolesGuard`). The same fresh role, visibility, target container id and MOD grant are rechecked in `beforeStart`; `SERVER_CONSOLE_ENABLED=false` (default) yields a uniform 404 for authorised callers regardless of body validity and `capabilities.servers.consoleCommands=false`; `SERVER_CONSOLE_EXECUTE` grants no lifecycle/filesystem/plugin/access power. Full rules are in §17.2.1.

### 8.5 Hosted-frontend cross-origin authentication `[ACCEPTED: D-1]`

The hosted dashboard (`minepanel-pwa`) uses protocol-1 capability discovery. The supported hosted-browser contract is a public HTTPS PWA used from browser environments that provide the required secure-context, partitioned-cookie, and Web Locks behavior. CHIPS `Partitioned` HttpOnly cookies remain the adopted cross-origin session mechanism, coordinated by Web Locks where the PWA session-authority model requires it; the backend emits `SameSite=None; Secure; Partitioned` in production. PKCE is not implemented and is not required for Stable-v1. It remains a conditional future compatibility option only if product requirements expand beyond the supported browser matrix. MinePanel does not claim universal, legacy-browser, arbitrary embedded-WebView, or private/LAN-origin compatibility.

`GET /api/info` truthfully advertises `partitionedCookies: true`, `pkceAuthorizationCode: false`, `googleOAuth` according to `GOOGLE_CLIENT_ID`, `websocketTicket: false`, `realtime.consoleStream` true only when `SERVER_CONSOLE_STREAM_ENABLED` is exactly `true`, and `servers.consoleCommands` true only when `SERVER_CONSOLE_ENABLED` is exactly `true`. Clients MUST NOT infer support from panel version strings. The previous claim that `SameSite=None; Secure` alone is sufficient is obsolete.

### 8.6 WebSocket authentication `[ACCEPTED]` — P1

Accepted design: `POST /api/realtime/ticket` (authenticated, throttled) → single-use ticket, 60s TTL, server-bound to `{userId, role, exp}`, consumed atomically on connect; the gateway keeps its per-tick user re-validation. The cookie handshake remains the fast path. This resolves the current contradiction (§7.7) for browsers (which cannot read the HttpOnly access token) and for mobile clients (which send no Origin). Whether cookie or ticket is *primary* follows D-1. **D-6 ADOPTED (2026-12-18) — per-capability amendment:** the `/` gateway (`system.stats`) keeps the cookie-first handshake unchanged; the new read-only `console-stream` capability uses a mandatory single-use ticket whose payload extends the shape above to `{serverId, containerId, originOrNone, refreshRowId, accessExp, refreshExp, redeemBy, requestId}` (minted with both ordinary session cookies, consumed atomically on connect, revocable through the refresh row). `capabilities.realtime.websocketTicket` remains `false`; the streaming capability is advertised separately as `capabilities.realtime.consoleStream` (§17.2.2).

### 8.7 Admin safety `[IMPLEMENTED]`

`pg_advisory_xact_lock(7331)` serializes role/status transitions; deactivating or demoting the last active ADMIN → 409 `Cannot deactivate the last active admin`. Banning deletes all refresh sessions (the old SPEC claimed tokens are kept on ban — **false**; unban requires re-login). Role change clears all `mod_permissions` rows. Admin password reset: 16-char base64url temp password, 24h TTL, `mustChangePassword=true`, revokes all sessions, returned plaintext once.

### 8.8 Identity normalization `[IMPLEMENTED]`

Registration trims and lowercases both email and username before persistence. Login trims and lowercases the identifier, and uniqueness remains the case-sensitive PostgreSQL constraint over canonical values. Provider-generated usernames use the same canonicalization. Migration `0005` performs a case-collision preflight and fails loudly for pairs such as `Bob` and `bob`; no silent data loss occurs.

### 8.9 Two-factor authentication `[IMPLEMENTED]`

TOTP (RFC 6238, `otplib`), ±30s window; secret AES-256-GCM encrypted with `ENCRYPTION_KEY`. Login with 2FA returns a 5-minute `pre-auth` Bearer token (`{ type: 'pre-auth', sub }`; temporary-recovery variants carry a SHA-256 fingerprint of the temp hash); `2fa/verify` consumes it. In-memory per-user lockout: 5 failures per 10 min → 15 min 429 (lost on restart — accepted, single-instance; B-P3-5). Backup codes: 8 × `8hex-8hex`, bcrypt-hashed, JSON-array stored, single-use via atomic CAS on the stored array. Admin emergency disable clears secret+enabled+backup codes in one update.

---

## 9. Authorization and server access

### 9.1 Roles `[IMPLEMENTED]`

`ADMIN` bypasses role and permission checks. `MOD` needs explicit `mod_permissions` grants for privileged actions. `USER` is a panel account without moderation powers. Roles are read from the DB on every request (never trusted from the token alone).

### 9.2 Server visibility `[IMPLEMENTED]`

A server row is visible to a caller when: caller is ADMIN (any non-`CREATING` row), or `accessType = 'OPEN'`, or an `APPROVED` `server_access` row exists for the caller. Non-visible servers are indistinguishable from missing (404 — no disclosure). `ownerId` records the creator but confers **no** special visibility; there is no owner concept in the access model.

### 9.3 Access flows `[IMPLEMENTED]`

- `OPEN`: visible to all authenticated users; no row needed.
- `REQUEST`: user POSTs `request-access` → `PENDING` row; ADMIN approves → `APPROVED`. Duplicate PENDING/APPROVED → 409; race-safe via unique constraint + on-conflict + bounded retry.
- `PRIVATE`: no request flow; ADMIN assigns directly (approve endpoint inserts an `APPROVED` row). Users see 404.
- Revocation deletes the row (no `DENIED` status).

### 9.4 MOD granular permissions (PBAC) `[IMPLEMENTED]`

Thirteen permission values (`SERVER_LIFECYCLE`, `SERVER_CONFIG`, `PLUGIN_MANAGEMENT`, `WHITELIST_MANAGEMENT`, `USER_MANAGEMENT`, `FILE_MANAGER`, `SERVER_CONSOLE_EXECUTE`, `SERVER_CONSOLE_READ`, `SERVER_PLAYER_TELEMETRY_READ`, `SERVER_PLAYER_ROSTER_READ`, `SERVER_PLAYER_BAN`, `SERVER_PLAYER_PARDON`, `SERVER_PLAYER_KICK`); the four player-management values are additive, explicit-grant only, no auto-grant, and `WHITELIST_MANAGEMENT` grants require inventory/vetting before activation. Grants are global (`serverId IS NULL`, partial-unique) or per-server. Enforcement: `PermissionsGuard` on `@RequiresPermission` routes — `SERVER_LIFECYCLE` on start/stop/restart and `SERVER_CONSOLE_EXECUTE` on the console command route (deferred to the broker after visibility, §17.2.1). `SERVER_CONSOLE_READ` is grantable/revocable through the existing ADMIN endpoints and guards the read-only console-stream ticket route (§17.2.2; streaming flag off by default). `SERVER_CONFIG`/`PLUGIN_MANAGEMENT`/etc. become live as their Phase 3 endpoints land (§17).

---

## 10. Docker and filesystem architecture

### 10.1 Docker module `[IMPLEMENTED]`

`DockerModule` builds a Dockerode client over a **local Unix socket only**: `DOCKER_SOCKET` (default `/var/run/docker.sock` inside the container), with the ambient `DOCKER_HOST` env suppressed. If the daemon is unreachable at startup the module logs and continues in degraded mode (health reports 503, Docker operations throw 503) — startup never fails because Docker is down.

### 10.2 Data-path contract `[ACCEPTED]` — "one physical data root, two views"

| Variable | View | Read by | Purpose |
|----------|------|---------|---------|
| `MC_DATA_PATH_HOST` | Host filesystem | compose | The real host directory (wizards default `$HOME/.minepanel/mc-data`). Compose passes it to `MC_DATA_BIND_SOURCE` and binds it into the backend at `/mc-data` **read-only** |
| `MC_DATA_BIND_SOURCE` | Host filesystem | Docker daemon | Bind source for every MC container: `{MC_DATA_BIND_SOURCE}/{serverId}:/data` — passed **verbatim, never normalized** (a Windows path like `C:\…` must reach the daemon unchanged; the daemon resolves it) |
| `MC_DATA_PATH` | Backend container | backend | Fixed `/mc-data` in compose; validated absolute, no `.`/`..` segments; used exclusively for `statfs` disk admission and reads |

Because a bind mount exposes the same filesystem, `statfs(/mc-data)` measures the physical data root the MC containers actually write to — this is the correct physical root for disk admission. On Docker Desktop it measures the VM's mount of the host drive (acceptable approximation, documented).

**Invariants (testable):** (1) after `POST /servers`, `$MC_DATA_PATH_HOST/{serverId}` exists on the host; (2) `MIN_FREE_DISK_MB` above actual free space ⇒ create/start fails 422; (3) writes via the container view always appear in the host view.

**Socket default truth:** shipped Compose uses **rootful** Docker (`${DOCKER_SOCKET:-/var/run/docker.sock}`). Rootless Docker and Podman remain optional overrides through a host-local Unix socket path; `tcp://` endpoints are rejected. This is the adopted deployment default recorded in D-4.

### 10.3 Managed container specification `[IMPLEMENTED]` — normative guardrails

`DockerService.createContainer()` builds exactly (never user-driven):

- Image `itzg/minecraft-server`; name `mc-{serverId}`; labels `minepanel.server-id`, `minepanel.managed=true`.
- Env **whitelist** (nothing else): `EULA=TRUE`, `ENABLE_RCON=TRUE`, `TYPE=<provider>`, `VERSION`, `MEMORY={n}M`, `MAX_PLAYERS`, `DIFFICULTY`, `MODE` (itzg uses MODE, not GAMEMODE), `ONLINE_MODE`, `VIEW_DISTANCE`, `ALLOW_FLIGHT`, `PVP`, `MOTD` (CR/LF stripped), `SEED`.
- Binds `{MC_DATA_BIND_SOURCE}/{serverId}:/data`; port mapping `25565/tcp` → `server.port` within `MC_PORT_MIN`–`MC_PORT_MAX`; `Memory` = `memoryLimitMb` bytes (min 512); `NanoCpus` = `MC_CPU_NANO_CPUS` (default `2000000000`, accepted range `100000000`–`64000000000`); `PidsLimit` = `MC_PIDS_LIMIT` (default `512`, accepted range `128`–`32768`); `Privileged: false`; `CapAdd: []`; `NetworkMode` = `DOCKER_NETWORK` (must be a named network — `host`/`none`/`container:` rejected). All managed containers share this one bridge; Docker ICC is enabled by default, so they can reach each other on container ports and still reach outbound networks via NAT. Per-server networks are `[PROPOSED]` and not enforced (B-P2-4). `RestartPolicy: unless-stopped`.
- Image identity: `MINECRAFT_IMAGE` is read once and validated at container creation. A reference ending in `:latest` is rejected, as is anything not matching a versioned `name:tag` or `name:tag@sha256:<64 hex>` form. A digest suffix is therefore accepted but **not required** at runtime; the digest is required only by the trusted lifecycle smoke and is the shipped `.env.example` default and the Compose prefetch identity (§4.1, D-4).

**RCON today = `docker exec rcon-cli`** (validated argv, bounded bytes/arguments, and hard timeout), used by graceful stop. The backend is intentionally not attached to the Minecraft network. There is no TCP RCON service, and `rconPassword` is not written today. Future work is a **RCON command broker/service with pluggable transport; Docker-exec transport is the default**. TCP RCON is optional only if isolation and operational needs justify it; credential ownership remains a decision, not a required encrypted-storage feature.

### 10.4 Read-only mount vs future write features `[ACCEPTED — D-8 ADOPTED 2026-12-18; Slice 1 implemented behind flag; enable gate green 2026-12-19]`

The backend mount is `:ro` today and MUST stay read-only until the adopted boundary is implemented and verified (Phase 3 item 6). **D-8 ADOPTED (2026-12-18): hybrid (c)+(d)** — a narrow filesystem-helper sidecar for routine writes plus isolated temporary workers for archive extraction; the backend keeps its read-only mount and the Docker socket. Rejected: (a) read-write mount (any request-level bug rewrites world data); (b) docker `exec`/`cp` per operation (needs a live container or daemon-side root writes; fragile as primary); (c) alone (the helper must not parse inbound archives); (d) alone (start/cleanup cost too high for interactive edits). Boundary: the helper is a **Rust binary in-repo** (`fs-helper/`, static build, pinned image; `openat2`/`renameat2` via libc, allowlisted internal HTTP protocol over the internal bridge, bearer from a read-only secret file with constant-time digest comparison, no mTLS, no published ports, `UID:GID 1000:1000`, `cap_drop: ALL`, `no-new-privileges`, ro rootfs, seccomp, CPU/RAM/PID limits; rw only the verified data root and backup storage; no DB/socket/Minecraft network/egress); the same crate runs in the extractor worker mode (`network=none`, input `:ro`, private `stage:rw`, deadline, caps zero). Path safety is dirfd + `openat2` confinement with no fallback (§18.2). New backup artifacts publish by exclusive staging + fsync + atomic no-replace same-filesystem directory rename (`renameat2(RENAME_NOREPLACE)` or equivalent); replacing/restoring a live tree uses `renameat2(RENAME_EXCHANGE)` with the old tree retained until the server is `RUNNING` and readiness is verified (Slice 2; a crash between exchange and start reconciles first, then starts, then verifies tree identity). Fencing is a durable op row + per-server lease serialized in the same short transaction that takes `pg_advisory_xact_lock(7332)` with the lifecycle claims (`delete` is blocked while any op is in flight); startup reconciliation marks in-flight ops `AMBIGUOUS` while keeping the lease (no auto-release, no auto-replay). Backup manifest SHA-256 is corruption evidence, not authenticity (no signing key in Slice 1). HTTP contract: `SERVER_FILESYSTEM_ENABLED=false` by default and off returns uniform `404`; helper absent/protocol mismatch `503`; `capabilities.servers.backups` in `/api/info`; `backupId` is the durable op ID and `GET .../backups/:backupId` follows the same non-disclosure ordering (hidden/absent `404`, visible without grant `403`). **Slice 1:** stopped-server backups only, ADMIN, one job per host, caps 10 GB archive / 30 GB source / 100 000 entries / 2 GiB per file / 30 min, audit `server.fs.dispatch` + `server.backup.create`; estimated 24–40 engineering hours (first native component of the repository). Acceptance includes probes that `openat2` passes the daemon seccomp profile and `renameat2(RENAME_EXCHANGE)` works on the real data filesystem (not overlayfs). Host preconditions: stage hard quotas (`prjquota` or a dedicated quota volume) block Slice 2 only. **Owner decisions (2026-12-18):** backups are local-only for the pilot in a configurable storage quota; a new backup is refused once the quota is full; no automatic pruning unless explicitly enabled in a future release; off-host destinations and encryption at rest are deferred while keeping the storage boundary extensible to S3-compatible destinations and encryption later; a standard protected-file set applies (extensible in the future); the pilot is ADMIN-only and MOD `FILE_MANAGER` is deferred. No premature abstractions beyond these. Design record: `plans/minepanel-phase3-d8-write-architecture-brief-20261218.md` (workspace plan, reviewed by Argus 2026-12-18).

**Slice 2 status (2026-12-19):** verified archive downloads and stopped-server restore are specified in `plans/minepanel-phase3-d8-slice2-design-20261219.md` (Argus APPROVE after fixes), in five increments A–E, estimated 44–68 h. **Increment A (artifact proof and recovery) landed on `master` `4452533` with CI `50504973185` green:** fixed-pair verification from the backup-root dirfd, strict bounded manifest parsing, full SHA-256 before archive parsing, trusted-evidence binding, the SUCCEEDED/AMBIGUOUS/RUNNING/markerless recovery matrix, atomic marker repair and logical quarantine with no delete or replay. **Increment B (download relay and audit) landed on `master` `e8a7408` behind the flag; its real-Docker download smoke is green in CI `50531624038`, and pinned-image release evidence remains release-only. Increment C (restore fence and host preflight) landed on `master` `7bb2a5d` with CI `50546936408` green: `server_restores` migration `0012`, cross-table lifecycle admission, flags-off behavior and the strict host-proof consumer. Increment D (isolated extraction) landed on `master` `a40c2d7` with CI `50555276972` green: pinned helper `extract` mode, hash-before-parse, bounded hostile-archive extraction, project-quota stage profile and real byte/inode `EDQUOT` evidence on a loop-backed `prjquota` volume; E (exchange/boot proof) is implemented behind the restore flag; its trusted real-Docker restore/rollback smoke remains the enable gate.** Download ships independently after its own trusted real-Docker gate and needs no host-quota proof; restore additionally requires an explicit restore overlay, a short-lived networkless per-operation `restore-agent`, an idempotent `server_restores` table (`0012`), hard ext4 project quota (or an independently verified quota volume), one `renameat2(RENAME_EXCHANGE)` with the old tree retained until boot proof, and `SERVER_FILESYSTEM_RESTORE_ENABLED=false` by default. The resident helper stays `/data:ro`; backend stays `/mc-data:ro`. No enablement is implied.

**Implementation status (2026-12-19):** Slice 1 code is implemented behind `SERVER_FILESYSTEM_ENABLED=false`: the NestJS filesystem module, PostgreSQL e2e with a fake helper, lifecycle fence (`BackupInProgress`), the Rust `fs-helper/` archive/manifest/quota/store/protocol, the opt-in `docker-compose.backups.yml` overlay, the helper image build/publish CI path and `scripts/backup-smoke.mjs` are present. The stock Compose and flag remain off. **Enable gate evidence (2026-12-19):** CI run `50490451820` at `e94a76e` finished with every job green, including the trusted `trusted-lifecycle` backup smoke (real archive/manifest hashes, `d8-v1` exclusions, quota `422`, helper-down `503`, lifecycle `409`, crash-to-`AMBIGUOUS`) and `publish`; the multi-arch helper image is published as `ghcr.io/minepanelproject/minepanel-backend-fs-helper@sha256:30f9f0b56b7c939528c75478a34b926539573a73a2c79de5ec17f542090eb989` (revision `e94a76e`). Operator-local probes and a deliberate `SERVER_FILESYSTEM_ENABLED=true` enablement remain operator decisions; the default stays `false`. The helper mounts the Minecraft data root read-only at `/data`; the writable `FS_PROBE_ROOT` at `/probe` is a separate `.minepanel-ops` projection on the same filesystem, required because the data-FS `renameat2` probe cannot write a read-only mount. It is excluded from archives and never exposes game content. Slice 1 does not re-stream-verify trusted `SUCCEEDED` markers or markerless final directories; Slice 2 increment A adds explicit on-demand `verify`/`recover` for those exact IDs (no startup batch), while markerless finals created before that remain orphan-charged until explicitly recovered. Increment C is present behind both `SERVER_FILESYSTEM_ENABLED=false` and `SERVER_FILESYSTEM_RESTORE_ENABLED=false`: forward migration `0012_restore_jobs` (per-table singleton, cross-table application fence), stopped-server restore admission/host-proof precheck, exact-op status/rollback reachability, and lifecycle fencing for active restores. It performs no extraction, worker/agent dispatch, exchange or boot and claims no restore enablement. Increment D adds the pinned helper extract mode (`minepanel-fs-helper extract <serverId> <backupId> <restoreId>`) with strict hash-before-parse extraction, hostile-archive rejection, a fail-closed ext4 project-quota stage profile and no new routes, worker/agent, exchange or boot; real byte/inode `EDQUOT` and successful extraction were verified on 2026-12-20 with a loop-backed `prjquota` volume. Increment E adds the per-operation worker/agent verbs, one-shot `RENAME_EXCHANGE` journal/sentinel handling, restore-owned start and bounded boot/host receipt checks, and exact-op rollback/approve-start routes behind the restore flag; the trusted real-Docker boot/rollback smoke remains the enable gate. Archive headers are ustar with tar-rs extension headers, not PAX; deadline budgeting is monotonic from job start; quota inventory is path-based under the single-writer `flock` assumption with a 1024-free inode guard. See `docs/backups.md`.

### 10.5 Degraded mode `[IMPLEMENTED]`

Daemon-unreachable transport and 502/503/504 responses surface as `503 { message: 'Docker daemon unreachable' }` at the Docker boundary. Read paths (`GET /servers`, `GET /servers/:id`) keep working; WS `system.stats` stops emitting; startup reconciliation leaves lifecycle rows untouched when the daemon is unavailable. A lifecycle operation that already claimed a transition before the daemon becomes unreachable settles that row as `ERROR`, rather than asserting an unverified prior state (§11.1).

---

## 11. Server lifecycle state machine

### 11.1 States and transitions `[IMPLEMENTED]`

```
         create+start (ADMIN)
 STOPPED ───────────────► CREATING ──► RUNNING   (create failure → rollback/ERROR)
 STOPPED ── start ──► STARTING ──► RUNNING
 RUNNING ── stop ──► STOPPING ──► STOPPED
 RUNNING ── restart ──► STOPPING ──► STARTING ──► RUNNING
 any ── reconcile ──► STOPPED/RUNNING (truth from Docker inspect)
 STOPPED ── delete ──► STOPPING ──► (container removed, DB row deleted)
```

Every transition is a CAS `UPDATE … WHERE status = <expected>` (plus containerId when set) — the losing request gets 0 rows → 409 `Server is not in X state`. `pg_advisory_xact_lock(7332)` serializes admission checks and create/start/restart claims. Error classification after a Docker failure is truthful: an in-flight lifecycle operation with a daemon-unreachable outcome → `ERROR`; container not found → `STOPPED`; known daemon rejection → prior state restored.

### 11.2 Operation preconditions

| Operation | Required status | On mismatch |
|-----------|-----------------|-------------|
| start | STOPPED (and container provisioned) | 409 |
| stop | RUNNING | 409 |
| restart | RUNNING | 409 |
| delete | STOPPED | 409 |

### 11.3 Create flow `[IMPLEMENTED]`

Disk check → transaction (advisory lock; memory admission summing **all** servers incl. stopped) → insert `CREATING` → `docker createContainer` → CAS-claim containerId → `docker start` → `CREATING → RUNNING`. Failures: create fails → compensation (delete row, or mark `ERROR` if a managed container was found); start fails → `ERROR`. No orphan DB rows; a crash mid-create is settled by startup reconciliation.

### 11.4 Resource admission `[IMPLEMENTED]`

- Create: `freeDiskMb ≥ MIN_FREE_DISK_MB` (statfs on `/mc-data`) and `sum(all memoryLimitMb) + requested ≤ totalRamMb × MAX_MEMORY_RATIO` (docker.info). Sum of ALL servers (stopped servers consume disk and will consume RAM).
- Start: same disk check; memory sums non-`STOPPED` servers, excluding the target.
- Restart: graceful stop occurs first, then the same disk and memory admission runs. A 422 admission failure after that stop leaves the target STOPPED.
- Failure envelope: `422 { statusCode, error: 'InsufficientResources', message, details: { resource: 'disk'|'memory', availableMb, requiredMb, totalMb } }`. Unavailable host info → 503.

### 11.5 Graceful stop `[IMPLEMENTED]`

`RUNNING → STOPPING` → `rcon-cli say '§cServer closing in N seconds…'` → wait `STOP_WARN_SECONDS` (0–300) → `rcon-cli save-all` → 3s → `docker stop` (`t: 15`; `t: 10` if RCON failed). RCON failure degrades to direct stop. Restart runs the full stop then the start sequence — never `docker restart`.

### 11.6 Deletion `[ACCEPTED: D-3]`

**Current v1 behavior (`[IMPLEMENTED]`):** requires STOPPED → CAS to STOPPING → `docker remove(force:false)` → delete DB row (with truthful reconciliation on failure) → **HTTP 202 returned for a fully synchronous operation**. The host data directory `{MC_DATA_PATH_HOST}/{serverId}` is **never removed** — no backup, no `pendingDeleteAt`, no cleanup job, no recovery window.

**Retained-data contract:** removing a server removes its container and panel registration; world data remains at `<MC_DATA_PATH_HOST>/<serverId>` and can be deleted manually. To remove it, an operator MUST provide the exact host root and server UUID; the guarded command below displays the target and refuses empty, non-absolute, malformed, or wildcard-like inputs. Deletion is irreversible and the command contains no wildcard:

```bash
: "${MC_DATA_PATH_HOST:?Set MC_DATA_PATH_HOST to the absolute host data root}"
: "${SERVER_UUID:?Set SERVER_UUID to the exact server UUID}"
case "$MC_DATA_PATH_HOST" in /*) ;; *) printf '%s\n' 'MC_DATA_PATH_HOST must be absolute' >&2; exit 1 ;; esac
if [[ ! "$SERVER_UUID" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-5][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$ ]]; then
  printf '%s\n' 'SERVER_UUID must be a UUID' >&2
  exit 1
fi
target="$MC_DATA_PATH_HOST/$SERVER_UUID"
printf 'Deletion target: %s\n' "$target"
printf '%s\n' 'WARNING: this permanently deletes retained Minecraft data and cannot be undone.'
read -r -p 'Type DELETE to continue: ' confirmation
[ "$confirmation" = DELETE ] || { printf '%s\n' 'Aborted.'; exit 1; }
rm -rf -- "$target"
```

No runtime deletion behavior or HTTP status changes are implied by this manual procedure. Tombstone/backup/sweeper/restore behavior remains deferred.

### 11.7 Startup reconciliation `[IMPLEMENTED]`

`onModuleInit` inspects every non-`STOPPED` row: container inspect → `RUNNING` if running else `STOPPED`; container missing → managed-label lookup → `STOPPED` with containerId cleared; writes are CAS-guarded (status + containerId + `updatedAt` microsecond equality). Daemon unavailable → rows left untouched.

---

## 12. Error contract

### 12.1 Stable-v1 API errors `[IMPLEMENTED]`

Every HTTP request receives a server-trusted correlation ID. A bounded safe
`X-Request-Id` value is accepted; malformed or oversized values are replaced
with a UUID. The response always echoes the chosen ID in `X-Request-Id`.

Application errors use one envelope:

```json
{ "statusCode": 403, "error": "AccountPending", "message": "human text", "details": {}, "requestId": "uuid" }
```

`error` is a stable machine code and clients MUST NOT switch on `message`.
Validation errors use `ValidationError` with bounded message details.
Known domain codes (including auth/session and `InsufficientResources`) are
preserved; generic Nest, dependency, database, rate-limit, not-found,
conflict, and unexpected errors map to stable status-based codes. Internal
exception details, SQL errors, Docker errors, stack traces, tokens, secrets,
and filesystem paths are never returned.

The request middleware logs a structured `http.request` event and the global
filter logs a structured `http.error` event; both include the request ID.
Successful response bodies remain unchanged.
---

## 13. Configuration contract

### 13.1 Production preflight `[IMPLEMENTED]`

`NODE_ENV=production` boot fails fast unless: `DATABASE_URL` is a valid postgres URL; `MIGRATION_DATABASE_URL`, when present, passes the same URL checks (it is not required for the split Compose app container); `JWT_SECRET` ≥ 32 chars and not the placeholder; `JWT_EXPIRES_IN` non-empty; `ENCRYPTION_KEY` is exactly 64 hex chars; `DOCKER_SOCKET` is an absolute socket path (no `tcp://`); `CORS_ORIGIN` is a single absolute origin (https, or loopback) with no path/query/credentials. Boot migrations run before the app listens (advisory-locked) only when `MIGRATION_DATABASE_URL` is a non-empty trimmed string; otherwise boot logs `Database migrations delegated to the migrate service` and Compose runs the one-shot `migrate` service first. **B-P2-10 implemented:** production preflight is a declarative Zod schema in `src/config/env-schema.ts` (`envSchema`, covering all consumed variables with documented defaults/ranges, static error messages and no values/URLs/secrets in errors) applied by `runProductionPreflight` through `ConfigService`; failures still throw the generic `Missing required environment configuration`. `ConfigModule` remains a plain global env loader (not a `validate` hook) so non-production dev/test behaviour and live env overrides are unchanged; tolerant flags keep their documented fallback (`SERVER_CONSOLE_ENABLED` invalid disables, `SWAGGER_ENABLED` invalid falls back, invalid `PANEL_VERSION` falls back to package version).

### 13.2 Environment variables — consumed vs declared

Consumed `[IMPLEMENTED]`: `DATABASE_URL` (runtime app role), `MIGRATION_DATABASE_URL` (migration role; boot migrations only when explicitly set, otherwise Compose migrate service), `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` (single TTL source for refresh JWT exp, DB `expiresAt`, cookie maxAge — B-P1-5), `GOOGLE_CLIENT_ID` (enables `googleOAuth` capability + issuance), `SETUP_TOKEN` (optional first-admin bootstrap token; verbatim when configured, generated once and logged once when absent — §8.1), `ENCRYPTION_KEY`, `DOCKER_SOCKET`, `DOCKER_NETWORK`, `MINECRAFT_IMAGE`, `MC_CPU_NANO_CPUS`, `MC_PIDS_LIMIT`, `MC_DATA_PATH`, `MC_DATA_BIND_SOURCE`, `MC_PORT_MIN`, `MC_PORT_MAX`, `MIN_FREE_DISK_MB`, `MAX_MEMORY_RATIO`, `STOP_WARN_SECONDS`, `REQUIRE_ADMIN_APPROVAL`, `SERVER_CONSOLE_ENABLED` (exact `true`/`false`, default `false`; console broker flag, §17.2.1), `SERVER_CONSOLE_STREAM_ENABLED` (exact `true`/`false`, default `false`; read-only console-stream flag, §17.2.2), `SERVER_FILESYSTEM_ENABLED` (exact `true`/`false`, default `false`; backups flag), `FS_HELPER_URL`, `FS_HELPER_TOKEN_FILE`, `FS_BACKUP_QUOTA_BYTES` (helper URL/token/quota; the helper-only `FS_PROBE_ROOT` is Compose overlay configuration, not a backend env key), `CORS_ORIGIN`, `PORT`, `PANEL_NAME`, `PANEL_DESCRIPTION`, `PANEL_VERSION` (optional display override; default package.json version), `SWAGGER_ENABLED` (explicit `true`/`false`; default off only for the literal `NODE_ENV=production`, on otherwise; disabled `/docs` and `/docs-json` return 404; enabled production `/docs` is unauthenticated on the panel origin), `PANEL_VERSION` override validated as a display version string (`[0-9A-Za-z][0-9A-Za-z._+-]{0,63}`, otherwise the package.json version), `NODE_ENV` (cookie/preflight behavior). All consumed variables are described by the declarative Zod schema `envSchema` in `src/config/env-schema.ts` (documented defaults/ranges, static messages); production preflight validates through it (§13.1, B-P2-10). `ADMIN_DATABASE_URL` is consumed only by `migrate-cli`/Compose `migrate` for one-time role/ownership provisioning and is intentionally absent from `nestjs`; the schema keeps it optional for migrate-only validation. `POSTGRES_USER` stays `minepanel` superuser. `MIGRATION_DATABASE_URL` takes precedence over `DATABASE_URL` in `drizzle.config.ts`; plain local dev can fall back to `DATABASE_URL`.

`LOGIN_THROTTLE_LIMIT` and `LOGIN_THROTTLE_TTL_MS` were removed. Login route
throttling remains explicit in code: Nest provides coarse source throttling,
while `LoginAbuseService` adds bounded account/source progressive protection.
`SMTP_*` and `MICROSOFT_*` remain reserved for future features. `DOMAIN` is
consumed by Caddy only. `DOCKER_GID` is Compose-only (`group_add` for the socket; default 999). `PANEL_ASSETS_PATH` is not mounted or consumed;
panel/logo endpoints are future work. `MC_DATA_PATH_HOST` is Compose-only and
required by `${MC_DATA_PATH_HOST:?}`.

### 13.3 Reverse-proxy contract `[IMPLEMENTED]`

The only inbound path is Caddy on the `app` network; `trust proxy = 1` is set (`main.ts`). Publishing the backend port directly breaks throttling and the CSRF same-origin check — **MUST NOT** happen (§4.2). Caddyfile forces `https://{$DOMAIN}`; `CORS_ORIGIN` is never derived from `DOMAIN` and must be set explicitly.

---

## 14. Testing and release gates

### 14.1 Unit tests `[IMPLEMENTED]`

Unit suites remain colocated and use mocked `DRIZZLE`/`DOCKERODE` providers.
They cover the stable error envelope/request IDs, UTF-8 password boundaries,
progressive login abuse, CPU/PID/image HostConfig guardrails, and existing
auth, setup, lifecycle, gateway, admin, and DTO behavior.

### 14.2 e2e `[IMPLEMENTED]` — real boundary

PostgreSQL e2e suites run against live loopback PostgreSQL with Docker mocked.
The release-gated `trusted-lifecycle` job additionally runs
`scripts/docker-lifecycle-smoke.mjs` against a real Docker daemon.


| Job | Runs | Trigger |
|-----|------|---------|
| `test` | package-script contract, deployment contract, `lint:ci` (typecheck + anti-slop oxlint + Biome), build, anti-slop rule tests, TOTP smoke, Jest in-band | pull request or `master` push |
| `migration` | full `db:migrate` chain on a fresh PostgreSQL 16 | pull request or `master` push |
| `e2e` | migrations + e2e on live PostgreSQL, no daemon | pull request or `master` push |
| `image` | build amd64, degraded-mode smoke, image-content assertions, bcrypt load, Trivy CRITICAL + fixed-HIGH | pull request or `master` push |
| `trusted-lifecycle` | build + migration + real create/run/RCON-stop/delete/data-retention lifecycle, then stopped-server backup smoke on an isolated helper bridge | `master` push or `v*` tag only |
| `publish` | trusted daemon smoke, multi-arch (amd64/arm64) GHCR push with SBOM/provenance | `master` push or `v*` tag only |

`trusted-lifecycle` and `publish` **never run on pull requests**; a PR build is exercised only in
degraded mode without a Docker socket. All jobs are skipped for changes limited to
`README.md`, `SPEC.md`, `AGENTS.md`, `roadmap.json`, `LICENSE`, `docs/**`, `.github/FUNDING.yml` and
`.vscode/**` (see the workflow's `paths-ignore`).

The trusted lifecycle uses an isolated temporary data root, a unique bridge
network, strong cleanup assertions, and proves retained data before cleanup.

### 14.3 Coverage status `[IMPLEMENTED]`

Setup race and throttling retain live-Postgres coverage; refresh rotation
concurrency retains exactly-one-winner coverage. The trusted lifecycle now
covers real container configuration, readiness, graceful RCON stop, removal,
and retained data semantics.

Measured at revision `6b703c935ac9ee843d2c98bd902ae7946d9f13f9`: 44 unit suites with 760 tests and
13 live-PostgreSQL e2e suites with 91 tests (§B.2). The Phase 2A tree (2026-12-17) adds three unit suites and runs 47 unit suites with 778 tests and 13 live-PostgreSQL e2e suites with 93 tests (including 9 migration e2e tests); the real-Docker trusted lifecycle was not re-run. Two coverage boundaries are intentional and must
not be misrepresented:

* **Docker is mocked in unit and e2e suites.** No e2e suite creates a real Minecraft container; only
  `scripts/docker-lifecycle-smoke.mjs` (`bun run docker:lifecycle`, the release-gated
  `trusted-lifecycle` job) exercises the real daemon.
* **The PR `image` job runs without a Docker socket** and asserts degraded-mode behaviour only. The
  daemon-backed health-200 smoke runs in the trusted `publish` job.

Local commands, the e2e database guard, and the per-change validation expectations are in
[`DEVELOPMENT.md`](./DEVELOPMENT.md) §6.


---

## 15. Implemented feature matrix

Verified against commit `f638031e737117264455132de0668c0cbb9528c4` on 2026-08-27, and re-verified against the documentation revision `6b703c935ac9ee843d2c98bd902ae7946d9f13f9` (see Appendix B for the re-verification evidence). `✓` = implemented and tested as noted; `(✓)` = implemented, partial/indirect test coverage.

| Domain | Feature | Status | Evidence |
|--------|---------|--------|----------|
| Auth | register / login (timing-equalized, dummy hash) | ✓ | `auth.service.ts`, unit+e2e |
| Auth | progressive account/source login abuse throttling | ✓ | `login-abuse.service.ts`, unit |
| Auth | HttpOnly cookie sessions (access 15m / refresh 7d) | ✓ | `auth.controller.ts`, e2e |
| Auth | refresh rotation (atomic, jti-keyed, exactly-one-winner) | ✓ | `auth.service.ts`, e2e concurrency |
| Auth | Google OAuth (challenge + local JWKS + session reuse) | ✓ | `google-token.service.ts`, `google-oauth.service.ts`, e2e |
| Auth | logout / logout-all / sessions list / revoke one | ✓ | `auth.controller.ts`, unit+e2e |
| Auth | password change (keep current session) | ✓ | `users.service.ts`, unit |
| Auth | forced recovery (admin temp password, mustChangePassword) | ✓ | `auth.service.ts`, `jwt-auth.guard.ts`, unit |
| Auth | TOTP 2FA: setup/confirm/verify/disable, backup codes, lockout | ✓ | unit+e2e |
| Auth | account status enforcement (PENDING/BANNED, DB-fresh) | ✓ | `access-token.service.ts`, unit |
| Setup | status + transactional first-admin bootstrap with token/throttle | ✓ | `setup.service.ts`, unit + live-Postgres e2e |
| Admin | user list/filter, role/status changes, last-admin guard | ✓ | `admin.service.ts`, unit+e2e |
| Admin | temp-password reset, emergency 2FA removal | ✓ | `admin.service.ts`, unit |
| Admin | MOD permission grant/list/revoke (global + per-server) | ✓ | `admin.service.ts`, unit |
| Servers | create+start, list, get (visibility-filtered), requestable discovery | ✓ | `servers.service.ts`, unit+e2e |
| Servers | start/stop/restart with CAS + advisory lock | ✓ | unit+e2e |
| Servers | graceful stop (RCON warn → save-all → docker stop) | ✓ | `docker.service.ts` RCON exec, e2e (mocked) |
| Servers | resource admission (disk statfs, memory ratio) | ✓ | unit |
| Servers | startup reconciliation | ✓ | unit |
| Servers | delete: container+row, data retained (202 sync) | ✓ | `servers.service.ts:465-494` |
| Access | request/approve/revoke, OPEN/REQUEST/PRIVATE, non-disclosure | ✓ | `server-access.service.ts`, unit |
| Docker | socket-only client, degraded mode, guardrail container spec | ✓ | unit |
| Docker | memory/CPU/PID limits, immutable image identity, retained-data lifecycle | ✓ | `docker.service.ts`, trusted lifecycle job |
| Docker | host info, statfs disk, free mem | ✓ | unit |
| Gateway | WS auth (cookie/event), ADMIN metrics room, `system.stats` 10s | ✓ | `events.gateway.ts`, e2e |
| Common | CSRF origin guard, exact-origin CORS, helmet, ValidationPipe | ✓ | unit |
| Errors | stable envelope, request IDs, validation/PG/domain normalization | ✓ | common filter and middleware unit tests |
| Deploy | compose image prefetch, resource config, preflight, boot migrations | ✓ | deployment contract and trusted lifecycle jobs |
| Deploy | non-root runtime (`10001:10001`) for `nestjs` and `migrate`, `cap_drop: [ALL]`, `read_only: true`, `/tmp` tmpfs, `group_add: DOCKER_GID` for the Docker socket | ✓ | `Dockerfile`, `docker-compose.yml`, CI smoke flags, `check:deployment` |
| Deploy | `package.json` version as single source for `GET /api/info`, `/health`, Swagger (`PANEL_VERSION` optional override) | ✓ | `src/common/panel-version.ts`, `app.controller.ts`, `swagger.ts`, unit tests |
| API | Swagger UI `/docs` and `/docs-json` gated by `SWAGGER_ENABLED` (production default off; explicit `true`/`false`; disabled = 404) | ✓ | `src/swagger.ts`, `src/swagger.spec.ts` |
| Docker | managed `mc` bridge ICC/egress behaviour documented truthfully; per-server networks remain `[PROPOSED]` | (✓) | `SPEC.md` §4.2/§10.3, `docs/servers.md` (documentation only) |
| API | protocol-1 capability discovery with no-store | ✓ | `app.controller.ts`, unit |
| Audit | append-only `audit_log` service + DB append-only triggers | ✓ | `src/audit`, migrations `0007`–`0008`, migration e2e |
| Audit | call-site wiring for 28 of 30 mutating HTTP endpoints (2 documented exceptions in §15) + bootstrap/reconcile/compensation/transitions/session revocations | ✓ | `src/audit/audit-actions.ts`, service specs, `test/audit-wiring.e2e-spec.ts` |
| Audit | `X-Request-Id` → AsyncLocalStorage requestId propagation and explicit-null override | ✓ | `src/common/request-context.ts`, `request-id.middleware.ts`, unit + e2e |
| Audit | best-effort `FAILURE` entries for login/2FA/setup/denied privileged attempts | ✓ | service specs, `test/audit-wiring.e2e-spec.ts` |
| Events | framework-neutral `system_events` model + best-effort in-process fanout | ✓ | `src/system-events`, unit |
| Events | state-change event emission (`server.status.changed`, access/user/permission/session/setup events) and JSON-only payloads | ✓ | service specs, `test/audit-wiring.e2e-spec.ts` |
| Database roles | three-role split (`minepanel` break-glass, `minepanel_owner` migrator/schema owner, `minepanel_app` runtime DML), idempotent provisioning/ownership sweep, dynamic append-only grant revoke + self-check, upgrade path and fail-closed guard | ✓ | `src/db/roles.ts`, `src/db/migrate-cli.ts`, `src/db/roles.spec.ts`, `test/database-roles.e2e-spec.ts` |
| Backups | stopped-server backup API + Rust helper archive/manifest/quota/store behind `SERVER_FILESYSTEM_ENABLED=false`; opt-in Compose overlay and trusted backup smoke | (✓) | `src/filesystem/`, `fs-helper/`, `docker-compose.backups.yml`, `scripts/backup-smoke.mjs`; enable gate green in run `50490451820` (`e94a76e`), helper digest `sha256:30f9f0b5…`; flag default off |
| Database roles | runtime role privilege denial (UPDATE/DELETE/TRUNCATE 42501 even with owner-disabled triggers), no DDL/trigger-disable/`session_replication_role`/`drizzle` access, one-shot `migrate` Compose service and CI smoke/role assertions | ✓ | `docker-compose.yml`, `.github/workflows/ci.yml`, `test/database-roles.e2e-spec.ts` |

**Deferred or not implemented:** `@nestjs/schedule` cron, `nestjs-pino` logging, `/users` controller, `/versions`, `PATCH /servers/:id` (config), `PATCH /servers/:id/version`, server/panel icons, `/panel/logo`, `/system/stats` REST, GitHub OAuth, magic links, Minecraft linking endpoints, invitations, API keys, webhooks, scheduled tasks, notifications, plugins, file manager, player management, proxies, Bedrock, `Ban` table, an MCP server or MCP transport of any kind (§17.6), and pagination beyond `GET /servers`.

Deliberately not audited or event-emitting in Phase 2A: `POST /auth/refresh` (routine session rotation on every refresh; no privilege change) and `POST /auth/oauth/challenge` (ephemeral five-minute anti-replay challenge whose insertion/consumption is part of the audited OAuth login/link outcomes). The `GET /setup/status` singleton upsert is state initialization only, not a privileged mutation. `AGENT` attribution is reserved with no producer.

---

## 16. Backlog identifier registry

This section is only an index of the stable identifiers this specification references. Roadmap state, sequencing, dependencies, gates and acceptance conditions live in `ROADMAP.md`.

### 16.1 Completed — stable-v1 hardening `[IMPLEMENTED]`

- **B-NEXT-1:** stable error envelope, validation normalization, request IDs, `X-Request-Id`, and structured correlation logs (§12).
- **B-NEXT-2:** strict 72 UTF-8-byte password policy across registration, login, setup, recovery, and password changes; existing bcrypt hashes remain usable when their credential is within policy (§18.1).
- **B-NEXT-3:** dead `LOGIN_THROTTLE_LIMIT` and `LOGIN_THROTTLE_TTL_MS` variables removed (§13.2).
- **B-NEXT-4:** bounded progressive account/source abuse protection layered with coarse source throttling; account-wide hard lockout is avoided.
- **B-NEXT-5:** operator-configured global `NanoCpus` and `PidsLimit` guardrails on managed containers (§10.3).
- **B-NEXT-6:** one required `MINECRAFT_IMAGE` identity shared by Compose prefetch and backend-created containers; the shipped default is a verified amd64/arm64 digest.
- **B-NEXT-7:** trusted CI runs create → ready → graceful RCON stop → delete and proves retained data (§14.2).
- **B-P2-10:** production preflight is driven by the declarative Zod environment schema `src/config/env-schema.ts` (§13.1).

### 16.2 Completed — session and identity corrections

- **B-P1-2:** refresh failures return stable 401 machine codes, never 500 (§8.3).
- **B-P1-3:** `GET /auth/sessions` returns only unexpired rows (§8.3).
- **B-P1-5:** `JWT_REFRESH_EXPIRES_IN` is the single TTL source for the refresh JWT, DB `expiresAt`, and cookie `maxAge` (§8.3).
- **Role separation (Phase 3 prerequisite, `[IMPLEMENTED]`):** runtime role cannot mutate append-only `audit_log`/`system_events` at privilege level (UPDATE/DELETE/TRUNCATE denied with 42501 even with owner-disabled triggers), cannot DDL/disable triggers/set `session_replication_role`/read `drizzle`; migrator role owns schema objects; provisioning/ownership sweep/grants are explicit and idempotent with one-time `ADMIN_DATABASE_URL`; migration ordering note unchanged (§6.1.1, §B.5).

### 16.3 Future design constraints `[ACCEPTED]` / `[PROPOSED]`

- **B-P1-4 / D-6:** WebSocket authentication gains a single-use ticket; the cookie handshake remains the fast path (§8.6). D-6 is adopted (2026-12-18): ticket primary for the new `console-stream` capability only, cookie-first unchanged for `/` (§8.6, §17.2.2).
- **B-COMPAT-1:** hosted-browser compatibility is reassessed only if product requirements expand beyond the supported matrix; PKCE remains unimplemented and is not a Stable-v1 gap (§8.5, §17.4).
- **Phase 3 RCON:** a pluggable command broker with Docker-exec as the default transport; a permanent TCP connection pool is not a prerequisite (§17.2).
- **Phase 3 filesystem writes:** all data-tree mutation stays blocked until the adopted D-8 boundary (§10.4) is implemented (§17.2).

Backlog and decision identifiers not indexed by the sections above are recorded in `ROADMAP.md` §8 and in the decision register (§19) respectively.

Future tracks with binding constraints in §17: MCP Server / Agent Interface (§17.6), conditional on the Elysia 2 port (§17.5).

---

## 17. Future design constraints

Only current behavior is normative unless a future item is explicitly marked `[ACCEPTED]`. Phase scope, sequencing and gates are in `ROADMAP.md`; this section records only the normative constraints that future implementations must satisfy.

### 17.1 Identity linking `[IMPLEMENTED — CORE SCOPE]`

Implemented: challenge-bound Google OIDC login and account linking, nullable provider-compatible password storage, and the `LinkConfirmationRequired` refusal to link silently by verified-email match.

The Google flow verifies the ID token locally against a configured audience, requires a verified email, binds the credential to a single-use backend challenge carried through the provider `nonce`, and forbids silent email-match linking. **Future providers MUST preserve equivalent token binding and explicit linking confirmation.**

The presence of `users.minecraftUUID`, `users.minecraftName`, `users.githubId` and `users.minecraftVerified` columns does **not** mean any linking flow is implemented; no code path writes them (§6.1).

### 17.2 Core operations — constraints on future design

These constraints bind any future implementation of the Phase 3 items listed in `ROADMAP.md` §5:

1. **RCON.** The command surface MUST be a broker/service with pluggable transport. Docker-exec is the default transport because the backend is intentionally off the Minecraft container network; a permanent TCP connection pool is not required, and TCP RCON is optional. Slice 1/2 implement the flag-gated ADMIN and MOD (`SERVER_CONSOLE_EXECUTE`, checked after visibility) console broker described in §17.2.1; streaming, MCP and TCP RCON remain future work. The existing graceful-stop `executeRconCommand` path is unchanged and the console path MUST NOT reuse its `Cmd` construction (different `User`, `--` single-argument invariant and watchdog).
2. **Filesystem writes.** Every data-tree mutation (backup, restore, file manager, plugin/mod install) MUST stay blocked until the adopted D-8 write boundary (§10.4) is implemented and verified; the backend data mount stays read-only until then.
3. **Path safety.** Any data-tree file operation MUST implement the normative algorithm in §18.2 on resolved paths, never on string prefixes.
4. **Archive safety.** Any restore or archive extraction MUST satisfy §18.3.
5. **Backup consistency.** Any snapshot of a running server MUST satisfy §18.4.
6. **Audit and events.** Any Phase 3 mutation that changes server data or access MUST emit its audit entry in the same DB transaction as the mutation, using the centralized vocabulary in `src/audit/audit-actions.ts` and the attribution/metadata rules in §6.1.1; any state change consumed by Phase 2B/3 MUST emit the matching system event with a `from`/`to` payload. `FAILURE` entries remain best-effort outside the transaction.

### 17.2.1 Console command broker — Slice 1 + Slice 2 `[IMPLEMENTED — flag off by default]`

Slice 1 is a synchronous REST broker, not a generic terminal, streaming protocol or TCP RCON client; it adds no schema migration, enum or new persisted state. Slice 2 adds only the forward-only `mod_permission` enum value `SERVER_CONSOLE_EXECUTE` (`drizzle/0009_first_tana_nile.sql`: `ALTER TYPE ... ADD VALUE`; no table/column) and exposes it through the existing ADMIN grant/revoke endpoints (global or per-server scope); no new route or endpoint is added.

- **Feature flag and capability.** Only `SERVER_CONSOLE_ENABLED` (default `false`, exact `true`/`false`; invalid values disable with a static boot warning) gates the route, propagated only to the backend Compose service. Off: `POST /api/servers/:id/console/commands` returns a uniform `404 NOT_FOUND` for authorised callers (the flag is checked before route body/command parsing, so malformed commands get the same 404 as valid ones) and `GET /api/info` publishes `capabilities.servers.consoleCommands=false`; off never starts an exec. Rollback is setting the flag to `false` and restarting the backend; audit/event rows are preserved.
- **HTTP contract and authorization.** `POST /api/servers/:id/console/commands` is `@Roles('ADMIN', 'MOD')` with `@RequiresPermission('SERVER_CONSOLE_EXECUTE')` (deferred to the broker for this route, see below), the existing JWT/CSRF/throttle guards, UUID `:id`, `Content-Type: application/json`, body exactly `{ "command": "list" }` or `{ "command": "say <testo>" }` (UTF-8 well-formed, max 256 bytes, no C0/C1/DEL/CR/LF/NUL/U+2028/U+2029/lone surrogate; exact lowercase verb with one ASCII space after `say` and a non-whitespace first text character; no trim, slash alias or rewriting; extra fields rejected without echoing caller input). Violations are `400 ValidationError`. ADMIN behaves as in Slice 1 without any permission query. MOD requires a DB-fresh `SERVER_CONSOLE_EXECUTE` grant (global or scoped to `:id`) evaluated after visibility: a grant never grants visibility, so a hidden `REQUEST`/`PRIVATE` target without `APPROVED` access (and any missing/`CREATING` target) returns the same `404` as absence, while a visible target without the grant returns `403`; `ownerId`, previous grants, `SERVER_LIFECYCLE` and `SERVER_CONFIG` are never equivalent to `SERVER_CONSOLE_EXECUTE`; revocation denies the next request (DB-fresh); forced-recovery and non-`ACTIVE` accounts keep the existing `JwtAuthGuard`/broker behavior. USER → `403` from `RolesGuard`; feature off → uniform `404` before body parsing for ADMIN and MOD alike. Missing/hidden/`CREATING` target or feature off → `404`; non-`RUNNING`, unprovisioned, missing/stopped/unmanaged container or row/container changed before start → `409 ConsoleTargetUnavailable`; same-server attempt, drain hold or conflicting lifecycle/backup/restore/filesystem/scheduled-backup claim on the target → `409 ConsoleBusy` at the console (lifecycle/domain callers keep their existing `409` busy envelopes); rate/slot saturation → `429 RATE_LIMITED`; slot capacity exhausted by active or drain-held slots → `429 RATE_LIMITED` without a finite `Retry-After`; the per-user/global rate window keeps a finite `Retry-After`; ownership loss, shutdown or boot barrier → `503 ConsoleStateUnavailable`; expired session → `401`; Docker unreachable → `503 DockerUnavailable`; RCON/CLI/config/stream/raw-budget failure → `503 RconUnavailable`; transport deadline or watchdog exit → `504 ConsoleTimeout`; DB state or audit uncertainty → `503 ConsoleStateUnavailable`/`503 ConsoleAuditUnavailable`. All console responses, including errors, carry `Cache-Control: no-store` and use the §12 envelope; the adapter alone maps broker failures.
- **Guard order and non-disclosure.** The global `PermissionsGuard` enforces `@RequiresPermission` routes through the shared DB-fresh lookup `hasModPermission` (`src/auth/mod-permission-policy.ts`), but skips routes marked `@DeferPermissionCheck()` so it cannot turn a hidden target into a role/permission oracle. The console route keeps both decorators, and `ConsoleBrokerService` performs the same lookup itself regardless of adapter, after flag, fresh principal, and visibility: hidden target → `404`, visible target without grant → `403 Forbidden`, visible with grant → proceed. The same fresh role, status, visibility, `containerId` and MOD grant are decided at start as one fresh narrow SQL snapshot after the ordered shared target/fence locks, sharing the existing visibility/PBAC semantics; the monotonic timestamp is recorded immediately before that policy query. The `beforeStart` confirmation transaction commits the snapshot decision and the dispatch audit atomically; at the single `exec.start` call edge the broker requires that acknowledged commit, an unexpired trusted access credential (`AccessTokenPrincipal.exp` carried from `JwtAuthGuard` with no new HTTP field, cookie, scope or refresh behavior), and at most 250 ms since the recorded timestamp including commit acknowledgement and the final outside-PG runtime/proof check. A late, missing, expired or uncertain confirmation returns not-started without automatic redo. Revocation committed before the final snapshot denies; revocation between that snapshot (including after commit) and the start call may allow one already-confirmed start (accepted bounded residual; no PG lock spans Docker I/O and no remote cancellation is claimed). The permission authorizes no lifecycle, filesystem, plugin or access-management operation, and `executeRconCommand` (graceful stop) and its `Cmd` construction remain untouched.
- **Broker, visibility and limits.** The controller passes only the authenticated principal ID, `:id` and body; `ConsoleBrokerService` revalidates the DB-fresh user role (`ADMIN` or `MOD`), `ACTIVE` status and no forced recovery from PostgreSQL, reuses the `ServersService` visibility predicate and verifies `RUNNING` + non-null `containerId`; MOD permission is checked after visibility and before state/dispatch. Immediately before start the confirmation transaction repeats the target/fence locks and decides the fresh role/status/visibility/action-grant/expiry snapshot described above; the synchronous start edge rechecks the acknowledged confirmation, credential expiry, authorization age, ownership/shutdown/deadline and target run identity. Any change fails closed without start. In-memory admission limits: one slot per server + four global slots acquired atomically (no queue), a 6/user/60 s + 30/global/60 s fixed-window rate limit (`1024` user-bucket cap, saturation fail-closed `429`, no active-bucket eviction), and a 10 s cooldown that is a floor rather than a release guarantee. A start outcome that lacks terminal proof holds both the affected server and its charged slot beyond 10 s until verified drain proof or safe disposition, whichever is later; no automatic retry or separate daemon polling loop runs, late post-abort results are discarded, and no new capacity is granted while held. The per-user/global rate is charged before slot reservation even for attempts then rejected with `409 ConsoleBusy` (deliberate: one debit per attempt taken in charge even if transport never runs).
- **Docker transport.** `DockerService` remains the sole Dockerode owner; a private injectable `ConsoleTransport` adapter uses a narrow path with a shared 10 s monotone budget (`AbortSignal`, late-stream destroy guard, no start after deadline). Inspect verifies exact container ID, `minepanel.managed=true`, `minepanel.server-id=<serverId>`, `Running === true`, not paused/restarting and a non-empty UTC `State.StartedAt` run identity; never exposes `Config.Env`. Fixed `exec` options: no stdin, stdout+stderr attach, `Tty: false`, `Privileged: false`, `User: '1000:1000'`, `Detach: false`; fixed argv `timeout -k 1s 7s rcon-cli --host=127.0.0.1 --port=25575 --config=/data/.rcon-cli.yaml -- <commandLine>` with exactly one non-empty validated argument after `--` (no shell, no interactive mode, never a fallback without watchdog). Each single-use ticket handoff is recorded once (duplicate handoff rejected); the trusted Docker transport mints an opaque runtime-authenticated `ExecutionReceipt` through a module-private constructor and `WeakMap`, bound to the exact ticket object, server, reservation generation, process ownership epoch, run identity, exec ID when created and a monotonically increasing inspection sequence for that exact exec. Only a read-only verifier is exported to admission callers; receipts never allocate slots and are weakly keyed to live transports. `NEVER_INVOKED` is issued only before the start edge when the invocation is permanently disabled; `EXIT_CONFIRMED` only from an exact bound exec terminal inspect with accepted start or equivalent evidence and an integer exit code (including non-zero); `OUTCOME_UNKNOWN` otherwise (a bare daemon 404, timeout, aborted stream or local stale handle is not invalidation). `finish(reservation, receipt?)` requires a valid matching receipt from the exact transition (strictly newer inspection sequence for an upgrade); missing, forged, cast, mismatched, stale/regressing or replayed receipts leave the reservation counted/held and never return capacity, and `cancelUnused(reservation)` is allowed only before any handoff, atomically invalidating the ticket. Custom incremental Docker multiplex parser (8-byte header, type 1/2, big-endian length): consumes slices without allocating on declared length; stdout retained max 16 KiB, stderr content discarded and only byte presence recorded, raw stream budget 1 MiB including headers/stderr, framing/error/raw-limit/EOF-mid-frame/close-before-end failures return no partial output. Output is UTF-8 decoded with invalid-sequence replacement and cap-trimmed incomplete tail; ANSI CSI sequences (including always-on `rcon-cli` 1.7.7 `\x1b[0m` and `§x` colour codes converted to CSI) are removed, then remaining C0/C1/DEL except LF/TAB are replaced; output is untrusted text. Success requires verified `exec.inspect` `Running === false`, `ExitCode === 0`, at least one stdout byte (single LF accepted), zero stderr bytes and absence of the first-line reserved warning `Weird. This response is for another request.`; watchdog exit 124/137 is timeout, other non-zero is `RconUnavailable`, missing/invalid inspect is unknown. The order inspect -> `exec create` -> `beforeStart` -> `exec.start` is kept deliberately: an exec handle created and never started after a pre-start audit/state failure remains listed in the container until restart (accepted trade-off, bounded by the rate limit); any `exec.start` throw, including daemon `500`, `404` or `409`, is recorded as start-invoked and yields `phase: 'unknown'` with an `OUTCOME_UNKNOWN` receipt, while pre-start failures issue `NEVER_INVOKED`. Destroying the stream does not kill the process: the 7s +1s watchdog bounds the client, and missing terminal confirmation retains a drain hold (`outcome: unknown`, minimum 10 s plus proof) rather than an unconditional 10 s release; only bounded timers and stream cleanup, no container kill or retry.
- **Authority lifetime and withheld results.** For foreground starts the final role/status/visibility/action-grant/access-expiry decision is one fresh narrow SQL snapshot after the shared target/fence locks (same visibility/PBAC semantics; hidden targets are indistinguishable from absence); monotonic time is recorded immediately before that query. The confirmation/dispatch-audit transaction must be acknowledged, the trusted access credential unexpired and the policy timestamp at most 250 ms old at the single `exec.start` call edge (including commit ACK and the final runtime/proof check); late or uncertain returns not-started with no automatic redo. Revocation committed before the snapshot denies; revocation after the snapshot until start can allow one already-confirmed start (accepted bounded residual). After the reply/final run check, with the ticket still held, the broker reruns a fresh caller policy snapshot before releasing any console output: hidden/absent → `404`, visible but revoked role/permission/recovery → `403`, expired session → `401`, uncertain policy → `503`; known target drift rejects independently (`409`). Every denial discards output/names with no payload/log/audit leak and no success event; the pre-start dispatch audit is preserved and a best-effort `server.console.execute` FAILURE with fixed `reason: 'result_withheld'`, `phase: 'finished'` is recorded only when terminal exit is proven, never claiming the command did not run. Release still requires the valid receipt/drain semantics above; withheld output does not roll back console effects.
- **Audit, events and response.** Before `exec.start`, the broker commits `server.console.dispatch` (`SUCCESS`, `{commandId, verb, transport:'docker_exec'}`); failure there returns `503 ConsoleAuditUnavailable` with zero start. On verified completion, `server.console.execute` (`SUCCESS`, `{commandId, verb, transport, durationMs, truncated}` where `durationMs` is an integer from a monotone clock) and `server.console.completed` (`{commandId, verb, transport, from:'DISPATCH_AUTHORIZED', to:'COMPLETED', truncated}`) commit in the same PostgreSQL transaction and the HTTP `200` `{commandId, output, truncated}` is returned only after commit; unknown outcome never substitutes a fake failure. Post-dispatch transport failures record best-effort `FAILURE` execute audit `{commandId, verb, transport, durationMs, reason, phase}` without masking the original mapped error. An unconfirmed start or unknown outcome keeps that best-effort audit at `phase: 'unknown'`; when verified drain proof later arrives no terminal-success audit or new success event is emitted. Remaining unknown/drain-held records warn and measure `rcon.start_outcome_unknown`/`rcon.drain_hold` with bounded labels only (lane/reason/minimum-elapsed), never command text, output, IDs, server/exec identity or exact liveness claims. Command text, output, hashes, Docker IDs, env, credentials and paths are never written to audit/events/logs; command text/output are never logged. `commandId` is a server-generated UUID, distinct from `X-Request-Id`; no GET/history/retry/idempotency endpoint exists.
- **Unknown/drain-hold operator drill.** The 10 s figure is a minimum cooldown, not an availability SLO or release guarantee. There is no API reset, force-unlock or automatic force-stop. After an unknown start, the operator fences all old invocations of the exact backend/target, obtains verified terminal proof for the recorded exec or independently invalidates that exact old binding's authority to start (for example verified removal of that exact old container/run, never a same-ID restart or elapsed time alone), then performs a supervised single-process re-entry; the new process still observes the boot barrier. Rollback to an unfenced binary requires verified drain and exclusive ownership first. The deploy/operator runbook documents the same drill.
- **Deferred (later slices).** WebSocket console/log streaming Slice 1 (item 2) is implemented under the adopted D-6 (§17.2.2: dedicated `console-stream` namespace with a one-time ticket, `SERVER_CONSOLE_READ`, independent `SERVER_CONSOLE_STREAM_ENABLED=false` flag, live-only Docker logs); its extended real-Docker trusted-smoke enable gate is still pending. MCP exposure and TCP RCON require separate review; the existing graceful-stop `executeRconCommand` remains untouched and the new path does not reuse its `Cmd` construction.
- **Enable gate.** Unit + e2e green is the merge baseline with the flag off; the real trusted Docker smoke (managed digest, non-root `1000:1000`, watchdog, `list`/`say` including Unicode, no `25575/tcp` mapping, backend off the Minecraft network, lifecycle regression and cleanup) is the entry gate for enabling the flag outside tests. If it has not run, the flag stays off. **Evidence (2026-12-18):** the extended real-Docker smoke ran green in the `trusted-lifecycle` job (run 50374175631 at `366d03b`): `1000:1000` prerequisites probe, watchdog fixture (exit 124), `list`/`say` with a Unicode sentinel (200), audit/event persistence with matching `commandId`/`requestId`, no sentinel leak in DB or captured logs, no `25575/tcp` port mapping, only the Minecraft container in its network, and post-command restart/stop/delete. The gate is therefore satisfied; `SERVER_CONSOLE_ENABLED` stays `false` by default and is enabled per operator configuration. Slice 2 reuses the same transport/flag/smoke gate unchanged and is covered by unit + PostgreSQL e2e MOD visibility/permission/revocation matrix.

### 17.2.2 Read-only console/log streaming — Slice 1 `[IMPLEMENTED — flag off by default]`

D-6 is **ADOPTED** (2026-12-18): per-capability WebSocket auth (§8.6, §19). Slice 1 is a live-only, read-only stream of managed-container stdout/stderr; it adds no history/replay, no commands, no stdin/terminal, no filesystem writes (D-8), no player events or per-server stats, no MCP and no TCP RCON. **Implementation status (2026-12-18):** `SERVER_CONSOLE_READ` exists in `mod_permission` via forward-only migration `0010_nappy_valeria_richards.sql` and is grantable/revocable through existing ADMIN endpoints. The Slice 1 code is implemented behind `SERVER_CONSOLE_STREAM_ENABLED=false` by default: `POST /api/realtime/ticket` (D-6 ticket minting with both cookies), static `/console-stream` Socket.IO WebSocket-only namespace, `DockerService.openManagedLogStream` log reader seam, bounded sanitized stdout/stderr batches with ACK/ring/backpressure limits, DB-fresh revocation before every batch and during quiet streams, and `server.console.stream.started` / `.stopped` audit rows. Unit tests and the PostgreSQL e2e suite with mocked Docker log seam are green. **Trusted smoke harness:** `scripts/docker-lifecycle-smoke.mjs` spawns the backend with `SERVER_CONSOLE_STREAM_ENABLED=true` in its own harness child environment only (default env/Compose remain `false`) and exercises ticket minting, quiet-stream `started`, post-open live sentinel chunks with ACK, MOD grant revocation, slot release without container restart and Docker/lifecycle invariants; this runs in the CI `trusted-lifecycle` job; **evidence (2026-12-19):** run `50415735885` at `b9ab5fb` finished with every job green and logged `trusted console stream Slice 1 smoke checks passed` (ticket POSTs for admin, resume and MOD revoke; prerequisites probe `1000:1000`; watchdog exit `124`/7089 ms; broker list/say audit+event+sentinel; post-command restart; full Docker lifecycle), so the enable gate is satisfied while the operator flag still defaults to `false`. D-8, history/replay, stdin/terminal, MCP and TCP RCON are not implemented.

- **Flag and capability.** Independent `SERVER_CONSOLE_STREAM_ENABLED` (default `false`, exact `true`/`false`; invalid disables with a static boot warning). With the flag off the ticket POST returns 404 and the namespace is unavailable; `GET /api/info` advertises `capabilities.realtime.consoleStream=true` only when on. `capabilities.realtime.websocketTicket` stays `false`; `capabilities.servers.consoleCommands` is unchanged; no protocol bump.
- **Auth (D-6).** A throttled authenticated `POST` mints a single-use, short-TTL ticket bound to one server; it requires both ordinary cookies (access via guard; refresh verified without rotation, matched to its unexpired row and `sub`) and its payload extends §8.6 to `{serverId, containerId, originOrNone, refreshRowId, accessExp, refreshExp, redeemBy, requestId}`. The ticket is consumed atomically on connect to the static `console-stream` Socket.IO namespace. The `/` gateway (`system.stats`) keeps the cookie-first handshake unchanged. Raw JWT/JTI are never exposed to JS or stored beyond the row reference.
- **Authorization and non-disclosure.** Same ordering as §17.2.1: flag -> validated input -> DB-fresh principal (`ACTIVE`, no forced recovery, role `ADMIN` or `MOD`) -> visibility -> MOD permission `SERVER_CONSOLE_READ` (new `mod_permission` enum value via forward-only migration; existing grant/revoke endpoints; no implicit grants; `SERVER_CONSOLE_EXECUTE`/`SERVER_LIFECYCLE`/`SERVER_CONFIG`/ownership never substitute) -> state. Hidden `REQUEST`/`PRIVATE` targets without approved access and non-existent/`CREATING` servers return the same 404; a visible target without the grant returns 403. The pilot is effectively ADMIN-only until an operator grants `SERVER_CONSOLE_READ`.
- **Source and limits.** `DockerService` remains the sole Dockerode boundary; source is Docker Engine container logs with `follow=true, tail=0` (stdout+stderr, no `since`, no `attach`/stdin, no exec, no file paths) after inspect verifying the exact `containerId`, `minepanel.managed=true`, `minepanel.server-id=<serverId>` and `Running`; unsupported log driver or daemon API -> `SOURCE_UNAVAILABLE`, never a fallback. One reader per server and per user, one batch in flight, bounded ring (32 KiB), batch (8 KiB) and ACK timeout (3 s), explicit close on backpressure, no queue/replay and no application-side log retention. Output is untrusted text: reuse the broker's ANSI/CSI + UTF-8 sanitization; sanitization is not redaction, so operators must verify that providers/plugins do not print secrets before enabling the flag.
- **Revocation and audit.** DB-fresh revalidation before every batch (no positive caching) and, for quiet streams, every 2 s (interval/timeout are injectable constants for deterministic tests; production defaults unchanged). Role demotion, ban, forced recovery, grant loss, session revocation or rotation, target change or DB uncertainty invalidates the stream, drops the ring and aborts the Docker reader with no further batches; a single already-queued batch is the accepted window; a quiet stream closes within 3 s plus scheduling. The start audit is committed before `started` is emitted and a best-effort stop audit records the reason; log content, tickets and secrets are never written to audit, events or logs; no `system_events` fanout is used as a revocation source.
- **Acceptance.** Unit + PostgreSQL e2e (mocked Docker) + an extended real-Docker trusted smoke (pinned digest, `started` with a quiet stream, post-start sentinel, no pre-open backlog, revocation, no exec/port/network change, lifecycle regression) before the flag is enabled outside tests. Implementation requires its own review cycle. Satisfied by run `50415735885` at `b9ab5fb` (2026-12-19); the flag remains `false` by default.

### 17.2.3 Player statistics and events — Slice 1 + Slice 2 `[ACCEPTED — sessions/statistics implemented behind flag; enable gate pending]`

The adopted design is `plans/minepanel-phase3-player-stats-events-design-20261220.md` (Daedalus, reviewed by Argus 2026-12-20: 0 P0/0 P1/0 blocking P2). Increment C storage/flag/read-API foundation, lease-gated collector and bounded 30-day retention/read horizon are implemented behind the default-off flag; statistics and the real-client enable gate remain pending (see `docs/player-telemetry.md`). The owner-only enable decisions remain open in §9 of the design: observed-best-effort coverage vs a stronger product requirement, the 30-day server-local name/activity retention and access policy, and whether history reads are audited. The recommended defaults are vanilla-only, four-server pilot, ADMIN-only until an explicit MOD grant, no IP/UUID, names/activity 30 days, and no per-read audit.

- **Source.** Hybrid, not a mod: a private semantic `list` RCON sample through the existing Docker-exec transport supplies only a fresh online count; one live-only Docker log follower per admitted server supplies observed join/leave events. Neither source repairs the other; unknown/stale/unavailable is never zero. No file reads, browser-stream subscription, plugin, MCP, TCP RCON or arbitrary command.
- **Data and retention.** Server-owned collection state, observation segments and immutable-in-normal-use events; Slice 2 adds partial-aware sessions and windowed aggregates. Normalized names only (1–16 Java characters), no IP/UUID/chat/raw lines; 30-day retention with bounded hourly cleanup; additive forward-only migrations; runtime DELETE for expiry but not UPDATE on event rows, with the grant override applied after the generic runtime sweep.
- **API and auth.** Under `/api/servers/:id`: `GET /players/summary`, `/players/events` and (Slice 2) `/players/statistics`; boot-only `SERVER_PLAYER_TELEMETRY_ENABLED=false`, exact `true`/`false`, flag-off uniform 404 with `Cache-Control: no-store` before route policy/collection, capabilities under `capabilities.servers.playerTelemetry` and `playerStatsHistory`, protocol unchanged. Existing cookie auth, DB-fresh ADMIN/MOD, visibility before the new `SERVER_PLAYER_TELEMETRY_READ` grant (never `@RequiresPermission` on these routes), USER forbidden, no cross-server reads. Signed/opaque cursors; exact per-route and per-principal rate limits; no WS in Slices 1–2.
- **Collection reliability.** One collector lease with generation fencing; DB row and Docker run identity verified around open/batches; gaps and coverage are explicit; no fabricated leaves on stop; restart/daemon/backend interruption ends a segment and reopens live-only; lifecycle never waits for telemetry; journaling is not used for telemetry.
- **Audit and operations.** No audit/system-event row per player event, sample, gap or routine GET; permission grants remain audited through the existing path; read auditing is an owner decision. Metrics are low-cardinality and contain no player/server/Docker ID labels; bounded caps, quota refusal, cleanup lag alert and flag-off disable drill are part of the pilot.
- **Gates.** Merge gate: lint/build/unit, blank+upgrade PG16 migrations and repeated runtime-role grant convergence, PG e2e (flag-off 404/no-store/no collector work, visibility/grant matrix, cursor/throttle, retention/cascade, lease/reconciliation, enum migration), and Docker-stub tests. Enable gate: pinned vanilla real-client/RCON/daemon fixture, real join/leave/rejoin/stop/restart/gap behavior, no invented events or sessions, Pi resource budget and disable/expiry drill. Restore and console flags are independent. Slice 1 estimate 28–44 h; Slice 2 18–30 h; pilot hardening 4–8 h.

### 17.2.4 Scheduler foundation — Slice 1 `[IMPLEMENTED — flag off by default; enable gate pending]`

The adopted design is `plans/minepanel-phase3-scheduler-foundation-design-20261220.md` (Daedalus, reviewed by Argus 2026-12-20: 0 P0/0 P1/0 blocking P2). PostgreSQL-only scheduler Slice 1 is implemented behind `SERVER_SCHEDULER_ENABLED=false`: migrations 0019/0025/0031 (0031 replaces the timezone CHECK and briefly takes ACCESS EXCLUSIVE on `scheduler_definitions`; apply in low traffic or behind the enable gate, no data rewrite, grants unaffected), fixed-interval planner/worker/reaper, ADMIN-only schedule API, `SERVER_CHECK` v1, audit/events, capability and docs. No Docker/RCON/filesystem/backup/restore path and no item-9 task type exists; the Pi enable gate and real-clock proof remain pending. Owner-only enable decisions remain open in §9 of the design: outage/catch-up policy, ADMIN-only standing authority, retention/evidence budget and the first real task.

- **Architecture.** PostgreSQL 16 only: schedule definitions, run history, a seeded coordination row, a leased planner with generation fencing, `FOR UPDATE SKIP LOCKED` worker claims and idempotency records. No Redis/BullMQ/new service; `SKIP LOCKED` does not enforce caps/fairness, so control-row serialization and explicit limits remain required.
- **Time.** UTC-anchored fixed intervals in Slice 1; `clock_timestamp()` after lock acquisition (never transaction-start `now()`); timezone-aware cron deferred. Catch up only the newest elapsed occurrence within five minutes; older occurrences become one `SKIPPED` summary; pause/resume never replays missed work; jitter is persisted and charged to the lateness budget.
- **Claims and delivery.** At most one durable scheduled run per occurrence and one manual acceptance per idempotency window; bounded retries (max three claims, 15 s/60 s backoff) and no exactly-once or remote-execution promise. Crash/lease expiry is reconciled by the reaper; stale generations cannot renew or commit. Future external effects require a commit-before-effect intent and `AMBIGUOUS` quarantine; Slice 1's only handler is a read-only `SERVER_CHECK` with no Docker/filesystem/RCON/backup/restore call.
- **API and auth.** Server-scoped `/api/servers/:id/schedules` ADMIN-only CRUD, pause/resume, preview, run-now and bounded history; cookie JWT/CSRF/throttles and DB-fresh visibility; no client-supplied authority, strong ETag `If-Match` (428/412), idempotency keys, no cross-server listing. Boot-only `SERVER_SCHEDULER_ENABLED=false`; flag-off subtree returns uniform 404 with `Cache-Control: no-store` before body parsing/auth/DB, capability `capabilities.servers.scheduler` on protocol 1, no disabled Swagger routes.
- **Audit, limits, operations.** Definition/run transitions and audit/system events commit atomically; no secrets/raw commands in logs. Pilot: four servers/eight definitions, one global/per-server slot, bounded run-now caps, 30-day terminal history, hourly bounded cleanup; named `drain()` before DB close and `stop_grace_period` ≥20 s; low-cardinality metrics and a Pi enable gate separate from the flag-off merge gate. Estimate 36–56 h; item 9 needs its own handler design/gate.

### 17.2.5 Filesystem writes and file manager — increments A+B `[IMPLEMENTED — flags off; C/D gates pending]`

The accepted design is `plans/minepanel-phase3-filesystem-file-manager-design-20261221.md`. Increment A provides migration `0021` boundary tables plus migration `0028` nullable approved helper proof fields (`helper_epoch`, `workspace_device`, `workspace_inode`) on the singleton enrollment, chained default-off flags, pre-body-parser ingress, operator-only enrollment/retirement under lock `7332` with strict proof validation, and lifecycle/backup/restore fences. Increments B1/B2 add the separate `files-v1` Rust helper and create-only NestJS routes behind effective writes. Helper config is `FS_FILES_HELPER_URL`/`FS_FILES_HELPER_TOKEN_FILE` (separate from backup `FS_HELPER_*`). Admission order is principal → visibility → pilot → ADMIN → validation → idempotent replay → stopped-target/mount Docker proof before admission and before commit → helper capability proof (profile, epoch, enrollment workspace device/inode, `probes.nodev`) and `/v1/files/capacity` headroom (422) → admission under `7332` with host-wide backup/restore/file-op fences and per-actor 4/min + 60/day counters; create is throttled 6/min and operation read 20/min. Verified inline create returns 201 `{operationId,status,entry}`; outstanding/replay returns 202 with `Location`; mapping is 400/403/404/409/412/413/415/422/428/429/503 with bodyless `no-store` 404 ingress and `no-store, private` enabled responses (OPTIONS preflight passes). Durability: helper operation id equals PG operation id; known pre-publication exits seal to `FAILED`, uncertain outcomes are `AMBIGUOUS`; terminal CAS + audit + `server.fs.file.status.changed` commit atomically; startup reconcile uses exact helper evidence (never blanket AMBIGUOUS); session revalidation runs around dispatch/commit and every ≤5 s during transfer; payload streaming is pull-driven with 64 KiB slices, 4 MiB cap, 5 s idle/30 s total and client-disconnect abort. ETags are opaque `"v1.<64 hex>"`; real kernel project-quota enforcement, item-10 routes, deployment, enablement and C/D real-Docker/Pi gates remain open. No flag is enabled and item 7 is not CLOSED; `roadmap.json` is unchanged. See `docs/filesystem-writes.md`.

### 17.2.6 Notifications — in-app A + SMTP email B + HTTPS webhook C `[IMPLEMENTED — flag-off; D pending]`

`SERVER_NOTIFICATIONS_ENABLED=false` and `SERVER_NOTIFICATIONS_SMTP_ENABLED=false` gate the vertical. Increment A (in-app) migration `0023` adds the leased singleton control/cursor, preferences/rules, inbox with 30-day expiry and immutable coalesce buckets, dedupe (1 h), and a future-only `system_events.notification_xid` stamped by DB default. Intake consumes committed events below the snapshot xmin in xid8/seq order with a 30 s leader lease, bounded 16-row/64-pair ticks, a 1 h horizon and a whole-batch cursor. The strict mapper covers terminal lifecycle, backup/restore, scheduler outcomes with an explicit `to` discriminator, and self-only security events; no raw payload is copied. Fan-out needs an explicit rule, fresh ACTIVE non-recovery user and current visibility; defaults are off. `/api/notifications` offers bounded HMAC-cursor list, unread count, first-read/all-read, ETag preferences and idempotent unsubscribe; the pre-body-parser ingress returns a uniform bodyless no-store 404 for the whole subtree while disabled and enabled responses are no-store.

Increment B (SMTP email) is merged flag-off at `ab0d60e255ec1b7d0572084947750cb2e204efb7` (branch `feat/notifications-b`, commits `ecbb83a`/`62898eb`/`fa00c60`, Argus re-review PASS/READY TO MERGE and B classified `VERIFIED` flag-off). Migration `0033_notifications_smtp.sql` adds `users.email_revision` + narrow trigger, email preference/rule columns with `NOT email OR in_app`, `notification_email_contacts` (180-day expiry), `notification_email_challenges` (one live/user, digest only, ≤5 failures, 15 min), `notification_deliveries` (single-slot queued `INTENT`/`UNKNOWN` evidence, unique constraints, bounded expiry) and `notification_rate_buckets` (anchored DB-clock windows). Config is static operator files/secrets only: exact flags, public-relay DNS/allowlist (`/24` IPv4, `/64` IPv6 floor), 465 implicit TLS or 587 mandatory STARTTLS, TLS 1.2+/SNI/cert/AUTH checks, 0600 owner-validated secrets/CA, no admin config or test-send UI; `capabilities.notifications` reflects `{inApp,email,webhook:false}`. API adds `/api/notifications/email/verification` (202/429 caps), `/confirm` (204/uniform 400), email preferences/readiness and email unsubscribe closing live challenges; no public RFC 8058 route. Worker is one leased global slot with verification priority, ordered CAS claims, digest committed before send, no resend after committed `INTENT`, pre-effect retry caps, ambiguous-after-DATA `UNKNOWN`, restore/revision-floor replay suppression, bounded ≤1,000-row reaper/cleanup and maintenance path that never dispatches while off. Evidence: fake-peer SMTP TLS under production Bun 1.3.14 8/8 (`bun run check:smtp-bun`), focused PG16 5 suites/51 tests incl. restore-safety/digest rollback, `test:ci` 115 suites/1,487 tests, typecheck/lint:ci/build/sealed-enrollment/deployment/scripts PASS. Full e2e/PG17 not run locally (repo CI pins PG16; full e2e at merge/CI).

Increment C (HTTPS webhook) is merged flag-off at `2a79f62c3eaf85b1caab314b9d714d083ae826db` (branch `feat/notifications-c-webhook`, commit `891504e`, base `490826c`; Argus review PASS/READY TO MERGE, C `VERIFIED` flag-off). Static operator config `NOTIFICATIONS_WEBHOOK_BINDINGS_FILE` (0600 backend-UID JSON, 1–8 bindings one assigned user/destination, port 443, fixed literal path, public-only allowlist floors), per-binding 0600 HMAC secret 32–512 chars, optional CA, `NOTIFICATIONS_WEBHOOK_CONFIG_REVISION`; `SERVER_NOTIFICATIONS_WEBHOOK_ENABLED=false` effective only with main flag/config; no admin config/test-send UI, no destination parameter/secret/host/path exposure. Migration `0034_notifications_webhook.sql` adds webhook activation/revision/preference/rule/start-xid columns and extends delivery channel `email|webhook` (webhook NOTIFICATION only, `CHECK (NOT webhook OR in_app)`); append-only tables/triggers untouched; grants re-applied. API preferences/readiness/unsubscribe add webhook consent (`ACCOUNT_SECURITY` webhook rejected, in-app required, hidden/ineligible/unknown sanitized, ETag/full replacement/no-store/CSRF/CORS/throttles unchanged); ingress/Swagger unchanged. Shared single leased slot/ordered CAS worker adds webhook lane with re-checks, INTENT freezing signed body/headers/binding, exact HMAC v1 framing + Idempotency-Key/Delivery-Id/Timestamp/Key-Id/Signature headers, 20/user/day, 400/deploy/day, 1,200 attempts/day, 128 outstanding, 5,600 tracked rows, 12/min global, 3/min user/binding; redirect→`FAILED redirect_rejected`, 4xx→`FAILED http_rejected`, 5xx/post-request timeout/drop→`UNKNOWN`, no retry/replay/requeue/resend after bytes; fresh A/AAAA resolution all public+allowlisted, pinned-IP direct TLS 1.2+/SNI/cert/remoteAddress before write, no proxy/redirect, 2 KiB payload, 8 KiB header, 4 KiB discard, 10 s deadline/abort/socket destroy, no DB tx over I/O; revision rotation/restore-safety/maintenance-off; bounded ≤1,000-row reaper/cleanup. Evidence: `bun run check:webhook-bun` production Bun 1.3.14 10/10 + SMTP regression 8/8; focused PG16 7 suites/64 tests; `test:ci` 116 suites/1,492 tests; typecheck/lint:ci/build/sealed-enrollment/deployment/scripts PASS; full e2e/PG17 not run locally (CI pins PG16). Non-blocking P2 residuals recorded: unused `WEBHOOK_DISCARD_MAX_BYTES`/4 KiB doc mismatch, cert-error regex fallback to RETRY, 1xx mapping, `agent:false` wording, stat/read TOCTOU. D (enable evidence), real relay/receiver, firewall, Pi capacity/kill-switch evidence and any enablement remain pending; flags remain false and no external channel is enabled. See `docs/notifications.md`.

Owner decisions 2026-12-24 adopt the notifications design (`plans/minepanel-phase3-notifications-design-20261221.md` §9.1):
proceed sequentially **B (SMTP) → C (HTTPS webhook) → D (enable evidence)** with independent
reviews; A remains flag-off and each external channel has an independent enable gate. Audience
restrictions confirmed (visible ordinary-player opt-in for lifecycle; ADMIN-only
backup/restore/scheduler; self-only security; deleted-target suppression; incomplete coverage while
banned/in forced recovery; no dedicated guaranteed-security-alert channel now). Retention confirmed
(30-day inbox, 14-day delivery evidence, 1 h intake horizon, capped/suppressed floods, no per-read
audit); backend owns automatic cleanup and restore replay protections, deployment operator owns DB
backups, and restore safety needs dedicated tests. Authenticated preferences opt-out is sufficient;
no public RFC 8058 endpoint in this phase. SMTP is provider-agnostic and operator-configurable via
deployment files/secrets, with no project-central SMTP service; pilot uses approved public relays
only and future private-relay support requires separate design/security review; real relay choice
and provisioning happen before enablement. Webhook receiver, HMAC secrets, firewall, receiver
retention and key rotation are deployment-operator responsibilities, with no project-central
dependency. Delivery semantics confirmed: no retry after ambiguous effects, no replay, no manual
resend/requeue, never promise exactly-once. Pilot caps/performance values are baseline, not
permanent product limits; if performance gates fail keep the channel disabled and analyze,
optimize or redesign before arbitrating limits. Email verification requirements confirmed.
Operator configuration is file/deployment-secret only, with no admin configuration or test-send UI
in this phase. No external channel may be enabled without verifiable evidence, real relay/receiver
tests and explicit owner approval. Lifecycle is `SPECIFIED → IMPLEMENTED → VERIFIED → OPERATIONAL →
CLOSED`; implementation completion does not authorize activation.

### 17.2.7 Scheduled tasks — increment A `[FOUNDATION — flag off; backup dispatch pending]`

The item-8 scheduler is extended additively for `SERVER_BACKUP` v1 only:
migration `0025` adds the scheduled-backup run link, permit/domain deadline and
admission columns, `AWAITING_DOMAIN`, reciprocal CHECKs, one panel-wide
non-deleted backup definition, 1440-minute minimum and rolling-admission index.
The typed registry rejects unknown task/version/input and the API resolves
create/preview/patch/run-now through it. `SERVER_SCHEDULER_BACKUP_ENABLED` is
boot-only and effective only with `SERVER_SCHEDULER_ENABLED` and
`SERVER_FILESYSTEM_ENABLED`; disabled-type operations return `409
SchedulerTaskUnavailable`. The B core adds DB-only `7332` admission, PENDING
reservation, one-shot permit/`AWAITING_DOMAIN`, exact linked backup reconciliation
and 23 h admission. Authority detector, PENDING seal, drain/health gauge/runbook
and real-Docker/Pi gates remain pending: keep it off. See
`docs/scheduled-tasks.md`.

### 17.2.8 Player management — owner decisions 2026-12-23 `[IMPLEMENTED Slice A1 + B1 Phase 1 + B1 Phase 2 + B2.1 internal + B2.2 public reads (flag-off); enablement/C/D pending]`

`SERVER_PLAYER_MANAGEMENT_ENABLED=false` and `SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false` gate item 11.
The owner adopted the following product and security direction; it supersedes Vanilla-only pilot
limitations of `plans/minepanel-phase3-player-management-design-20261221.md` where they differ:

- **Provider compatibility.** Vanilla 1.21.1 with an isolated real-account fixture is the initial
  controlled verification environment, not the product scope. For 1.0 Player Management targets common
  vanilla-native functionality across Vanilla, Paper, Purpur, Fabric and Forge and additional providers
  entering the approved provider inventory. Prefer one shared native-command implementation with
  evidence-based compatibility checks; add separate provider implementations or abstractions only
  where demonstrated incompatibility requires it. Distinguish pilot-verified, provider-verified and
  unsupported capabilities; unsupported, modified or overridden native behaviour fails safely and
  never fabricates success or state. Never advertise unverified compatibility.
- **Online and offline mode.** Do not require online-mode=true permanently. Support both
  online-mode=true and online-mode=false consistent with the server configuration model, keeping
  online-mode=true as the secure default. Offline-mode names/identifiers are unauthenticated,
  server-local identities and MUST NOT imply verified Microsoft identity, cross-server ownership or
  impersonation protection. Microsoft account linking and offline UUID linking remain separate roadmap
  items.
- **Whitelist.** Support reading whether the whitelist is enabled, enabling/disabling it, listing
  entries, adding and removing entries, and preserving entries while disabled, across all four
  online-mode/whitelist-enabled combinations and native operator exceptions/provider behaviour. Do not
  confuse whitelist membership with admission enforcement, authenticated identity or MinePanel server
  access. Reviewing existing Player Telemetry online-mode restrictions must keep their safeguards
  unless a separately designed and verified change is approved.
- **Game-native operations, recovery and kick.** Approve typed, validated semantic operations through
  the existing Docker-exec/RCON transport under D-8: intent → dispatch → result audit, no raw console
  surface expansion, never blind replay of uncertain operations, safe live reconciliation when
  authoritative evidence exists and stop-only recovery/downtime only as a justified last resort. Kick
  is included in the intended 1.0 scope as a transient operation with distinct replay/uncertainty
  semantics (not equivalent to persistent whitelist/ban/op state); deferral requires a concrete
  technical or security blocker. Preserve lifecycle, target identity, concurrency, authorization and
  filesystem invariants.
- **Authorization.** Approve `SERVER_PLAYER_ROSTER_READ` and the existing global/per-server grant
  architecture. Inventory existing `WHITELIST_MANAGEMENT` grants before activating their authority; do
  not silently expand privileges; if grants cannot be safely reconciled introduce an explicitly scoped
  permission through the established grant/revoke mechanism. Keep op/deop ADMIN-only. Add dedicated
  granular permissions for ban, pardon and kick assignable to moderators by administrators, without
  auto-granting them to existing MOD users. Preserve DB-fresh authorization, visibility-before-
  permission ordering, revocation and target validation; MinePanel roles and Minecraft operator
  privileges remain separate authority domains.
- **Authoritative reads and evidence.** No per-read audit for routine roster queries. Include
  authoritative whitelist, ban and operator state reads in the 1.0 scope; investigate native read
  commands and safe bounded read-only access to authoritative Minecraft state through the existing
  filesystem security architecture. Never infer current state solely from historical audit events; if
  reliable state cannot be obtained expose explicit unknown/unavailable semantics rather than a
  fabricated value.
- **Budgets.** Approve bounded replay protection (including the proposed 24 h window where
  appropriate) and minimal durable quarantine subject to verification. The proposed Pi thresholds
  (6 requests/min/principal, 12/min/host, 3 writes/min, 24 intents/day, 4 concurrent slots) are
  provisional measured safety budgets, not permanent product limitations: justify scope, necessity and
  operational impact, do not block legitimate administrative workloads (for example bulk whitelist
  additions) with an arbitrary daily limit, and prefer bounded concurrency, freshness-explicit
  caching, deduplication and measured resource limits compatible with lightweight self-hosted ARM64.
- **Implementation and gates.** Slice A/B proceeds flag-off with a fresh-canary/read slice before
  write cutover per the revised design. Default-off flags are independent of enablement; closure
  requires verification at `VERIFIED` and the operational enable gates at `OPERATIONAL`/`CLOSED` per
  `ROADMAP.md` §1.2.

B1 Phase 2 (internal read lane, branch `feat/player-management-b1p2` base `a013e21`) lands only with
both flags off and no HTTP surface: an internal typed `PlayerReadService` on the shared `playerRead`
admission lane with mandatory start-edge gate, one monotonic 10 s invocation budget covering
policy/proof/reservation/confirmation/start/stream/exit and bounded settlement, exact closed
runtime/proof binding (canonical image ID, config digest and trusted managed bind source) and
approved-evidence matching, strict A1 parsing confined to the private Docker transport, DB-fresh
visibility/permission checks before start and after reply (withheld snapshot on denial), and a pure
boot/ingress off matcher for the dedicated `/api/servers/:id/player-management` subtree (uniform
bodyless `Cache-Control: no-store` 404 before body parsers/guards/DB/Docker, neighbor routes
unaffected). No
public route/controller/handler, capability advertisement, `/api/info` field, Swagger surface,
`playerManagementWrites` change, write path, journal or migration exists. The production proof
adapter and empty approved-evidence registry keep every read unsupported until trusted real-producer
evidence lands; Phase 1's deployment gate for enabled console/telemetry hosts remains open.

B2 read-routes design is adopted (`plans/minepanel-phase3-player-management-b2-read-routes-design-20261223.md`,
Argus recheck **ADOPT** 0 P0/0 P1/1 P2; B2.1 implements the v2 profile/evidence v2 label and closes
the label clarification). B2.1 trusted real-producer evidence seam is merged at `1a9bdc8` (promotion
`9992961`, closure docs `d487ad6`): normal builds keep the tracked sealed-enrollment module empty
and frozen, `APPROVED_CAPABILITY_EVIDENCE` holds four reviewed Vanilla 1.21.1 records for
`roster.list`/`whitelist.list`, and both flags remain false. B2.2 is limited to the exact two public
GET routes (`/api/servers/:id/player-management/online` and `/whitelist`), consuming that bounded
private read adapter behind the same flags; whitelist remains ADMIN-only pending inventory/sign-off,
no write/journal/migration exists. B2.2 is merged flag-off at `50f7f7211297ff8adeab8bb570a9e0d675a5edb7`
(stages `67fbae4`/`b2c412a`/`a2c0b5e`/`e758077`, evidence docs `133484c`): full 3×3 Pi capacity gate
`20261224T191256Z-f20246` PASSed under owner decision `af0f6ea` (GC steady RSS −4.63 MiB mean / −5.04
max arm vs 64 MiB, raw +13.46 MiB mean / +1 peak, core p95 +4.48%, CPU +3.29 pp, contention/coverage/
auth clean; auxiliary off-arm `rssLeakGuard` false positive documented) and Argus review PASS / READY TO
MERGE flag-off (`workspaces/argus/minepanel-item11-B2.2-full-gate-review-20261224.md`). Both flags
remain false, no enablement is claimed; B1 Phase 1 deployment gate for enabled console/telemetry,
public read-route enablement, memory-limit-enforced future capture and C/D writes remain open.

Owner decision 2026-12-24 (B2.2 capacity-gate methodology): the premerge Pi capacity gate uses a
GC-stabilized steady-state RSS metric per the Argus protocol (same canary/build, 3 off + 3 on arms,
600 s samples, existing warm-up identical both arms; after arm quiescence run `Bun.gc(true)` twice
5 s apart, wait 30 s, sample `VmRSS` every 5 s for 30 s, value = median steady-state RSS; delta on
minus off; 64 MiB limit unchanged). Raw sample-window min/mean/max and before/after-GC RSS remain
mandatory and are evaluated separately against the container operational memory budget; raw
exceedance stays visible. Before closing the gate, verify no progressive growth during prolonged
load without forced GC. All §5 contention arms (console + telemetry + lifecycle/backup and the
lifecycle baseline) run exclusively on the isolated Pi canary; temporary enablement there is not
approval of the B1 Phase 1 deployment gate, the original configuration is restored after tests,
and all acceptance criteria remain unchanged.

### 17.3 Platform foundations — constraints

The audit log MUST be append-only: application code never updates or deletes an entry. The system-event model MUST be framework-neutral — a service emits it without an HTTP request in flight, and it MUST NOT expose NestJS or HTTP types to consumers. API keys, webhooks and external integrations MUST NOT gate core Minecraft management.

The Phase 2A foundation implements the append-only `audit_log`, the framework-neutral `system_events` service and DB append-only triggers (migrations `0007`–`0008`), and Phase 2A wiring instruments privileged mutations (§6.1.1, §15). The phase `2a` acceptance condition in `ROADMAP.md` §4 is satisfied. Role separation (§6.1.1 "Database role separation") additionally enforces append-only immutability at the PostgreSQL privilege layer for the runtime application role.

### 17.4 Hosted-browser auth `[PROPOSED]`

The current supported hosted-browser contract does not require PKCE: it depends on a public HTTPS PWA, browser-trusted public HTTPS panel origins, CHIPS `Partitioned` HttpOnly cookies, and Web Locks where required by the PWA session-authority model. PKCE remains unimplemented and conditional future work only if MinePanel deliberately expands its browser compatibility requirements. **If MinePanel later adopts a browser-based OAuth Authorization Code flow, that flow MUST use PKCE and receive a fresh security/design review against then-current browser OAuth guidance.**

### 17.5 Backend framework port (Elysia 2) `[PROPOSED — FUTURE]`

Start gates are enumerated in `ROADMAP.md` §6.1 and are all required. The binding constraint here is the migration rule: **PARITY FIRST.** The port MUST preserve routes, HTTP statuses, response bodies, error codes, cookies, auth/session semantics, CORS/CSRF behavior, database schema and migrations, Docker lifecycle semantics, container labels and WebSocket protocol semantics. `protocolVersion` MUST NOT change merely because the framework changes. Performance, memory, image size, startup time and ergonomics are secondary to black-box compatibility and operational correctness.

### 17.6 MCP Server / Agent Interface `[PROPOSED — FUTURE]`

Post-Elysia only: a thin, client-agnostic MCP server adapter over MinePanel's application/domain layer. It is a boundary adapter — never direct Docker, filesystem, or database access — and every operation routes through MinePanel's existing authorization and orchestration. It may start only after the Elysia 2 migration (§17.5) is complete. `ROADMAP.md` §6.2 records it as conditional; this section is never evidence that MCP exists.

Planned scope: shared contracts and schemas for MCP-exposed capabilities where appropriate; scoped MCP auth, including per-server restrictions; read / control / destructive permission separation; server state, logs, metrics, players, backups and node resources; lifecycle and console operations through existing MinePanel authorization and orchestration; structured diagnostics and higher-level tools such as `diagnose_server` / `safe_restart`; audit attribution for agent-triggered mutations; generic MCP clients, with Hermes as an example integration.

Binding constraints:

1. **No privileged path.** MCP MUST NOT reach Docker, the filesystem or the database directly; capability is composed from the same application services the HTTP API uses.
2. **Read, control and destructive capabilities MUST be separable**, and every operation MUST pass the existing authorization boundary, including per-server restrictions.
3. **Agent-triggered mutations MUST be attributable** in the Phase 2A audit log (§17.3).
4. **Higher-level diagnostics MUST be composition**, not new privileged code paths.

---

## 18. Security requirements for future features

### 18.1 Password hashing `[IMPLEMENTED — D-9 ADOPTED]` — Foundation / Next

Passwords continue to use bcrypt cost 10. Every password entry point validates
the UTF-8 byte length at most 72 before hashing or credential acceptance; input
is never truncated. This keeps existing bcrypt hashes usable for credentials
within the policy and rejects ambiguous over-limit passwords rather than
creating two interpretations of the same hash prefix. The minimum remains
eight JavaScript characters at the DTO boundary.

### 18.2 File-manager path safety — normative algorithm `[ACCEPTED — D-8 ADOPTED 2026-12-18; supersedes the realpath+relative algorithm]` (applies to any data-tree file op incl. deletion)

The write boundary runs outside the backend (§10.4). The backend MAY keep a `realpath` + `path.resolve` + `path.relative` containment check as a **non-normative precheck only**; it is not the security boundary and never a fallback (`realpath` + reopen is forbidden).

1. `root` is resolved and opened per server UUID from trusted configuration; the caller never supplies an absolute path, mount or drive.
2. The effective boundary is an opened directory fd plus `openat2` confinement (`RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV`); relative operations only (`openat2`/`renameat`/`unlinkat`), on the returned fd (`fstat`), never string containment.
3. Reject traversal, symlinks (internal symlinks rejected in Slice 1; a read-only internal-symlink allowance stays deferred), magic links, cross-mount moves, non-unique hard links, special files and collisions. Rename/copy touch both ends and are authorized for both.
4. Prechecks, when present, are NUL rejection and `path.resolve`/`path.relative` containment (never `startsWith`); uploads are staged under `.minepanel-tmp/<uuid>` on the same filesystem with a counting stream (never trust `Content-Length`), fsynced and installed atomically.
5. TOCTOU: operate on the opened fds; a replaced parent fails the dirfd walk; residual race is bounded by privilege separation (§10.4); no `realpath` + reopen fallback.
6. Archives: enumerated and extracted only by the isolated temporary worker (§10.4) into a private stage, never by the helper or into the live tree; reject absolute paths, `..`, device/fifo entries, duplicate/conflicting paths, link entries and nested archives to expand; per-file + total decompressed + count caps (zip-bomb); stream, never buffer; verify the immutable input digest (SHA-256) before parsing.
7. Hard stage byte/inode quotas are a host precondition (ext4 `prjquota` or a dedicated quota-enabled volume); if absent, restore stays off — no fallback to free-space checks (Slice 2).
8. Authorization is re-checked DB-fresh per op (ADMIN, or MOD `FILE_MANAGER` scoped/global; delete ADMIN-only); protected files are enforced on the resolved boundary, never on display paths only.

The previously accepted algorithm (realpath root, `path.resolve`, `path.relative` containment, internal symlinks allowed read-only) is superseded by the dirfd/`openat2` semantics above.

### 18.3 Archive/restore safety (MUST, for backups + plugin/mod installs)

SHA-256 integrity verification against the manifest before restore; pre-validation per §18.2.6; max compressed and expanded sizes (SHOULD defaults 10 GB / 30 GB with env overrides); insufficient-disk → 422 `InsufficientResources` before starting; rollback directory retained until the server reaches RUNNING; audit entries (Phase 2) on every create/restore/delete.

### 18.4 Backup consistency (MUST)

Running server: `save-off` → `save-all flush` → snapshot copy → `save-on` (MUST re-enable in `finally`; failure to re-enable = ERROR state). Stopped server: trivially consistent. Staging + fsync + atomic rename; manifest (`serverId`, `version`, `createdAt`, sha256, uncompressed bytes). Exclusions (normative): `backups/`, `.minepanel-tmp/`, `session.lock`, `cache/`.

---

## 19. Decision register (status as of this implementation)

| # | Decision | Status | Options / record | Blocking |
|---|----------|--------|------------------|----------|
| D-1 | Hosted-frontend cross-origin auth (§8.5) | **ADOPTED** | CHIPS `Partitioned` HttpOnly cookies coordinated by Web Locks on the supported hosted-browser matrix; PKCE is not implemented or required for Stable-v1 and remains a conditional future compatibility option | None for current supported-browser contract; future expansion only |
| D-2 | Setup token mandatory? (§8.1) | **ADOPTED** | `X-Setup-Token` required; configured `SETUP_TOKEN` or one-time generated/logged bootstrap token | Stable v1 |
| D-3 | Deletion semantics (§11.6) | **ADOPTED** | v1 retains host data; guarded manual cleanup; tombstone/backup/sweeper deferred | Stable v1 documentation |
| D-4 | Shipped socket default (§10.2) | **ADOPTED** | Compose uses rootful Docker by default; rootless Docker and Podman are optional host-local Unix-socket overrides | Compose config |
| D-5 | OAuth token binding (§17.1) | **ADOPTED** | Single-use hashed 5-minute backend challenge carried through Google's `nonce`, atomically consumed; MinePanel does not use a hosted-browser OAuth Authorization Code flow today, and PKCE is not implemented or required for the current Stable-v1 CHIPS + Web Locks architecture. If MinePanel later adopts a browser-based OAuth Authorization Code flow, that flow MUST use PKCE and receive a fresh security/design review against then-current browser OAuth guidance | Complete for implemented Google flow |
| D-6 | WS auth primary path / read-only log streaming (§8.6, §17.2.2) | **ADOPTED** (2026-12-18) | Per-capability: mandatory one-time, short-TTL, server-bound ticket on a dedicated `console-stream` Socket.IO namespace for the new read-only log streaming (minted with both session cookies, payload amends §8.6, revocable via the refresh row, no JWT in JS); cookie-first unchanged for `/` (`system.stats`); `websocketTicket` stays `false`, only `consoleStream` advertised; separate `SERVER_CONSOLE_READ` permission and independent `SERVER_CONSOLE_STREAM_ENABLED=false` flag | Phase 3 item 2 Slice 1 (design accepted, implementation pending) |
| D-7 | Identity linking policy (§17.1) | **ADOPTED** | Silent email-match linking is forbidden; provider login returns `LinkConfirmationRequired`; linking requires an authenticated session or explicit re-authentication | Complete for implemented Google flow |
| D-8 | Write architecture (§10.4) | **ADOPTED** (2026-12-18); Slice 1 implemented behind flag; trusted packaging/smoke green (run `50490451820`, digest `sha256:30f9f0b5…`) | Hybrid (c)+(d): `:ro` backend + Rust in-repo filesystem helper (openat2 dirfd confinement, bearer, no socket) for routine writes + isolated temporary extract workers (§18.2–§18.4); atomic publish via `renameat2(RENAME_EXCHANGE)`, durable op+lease fencing under `pg_advisory_xact_lock(7332)`; `SERVER_FILESYSTEM_ENABLED=false`; Slice 1 stopped-server backups (24–40 h); host quota precondition blocks Slice 2 only | Phase 3 items 3/6 Slice 1 (implementation present; enable gate green 2026-12-19; flag off by default) |
| D-9 | Password hashing (§18.1) | **ADOPTED** | Keep bcrypt cost 10; reject passwords over 72 UTF-8 bytes at every entry point; never truncate; existing in-policy bcrypt hashes remain compatible | Stable v1 |
| D-10 | Identity normalization (§8.8) | **ADOPTED** | canonical lowercase at write: trim + lowercase username at registration and provider-generated usernames; login keeps lowercasing; migration adds case-collision preflight (fail loudly on `Bob`+`bob` pairs, manual resolution, no silent data loss) | Stable v1 |
| D-11 | License (B-P3-10) | **ADOPTED** | MIT — LICENSE file committed (b5df536); reconcile package.json/SPEC/README/PWA metadata; no license-type change | Any public release |

---

## 20. References — external primary sources (verified 2026-08-15)

Browser/cookie behavior:

- MDN — Third-party cookies / `Partitioned` (CHIPS): https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/Third-party_cookies/Partitioned_cookies
- Privacy Sandbox — next steps (Chrome user-choice): https://privacysandbox.google.com/blog/privacy-sandbox-next-steps
- Privacy Sandbox — CHIPS: https://privacysandbox.google.com/cookies/chips
- WebKit — Full Third-Party Cookie Blocking (ITP): https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/
- WebKit — Features in Safari 18.4 (CHIPS): https://webkit.org/blog/16574/webkit-features-in-safari-18-4/
- MDN — Firefox 131 release notes (CHIPS enabled): https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/131

OAuth / identity:

- Google — Authenticate with a backend server (tokeninfo is debugging; local validation for production): https://developers.google.com/identity/sign-in/web/backend-auth
- Google — OpenID Connect API reference (`iss`/`aud`/`sub` requirements): https://developers.google.com/identity/openid-connect/reference
- Google — Verify the ID token on the server side: https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
- GitHub — REST API emails (`user:email` scope, primary/verified): https://docs.github.com/en/rest/users/emails
- GitHub — Authorizing OAuth apps (scopes): https://docs.github.com/en/apps/oauth-apps/using-oauth-apps/authorizing-oauth-apps

Password storage:

- OWASP Password Storage Cheat Sheet (72-byte bcrypt limit; HMAC-SHA384 pepper pre-hash; Argon2id): https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html

---

## 21. Long-term product direction and architectural compatibility constraints `[OWNER DECISION 2026-12-23; UPDATED 2026-12-26]`

These are product objectives and compatibility constraints, not authorization to implement unrelated
features now and not mandatory 1.0 release blockers. The final 1.0 scope is explicitly confirmed by
the owner. Implementation follows `ROADMAP.md` §7.4 and the ordered sequence: complete the committed
NestJS backend → independent comprehensive backend audit → resolve blockers and verified baseline →
Elysia 2 port when a suitable stable release exists → behavioral parity/security/reliability/
performance verification → PWA → mobile app → Minecraft client mod → coordinated public launch. No
PWA, mobile or mod implementation is allocated during the current backend phase.

### 21.0 Product positioning — owner alignment 2026-12-23

MinePanel is **self-hosted Minecraft server management for admins and players — one panel, two
perspectives**. Administrators manage their servers and infrastructure; players access their
server-specific statistics, activity and future features. MinePanel remains self-hosted, open source,
multi-backend and independent of any required cloud service.

This positioning applies across backend architecture, documentation, READMEs and future client
development. Always distinguish implemented backend capabilities from currently available client
features: a capability behind a flag, an internal service, or a planned protocol surface is not a
currently available client feature. The main website redesign is owned and handled separately by
ChatGPT and does not change backend priorities or the backend-first sequence.

### 21.1 Product identity and clients

MinePanel is a lightweight, self-hosted, extensible Minecraft management platform serving
administrators, moderators and players through multiple native clients (PWA, mobile, Minecraft
client mod), not an admin-only panel. All clients consume the same backend capabilities and shared
declarative UI schemas; each client renders them with its own native components. Manifests and
backend contracts MUST NOT be coupled to React, HTML, CSS, mobile or Minecraft-specific rendering.
Clients handle unsupported schema versions/capabilities safely, and hiding a button or field in a
client is never an authorization mechanism.

### 21.2 Server templates and automated provisioning

Reusable, versioned server templates (community-maintained and private administrator-defined) may
describe provider/Minecraft version, server configuration, resource allocation, plugins/mods, plugin
config presets and supported environment/provisioning parameters. An administrator selects a template
and supplies only instance-specific values (names, network settings, port assignments, required
credentials); do not assume every deployment requires a manually supplied IP. Support import, export,
validation, versioning and reproducible provisioning. Templates MUST reuse the existing server
creation, resource admission, filesystem, authorization and plugin-installation boundaries, never a
parallel provisioning authority.

### 21.3 Plugin and mod marketplace

Preserve the architectural path to an integrated marketplace: discovery/search, provider and
Minecraft-version compatibility, dependency awareness, installation/removal, updates/versioning,
configuration management, safe artifact/configuration handling and integration with existing backup
and recovery where appropriate. Evaluate external marketplaces/repositories/distribution services
when designing the capability; do not prematurely commit to a single one. Respect artifact integrity,
licensing, redistribution restrictions and upstream API requirements.

### 21.4 Declarative plugin integrations and configuration builder

Preserve a versioned, client-independent declarative manifest format (YAML or JSON) for
community-maintained and private plugin integrations. Manifests may describe plugin identity and
supported versions, config file/field bindings, data types/validation/default/allowed values,
sections/groups/labels/descriptions, forms/inputs/toggles/selectors/buttons, conditional visibility
and dependencies, supported semantic operations, native plugin commands/integration mechanisms,
permission requirements, confirmation/reload/restart requirements, error/unavailable/unsupported
states and compatibility/schema versions. The same canonical format is emitted by any visual
configuration builder; visually authored and hand-authored integrations share validation,
authorization and security boundaries. Adding/updating a compatible integration should often not
require backend or client code changes, but not every plugin is integrable without a separately
reviewed adapter (unsupported execution/communication mechanisms may require one).

### 21.5 Security authority of declarative data

All imported templates and integration manifests are untrusted declarative data. They MUST NEVER
execute arbitrary application code, run unrestricted shell commands, bypass D-8, access arbitrary
host/server filesystem paths, expose credentials/secrets, grant themselves permissions, bypass server
visibility/user authorization, introduce unrestricted network access or disable established security
or audit mechanisms. The backend remains authoritative for validation, authorization, execution,
auditing, filesystem access and capability availability. Manifest-defined actions MUST resolve to
explicitly supported, validated operations. Configuration writes reuse the established filesystem
authority and its integrity, concurrency and recovery guarantees; a manifest is never a second
privileged runtime. Community contributions require schema validation, compatibility checks, security
review and versioning before admission.

### 21.6 Player-facing experience and identity separation

The player-facing experience is fundamental: server discovery/visibility, access requests and
revocation, Microsoft account linking, offline-mode linking with explicit trust semantics, personal
profiles, player statistics/activity, notifications, authorized interactions with server
functionality and future player-facing plugin integrations remain part of the product direction.
Maintain strict separation between MinePanel user identities, Minecraft identities, server access
permissions, MinePanel administrative permissions, native Minecraft privileges and plugin-specific
permissions/capabilities. Future declarative integrations may expose appropriately authorized
functionality to ADMIN, MOD and USER audiences (for example personal statistics or an economy
balance), but an operation available to an administrator is never assumed available to a player.

### 21.7 Architecture discipline

Do not introduce a universal manifest engine, marketplace, template system, visual builder or
client renderer speculatively. Build concrete, secure, verified domain capabilities first and
introduce shared abstractions only when demonstrated requirements justify them. When development
reaches the relevant roadmap items, coordinate architectural design with the appropriate agents
before implementation. Distinguish explicitly between existing implemented functionality, committed
but incomplete functionality, newly recorded long-term direction, deferred functionality and
unresolved owner-level decisions. Do not silently convert these objectives into mandatory 1.0 release blockers, silently remove or downgrade
committed functionality, or obstruct the approved direction without escalation.

### 21.8 Commercial managed-hosting compatibility — owner update 2026-12-26

MinePanel MUST remain a fully self-hosted, open-source Minecraft management platform. The owner
also intends eventually to offer commercial Minecraft server hosting with MinePanel integrated as
the management platform. Current and future architectural decisions MUST remain compatible with:
commercial managed Minecraft hosting; multi-tenancy and strong customer isolation; distributed
infrastructure and multi-node management; automated server provisioning and lifecycle management;
resource quotas, limits and capacity management; future billing and subscription integrations;
centralized observability, auditing and operational controls; and secure, reliable notification
delivery.

This is an extensibility constraint, not authorization to implement commercial capabilities
prematurely. Preserve architectural extensibility without introducing unnecessary abstractions or
delaying v1.0. Consequential decisions must not assume a single-tenant, single-node or
single-customer deployment where doing so would make those capabilities architecturally
impossible; document existing single-instance/single-tenant restrictions explicitly and keep
suitable extension boundaries where concrete domain work already requires them. Commercial
billing, subscriptions, hosted control planes, multi-tenant identity/customer isolation and
centralized operations are not 1.0 implementation scope unless separately authorized; they remain
compatibility constraints and pre-release direction.

---

## Appendix A — Corrections to the previous specification

The previous SPEC.md (pre-rewrite) was an ambitious design document that conflated three things. This revision separates them (§1 legend). Notable corrections:

1. **Never existed** (claimed as current in the previous document): `nestjs-pino` logging (actual: `ConsoleLogger`), `@nestjs/schedule` cron (absent), `pendingDeleteAt` + deletion cleanup, `discordWebhook`, future-model tables, `/users` endpoints, `/versions`, version-update and icon endpoints, `/panel/logo`, `/system/stats` REST, GitHub OAuth, magic links, Minecraft-linking endpoints, strict/standard/relaxed rate-limit tiers, per-username brute-force counter, refresh session metadata, 24h sliding refresh renewal, rootless-Docker default, `${XDG_RUNTIME_DIR}` Compose default, and the SvelteKit frontend.
2. **Implemented differently than described**: refresh rotates on every use (not within 24h of expiry); production `sameSite` is `none` (docs claimed `lax`); PKs are `randomUUID` (not cuid); ban deletes sessions (spec claimed it does not); 422 error code is `InsufficientResources` (not per-resource codes); the former `DbExceptionFilter` wording described a `{message}`-only response, while the stable-v1 implementation now emits `{statusCode, error, message, details, requestId}`; delete returns 202 for a synchronous op; RCON is `docker exec rcon-cli`, not TCP RCON; the `mc-{id}` container name (not `minepanel-mc-{id}`).
3. **Unsafe examples removed**: `startsWith(serverDir)` path check (§18.2), "128 chars is safe with bcrypt" (§18.1), `SameSite=None; Secure` described as sufficient (§8.5), `tokeninfo` + "optional audience check" OAuth flow (§17.1), silent email-match linking (§17.1), "production-ready"/"100% complete" claims (§2).
4. **Product truth**: frontend stack corrected to React 19 + Vite 7 + Tailwind 4; version strings reconciled as inconsistent (B-P2-6). The repository is MIT-licensed (LICENSE file; D-11 adopted), and `unpublished` context in earlier drafts is obsolete — `package.json` declares `"license": "MIT"`.

## Appendix B — Validation note

### B.1 Stable-v1 implementation audit

The Stable-v1 implementation audit covered the canonical docs/config, schema and migrations, bootstrap and module composition, auth/identity/guards, admin and access-control paths, Docker and lifecycle services, gateway/adapters, controllers/DTOs, unit and e2e inventories, Compose, Dockerfile, and CI workflow. Local verification passed with 44 unit suites and 756 tests, 13 live-PostgreSQL e2e suites and 91 tests, a fresh migration chain, a production build, and a real-Docker create → readiness → graceful stop → delete scenario with retained data. The implementation evidence remains master merge commit `7a184f63da49d2a8be7c4319d91a2dbe770441f8` and master CI run `33647554764`; the documentation reconciliation did not re-run or re-prove that lifecycle scenario.

### B.2 Documentation-consolidation re-verification

Re-run at revision `6b703c935ac9ee843d2c98bd902ae7946d9f13f9` against a fresh throwaway PostgreSQL 16 container, with the migration chain applied to a clean database:

| Check | Command | Result |
|-------|---------|--------|
| Typecheck + oxlint + Biome | `bun run lint:ci` | passed (136 files, no fixes) |
| Fresh migration chain | `bun run db:migrate` | passed on an empty database |
| Unit suites | `bun run test:ci` | 44 suites, **760** tests passed |
| Production build | `bun run build` | passed |
| e2e suites | `bun run test:e2e --runInBand` | 13 suites, 91 tests passed (live PostgreSQL, Docker mocked) |

The unit-test count advanced from 756 to 760 between the audit revision and this one (four tests added by the resource-admission refactor). This re-verification covers the local gates only; the `image`, `trusted-lifecycle` and `publish` jobs require a Docker daemon on a trusted runner and were not executed here.

### B.3 Discrepancies found and not fixed

Documentation-only pass: no product code was modified. The discrepancies recorded while reconciling the documents with the code are listed in the task report; the durable ones are captured as `ROADMAP.md` §8 items (notably the version-string inconsistency B-P2-6) and as open decisions D-6/D-8 in §19.

### B.4 Phase 2A call-site wiring verification (2026-12-18)

Verified on the working tree on master `b3608cb` (uncommitted Phase 2A wiring; commit/push handled separately) against a throwaway `postgres:16-alpine` on the `rpi-torino` testground over a loopback tunnel (`127.0.0.1:15432`), with migrations applied first and Docker mocked:

| Check | Command | Result |
|-------|---------|--------|
| Install lockfile | `bun install --frozen-lockfile` | passed |
| Typecheck + oxlint + Biome | `bun run lint:ci` | passed |
| Production build | `bun run build` | passed |
| Unit suites | `bun run test:ci` | **49 suites, 816 tests passed** |
| PostgreSQL e2e | `bunx jest --config ./test/jest-e2e.json --runInBand --testTimeout=30000` | **14 suites, 98 tests passed** (including 5 new audit-wiring tests and 9 migration tests) |
| Contract scripts | `bun run check:scripts`, `bun run check:deployment`, `bun run smoke:totp` | passed |

Limits for this pass: the trusted real-Docker lifecycle job was not re-run; application/owner DB role separation (finding 1 of the Argus review) was implemented separately in §B.5, while audit/event retention remains a Phase 3 proposal; `AGENT` has no producer; deliberately non-audited paths are session rotation (`POST /auth/refresh`) and OAuth challenge creation (`POST /auth/oauth/challenge`), and deliberately non-transactional audit writes are listed in §6.1.1 and the review report `/home/debian/hermes-workspace/workspaces/hephaestus/minepanel-phase2a-wiring-20261218.md`.

### B.5 DB role separation verification (2026-12-18)

Verified on the working tree on master `214a4f7` (uncommitted role-separation change) against a throwaway `postgres:16-alpine` on the `rpi-torino` testground over a loopback tunnel (`127.0.0.1:15432`), with migrations applied and Docker mocked for unit/e2e:

| Check | Command | Result |
|-------|---------|--------|
| Install lockfile | `bun install --frozen-lockfile` | passed (765 installs, 818 packages, no changes) |
| Typecheck + oxlint + Biome | `bun run lint:ci` | passed (153 files, no fixes) |
| Production build | `bun run build` | passed (`Post-build: rewrote 0/86 files`) |
| Unit suites | `bun run test:ci` | **50 suites, 830 tests passed** (14 `src/db/roles.spec.ts` tests, including review-fix guards) |
| PostgreSQL e2e (role separation + migration) | `env -u DATABASE_URL bunx jest --config ./test/jest-e2e.json --runInBand --testTimeout=30000 test/database-roles.e2e-spec.ts test/database-migration.e2e-spec.ts` | **2 suites, 19 tests passed** (10 new role-separation tests + 9 migration tests); after review fixes `test/database-roles.e2e-spec.ts` re-run alone: **10 tests passed** |
| Contract scripts | `bun run check:scripts`, `bun run check:deployment`, `bun run smoke:totp` | passed |
| Compose config | `docker compose -f docker-compose.yml config -q` with dummy env | exit 0; `migrate` has no volumes/ports/devices, only DB URLs + `NODE_ENV`; `nestjs` has no `ADMIN_DATABASE_URL`/`MIGRATION_DATABASE_URL`; `depends_on.migrate.condition = service_completed_successfully`; `security_opt = no-new-privileges:true` |
| CI YAML validity | `yaml.safe_load('.github/workflows/ci.yml')` | valid YAML |
| Built migrate-cli smoke (real DB) | `bun dist/src/db/migrate-cli.js` on scratch DB with admin + owner + app URLs | first run exit 0, `Roles provisioned` + `Database migrations complete`; second run without `ADMIN_DATABASE_URL` exit 0, migrations complete, no re-provision; guard DB without admin exit 1 with generic `Database migration failed`; captured logs contained no URL or password; databases/roles removed afterwards |

Covered by `test/database-roles.e2e-spec.ts`: §9 items 2-11, including role attribute/membership checks, app-role INSERT/SELECT and runtime-table privilege matrix, privilege-level 42501 denial for UPDATE/DELETE/TRUNCATE on `audit_log`/`system_events`, the key negative test with owner-disabled triggers (app remains denied while owner update succeeds and triggers are restored), escalation denial (ALTER TABLE/disable trigger, CREATE TABLE, `session_replication_role`, `drizzle` access), dynamic trigger-table coverage, default privileges, idempotency, superuser-owned legacy upgrade path ownership assertions (`users`, `audit_log`, `system_events`, `actor_type`, `_actor_type`, guard function, `drizzle.__drizzle_migrations`, database owner), and the fail-closed `assertOwnership` guard with only `MIGRATION_DATABASE_URL`.

Implementation notes and limits: sequence ownership sweep skips sequences auto-owned by table columns (for example `drizzle.__drizzle_migrations_id_seq`) because PostgreSQL rejects `ALTER SEQUENCE ... OWNER TO` on column-owned sequences; the table is reassigned first and its owned sequence follows automatically (verified in the upgrade e2e). Provisioning requires `ADMIN_DATABASE_URL`, `MIGRATION_DATABASE_URL` and `DATABASE_URL` to target the same database and the migration URL to connect as the parsed owner role; runtime grants self-check only `audit_log`/`system_events` residual write privileges. The full e2e suite was not re-run after this change (only role-separation + migration suites); the trusted real-Docker lifecycle and GitHub CI jobs were not executed locally; `log_statement` risk and emergency superuser DDL behaviour are documented in `docs/deployment.md`.
