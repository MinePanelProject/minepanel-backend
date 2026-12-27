# MinePanel — Roadmap

## 1. Purpose, authority and scope

This file is the canonical human-readable roadmap for the MinePanel project: what is shipped, what
is next, what is committed but unscheduled, what is conditional, and what is only exploratory.

| Question | Authoritative source |
|----------|----------------------|
| What must the system do (contracts, invariants, decisions) | [`SPEC.md`](./SPEC.md) |
| How the current system is built | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |
| What is planned, deferred or conditional | this file |
| How to build, test and validate changes | [`DEVELOPMENT.md`](./DEVELOPMENT.md) |
| Machine-readable progress published to the website | [`roadmap.json`](./roadmap.json) |

**Scope:** the MinePanel platform as a whole. The hosted dashboard roadmap is owned by
`minepanel-pwa`; the website (`minepanel-site`) owns no roadmap content and only renders published
roadmap data server-side.

### 1.1 Relationship to `roadmap.json`

`roadmap.json` is the **published projection** of this file, not a second source of truth. It is
fetched at request time by `minepanel-site` (`src/lib/data/endpoints.ts`, `master` branch of this
repository), so it stays machine-readable and carries no presentation content.

* Progress items and their `done` flags live in `roadmap.json`.
* Rationale, dependencies, gates and acceptance conditions live in this file.
* A change to planned work updates both in the same commit.
* Never rename or repurpose an existing `phases[].id`: published ids are consumed by the website.

Published id → `roadmap.json` phase name → section of this document:

| `id` | Published name | Section here |
|------|----------------|--------------|
| `1` | Foundation — v1.0 RC | §3.1 |
| `next` | Stable-v1 Hardening | §3.2 |
| `1.5` | Identity / Onboarding | §3.3 |
| `2a` | Platform Foundations | §4 |
| `3` | Core Operations | §5 |
| `2b` | Integrations | §7.1 |
| `identity-future` | Optional Follow-ons | §7.2 |
| `later` | Product Surfaces | §7.3 |
| `backend-2` | Elysia 2 | §6.1 |
| `mcp-server` | MCP / Agent Adapter | §6.2 |

The phase headings in this document are prose titles; the published names above are what the website
renders. Keep both in step.

### 1.2 Status vocabulary

This file describes **future and planned work**. It is never evidence that functionality currently
exists: `Completed` records work that has shipped and been verified against the code, while every
other status lists intent only. The currently implemented behavior is evidenced by production code,
schema, migrations, tests and deployment configuration, and the required behavior is defined by
[`SPEC.md`](./SPEC.md) — see its §1 for how to classify a disagreement between the two.

| Status | Meaning |
|--------|---------|
| `Completed` | Shipped and verified at the current revision. |
| `Next` | Immediate committed milestone. |

**Feature lifecycle (owner decision 2026-12-23).** Delivery follows the distinct stages
`SPECIFIED → IMPLEMENTED → VERIFIED → OPERATIONAL → CLOSED`. `IMPLEMENTED` means code and tests are
merged; `VERIFIED` means independent review passed and automated gates are green; `OPERATIONAL`
requires the intended enabled behaviour and operational enable gates to be executed and evidenced;
`CLOSED` means the committed item scope is complete (it may remain disabled by default only when its
intended enabled behaviour has been verified or documented activation restrictions are explicit). A
green CI run or published image does not satisfy an unexecuted operational gate. Items with open
enable gates are recorded as `VERIFIED` (enable gates open), not `CLOSED`.
| `Committed` | Agreed scope, not scheduled. |
| `Conditional` | Starts only if an external requirement or a pending decision changes. |
| `Exploratory` | Idea under discussion; not approved scope, never a completion blocker. |

No deadlines, versions or release names are implied anywhere in this file, with one owner decision
(2026-12-22): the first stable release, `v1.0.0`, is planned at the closure of phase `3` (all 15 Core
Operations items `CLOSED` under §1.3). MinePanel has no stable release today; `edge` from `master` is
the current channel (see [`docs/deployment.md`](./docs/deployment.md)). Phase `2b` integrations and the
§6 tracks (Elysia 2, MCP) are post-v1.0.

### 1.3 Delivery closure states

Every committed feature has one explicit delivery state. The state is evidence, not intent; a feature
flag is never evidence of completion.

| State | Meaning | Minimum evidence |
|-------|---------|------------------|
| `SPECIFIED` | Scope, dependencies, invariants and acceptance criteria are established | Approved design/spec section; no implementation claim |
| `IMPLEMENTED` | Required implementation exists | Code, schema/migration and applicable automated tests |
| `VERIFIED` | Independent review and applicable automated tests pass | Review record plus unit/e2e/CI evidence |
| `OPERATIONAL` | Real-infrastructure validation, persistence, recovery and failure handling demonstrated | Real-Docker/host run, crash/restart, failure-path evidence |
| `CLOSED` | All acceptance criteria and gates satisfied; docs reconciled; no blocking findings | Evidence for the applicable states above; activation restrictions documented |

Mapping to this file's planning vocabulary: `Completed` means `CLOSED`; `Next`/`Committed` mean
`SPECIFIED` or `IMPLEMENTED` only when explicitly stated; `Conditional`/`Exploratory` are not delivery
states. A flag-gated feature may be `CLOSED` only when its intended enabled behaviour has been verified
and any remaining activation restrictions are documented. Partially delivered functionality is never
`CLOSED`.

Verification depth is proportional to feature risk. Once acceptance criteria are demonstrably
satisfied, do not add review loops or documentation overhead. The Elysia parity baseline grows
incrementally with each feature closure, reusing existing behavioural tests; it is not a separate
large-scale testing or refactoring initiative.

### 1.5 Autonomous execution and escalation (owner directive, 2026-12-26)

Agents operate autonomously with minimal owner involvement: routine technical, architectural,
testing and operational decisions are made independently; implementation, independent review,
verification and documentation are coordinated across the appropriate agents; temporary testing
infrastructure is provisioned from existing authorized resources when necessary (isolated
containers, local SMTP relays, HTTPS receivers and realistic test environments); technical
blockers are resolved before escalation; when an unrelated work package is blocked, the roadmap
continues; routine reversible low-risk decisions do not require owner approval. Escalate only
decisions involving significant financial commitments, destructive operations, production
exposure, credentials unavailable to the agents, or fundamental product-direction changes.

Notifications increment D proceeds autonomously wherever existing authorized infrastructure
permits, including isolated SMTP/HTTPS endpoints, real delivery/TLS/firewall-egress/resource/
failure/kill-switch checks. Controlled integration evidence MUST be distinguished from real
production operational evidence; never fabricate evidence or mark unmet gates completed. If a
requirement genuinely needs owner intervention (approved public relay, opted-in real mailbox,
external receiver, host-firewall ownership or explicit enable approval), document the exact
blocker, defer that specific requirement to the appropriate pre-release gate and continue other
roadmap items. Do not enable production-facing features prematurely. Preserve the lifecycle in
§1.2/§1.3; implementation completion never authorizes activation. The owner's role is product
ownership and strategic direction; report meaningful milestones, material risks and genuinely
unavoidable owner decisions rather than requesting approval for routine progress.

### 1.4 Development sequence (owner directive, 2026-12-21)

1. Complete the committed NestJS backend scope.
2. Run an independent comprehensive backend audit.
3. Resolve audit blockers and establish a verified behavioural baseline.
4. Port the backend to Elysia 2 once a suitable stable release is available.
5. Verify behavioural parity and evaluate performance.
6. Complete the PWA.
7. Develop the mobile application.
8. Develop the Minecraft client-side mod.
9. Prepare the coordinated public launch.

Until step 1 is complete, no development resources go to the PWA, mobile application, Minecraft mod
or unrelated repositories without explicit owner authorization. Frontend feature parity is deferred
and is not a current backend blocker.

---

## 2. Where the project stands

| Track | State | Record |
|-------|-------|--------|
| Backend — Foundation / v1.0 release candidate | Completed | `roadmap.json` phase `1` |
| Backend — Stable-v1 hardening (B-NEXT-1…7) | Completed | `roadmap.json` phase `next` (7/7) |
| Backend — Identity / Onboarding, core scope | Completed | `roadmap.json` phase `1.5` |
| Backend — Platform foundations | Completed | `roadmap.json` phase `2a` |
| Backend — Core operations | In progress | `roadmap.json` phase `3` |
| Backend — Integrations | Committed | `roadmap.json` phase `2b` |
| Backend — Backend 2.0, Elysia 2 | Conditional | `roadmap.json` phase `backend-2`; §6.1 |
| Backend — MCP Server / Agent Interface | Conditional | `roadmap.json` phase `mcp-server`; §6.2 |
| Hosted dashboard — discovery shell, hosted auth, management surface | Completed | `minepanel-pwa/roadmap.json` phases `1`, `1.5`, `2` |
| Hosted dashboard — operations surface | Committed — deferred until backend completion | `minepanel-pwa/roadmap.json` phase `3`; not a current backend blocker |
| Mobile client / player portal | Exploratory — not active before backend completion | no repository and no `roadmap.json` phase exist |

Phase `3` is `wip`: items 1–6 are `CLOSED` flag-gated; items 7–10 are `VERIFIED` with enable gates
open (not `CLOSED`); items 11–15 remain in the states recorded in §5. `roadmap.json` reports
`completed` for `1`, `next`, `1.5` and `2a`, `wip` for `3` (6/15 closed; lifecycle detail in §5), and
`planned`/`future` for the rest.

---

## 3. Completed

### 3.1 Foundation — v1.0 release candidate (phase `1`)

JWT cookie sessions with atomic refresh rotation, TOTP with backup codes, transactional first-admin
bootstrap, roles and MOD PBAC, admin user management with last-admin protection, the Docker boundary
with managed-container guardrails, server lifecycle with graceful RCON stop, resource admission and
startup reconciliation, server visibility with access requests, host metrics over WebSocket, unit +
PostgreSQL e2e suites, CI/CD with GHCR `edge`/stable channels, and the Compose deployment with Caddy
and boot migrations. Contracts: [`SPEC.md`](./SPEC.md) §4, §6, §7, §8, §9, §10, §11.

### 3.2 Stable-v1 hardening (phase `next`)

Stable API error envelope with machine codes and request IDs; explicit 72 UTF-8-byte password
semantics; removal of dead login-throttle configuration; bounded progressive login-abuse protection;
Minecraft CPU/PID isolation; one required reproducible `MINECRAFT_IMAGE` identity; trusted real-Docker
lifecycle coverage in CI. Contracts: SPEC §12, §13, §14, §18.1.

### 3.3 Identity / Onboarding — core scope (phase `1.5`)

Challenge-bound Google login and account linking, nullable provider-compatible password storage,
server visibility (`OPEN`/`REQUEST`/`PRIVATE`) with request/approval workflows, requestable-server
discovery, and MOD granular permissions. Contracts: SPEC §8.5, §8.8, §9.

### 3.4 Hosted dashboard (phases `1`, `1.5`, `2` of `minepanel-pwa`)

Discovery shell with multi-backend registry, hosted authentication (CHIPS partitioned cookies +
Web Locks), and the authenticated management surface (lifecycle, access control, admin users, MOD
grants, host metrics). Contracts: `minepanel-pwa/SPEC.md`.

---

## 4. Completed — Platform foundations (phase `2a`)

Framework-neutral foundations that later operations and integrations consume, and that nothing else
can replace.

**Implementation note (2026-12-18):** Phase 2A is complete. The foundation primitives (`audit_log`, `system_events`, migrations `0007`–`0008`, append-only triggers, internal services, centralized vocabulary in `src/audit/audit-actions.ts` and `AsyncLocalStorage` request context) are implemented, and service-level audit/event emission covers 28 of 30 mutating HTTP endpoints (2 documented exceptions in SPEC §15) plus non-HTTP mutations (first-admin bootstrap, startup reconciliation, create compensation/lifecycle transitions and session revocations). The acceptance conditions below are satisfied and recorded in `SPEC.md` §6.1.1 and §15; verification passed `bun run lint:ci`, `bun run build`, 49 unit suites (816 tests), and 14 PostgreSQL e2e suites (98 tests, including 9 migration e2e tests and the new audit-wiring suite). The real-Docker lifecycle was not re-run in this pass. DB role separation (the Phase 3 prerequisite) is implemented and merged (`c67aa4b`, 2026-12-18) and documented in `SPEC.md` §6.1.1 ("Database role separation") and §B.5; audit/event retention remains a Phase 3 follow-up (not a Phase 2A blocker). `roadmap.json` phase `2a` is `completed` (progress 100, both items done).

| Item | Objective | Repository | Dependencies | Acceptance condition | Status |
|------|-----------|------------|--------------|----------------------|--------|
| Append-only audit log | Durable record of privileged mutations (auth, admin, lifecycle, access, and later file/backup operations) | `minepanel-backend` | None | Every privileged mutation path writes an entry; application code never updates or deletes an entry | Completed |
| Framework-neutral system-event model | One internal event model for later consumers (webhooks, notifications, realtime) that carries no HTTP/WebSocket framework types | `minepanel-backend` | None | Services emit events; an event can be consumed without an HTTP request in flight | Completed |
| Scheduler | In-process recurring work | `minepanel-backend` | First real recurring feature | Foundation implemented behind `SERVER_SCHEDULER_ENABLED=false`; item-9 task types pending | Conditional |

API keys, outbound webhooks and external integrations are **consumers** of these foundations (§7.1) and
MUST NOT gate the core Minecraft management path.

---

## 5. Committed — Core operations (phase `3`)

Item order is the published order in `roadmap.json`; it expresses dependency order, not a schedule.

**Release target (owner decision, 2026-12-22):** the first stable release, `v1.0.0`, is planned at the
closure of this phase — all 15 items `CLOSED` with their gates and documented activation restrictions.
Phase `2b` integrations and the §6 tracks (Elysia 2, MCP) are post-v1.0; the release tag stays unset
and `edge` remains the current channel until then.
Items 1–6 are `CLOSED` flag-gated behind their default-off flags where the intended behaviour has
automated/real verification evidence: console command broker, read-only console log streaming,
player telemetry, stopped-server backups, verified download and stopped-server restore. Restore
passed the final real-Docker chain on `f940adb` / helper `ed644854…` (happy path,
EXTRACTING/post-exchange/EXCHANGE_INTENT restarts, failed-proof rollback, flag-off and idempotency);
`SERVER_FILESYSTEM_RESTORE_ENABLED=false` and activation restrictions remain documented.

Items 7–10 are `VERIFIED` (implementation merged, independent review passed, automated gates green)
with **operational enable gates still open**, so they are not `CLOSED` under the lifecycle above:
controlled filesystem writes (create-only increment B; `SERVER_FILESYSTEM_WRITES_ENABLED=false`; real
kernel quota and increment D real-Docker/Pi pilot open), scheduler foundation
(`SERVER_SCHEDULER_ENABLED=false`; real Pi multi-process/drain/DB-outage/24 h metrics open),
scheduled tasks backup-only v1 (`SERVER_SCHEDULER_BACKUP_ENABLED=false`; real Docker/Pi backup chain,
drain, flag toggle with pending rows and 24 h measurements open; see `docs/scheduled-tasks.md`), and
file manager increment C backend (`SERVER_FILE_MANAGER_ENABLED=false`; real-helper integration,
quota and real Docker/Pi gates open; independent recheck3 PASS on `3c0a1a8`, cleanup `e716e48`).
This status reconciliation is documentation-only and does not downgrade delivered functionality.
The remaining Phase 3 features are pending.

**Delivered prerequisite:** database role separation (break-glass superuser, migration/owner role,
runtime DML role with append-only SELECT/INSERT-only privileges) is implemented and verified; it
does not change the status of any phase `3` item in this table (`SPEC.md` §6.1.1, §B.5).

| # | Feature | Delivery state | Evidence / remaining gate |
|---|---------|----------------|---------------------------|
| 1 | Console command broker | `CLOSED` — flag-gated | Unit/e2e and trusted real-Docker smoke; `SERVER_CONSOLE_ENABLED=false` |
| 2 | Read-only console log streaming | `CLOSED` — flag-gated | Unit/e2e and trusted real-Docker smoke; `SERVER_CONSOLE_STREAM_ENABLED=false` |
| 3 | Player stats and events | `CLOSED` — flag-gated | Nine-item real Vanilla/Pi enable gate passed; `SERVER_PLAYER_TELEMETRY_ENABLED=false`; owner retention/read-audit/online-mode restrictions documented in `docs/player-telemetry.md` |
| 4 | Stopped-server backups | `CLOSED` — flag-gated | Unit/e2e and trusted stopped-server backup smoke; `SERVER_FILE_MANAGER_ENABLED=false` |
| 5 | Verified backup download | `CLOSED` — flag-gated | Unit/e2e and real-Docker download smoke |
| 6 | Stopped-server restore | `CLOSED` — flag-gated | Final real-Docker chain on `f940adb`/helper `ed644854…` passed: happy path `SUCCEEDED`, EXTRACTING/post-exchange/EXCHANGE_INTENT restarts, failed-proof `NEEDS_ROLLBACK→ROLLED_BACK`, flag-off 404 and idempotency; independent final review PASS. Restrictions: single-backend pilot (multi-instance requires owner sign-off), 422 proof/quota coarse, `0644` unsigned proof trust; `SERVER_FILESYSTEM_RESTORE_ENABLED=false` |
| 7 | Controlled filesystem writes | `VERIFIED` — enable gates open | Increments A+B1+B2 (create-only) merged at `333a0b2`: PG boundary/schema/fences, migration 0028 approved helper proof, separate `files-v1` helper (staging, seal, opaque versioned ETag, quota), create-only NestJS routes with stopped-target/mount/enrollment/run-identity pre-commit rechecks, bounded helper reads, read/IP budgets and crash reconcile. Rust 110 tests, NestJS 1,121 unit + 34 PG e2e, independent review PASS (recheck3 on `6daee33`, cleanup `333a0b2`); `SERVER_FILESYSTEM_WRITES_ENABLED=false`. Remaining enable gates: real kernel project-quota enforcement and increment D (real-Docker arm64/Pi pilot, runbooks) |
| 8 | Scheduler foundation | `VERIFIED` — enable gates open | Merged at `e7c6b27`: fixed-interval scheduling engine (2 s tick, moving/idle 2/5 s backoff + 30 s DB-failure jitter), planner lease/epoch, claim/lease/retry/reap state machine (3 attempts, 15/60 s retry waits, 10 s attempt deadline), DB-clock anchoring/quotas, persisted fairness cursor, control-row and final-revalidation row locks (`definition FOR SHARE` → `users FOR SHARE` → `run FOR UPDATE`), locked authority detector with deleted-server retirement, missed-range/overlap evidence, retention/tombstones/cleanup, bounded lock/statement timeouts, wall/monotonic/DB >5 s divergence guard, flag-off uniform 404/Swagger/omitted capability and additive migration `0031`. Argus final PASS on `7be2a79` + P2 closure verify on `e7c6b27`; 40 scheduler e2e, 18 app/backup e2e, 1,123 unit. `SERVER_SCHEDULER_ENABLED=false`. Remaining enable gates: real Pi multi-process real-clock, SIGKILL/SIGTERM drain, DB outage, 24 h resource/audit metrics, and item-9 task types |
| 9 | Scheduled tasks | `VERIFIED` — enable gates open (backup-only v1) | Merged at `eef0b10`: `SERVER_BACKUP` v1 scheduled dispatch over the D-8 backup domain (`{}` input, `INTERVAL` 1,440–10,080 min, 1 per panel/23 h cooldown, shared backup/restore singleton, no priority over interactive work), handler pre-intent bounded retries (3 claims, 15/60 s + jitter, `startBy` gate, no second domain execute), atomic permit cut-off with fresh requester+creator authority/target/fences and ordered locks (`control → definition → run → 7332 → backup`), reaper/backup expiry serialization (`BACKUP_NOT_DISPATCHED` retry vs synchronous FAILED run+backup with audit/events), post-admission recovery/reconcile with exact receipt only, `scheduler.backup.ambiguous` log + `scheduler_backup_ambiguous_unresolved` gauge (change/non-zero only), planner-wiring/7332-barrier/attempt-1-2-3 tests, flag-off zero SQL/helper/Docker and uniform 404/Swagger omission. Argus closure PASS on `eef0b10`; 68 PG e2e (scheduler+backup+app) + migration/roles, 1,123 unit. `SERVER_SCHEDULER_ENABLED=false` / `SERVER_SCHEDULER_BACKUP_ENABLED=false`. Remaining enable gates: real Docker/Pi scheduled backup chain (quiescence, helper write, archive verification), SIGTERM/SIGKILL drain, flag toggling with pre-existing RUNNING/PENDING rows, 24 h resource/audit measurements, design §7 owner decisions; restart/start/stop/commands deferred separately |
| 10 | File manager | `VERIFIED` — enable gates open (increment C backend) | Increment C merged at `e716e48`: files-v1 helper extended with bounded list/entry/content reads (dirfd `openat2`, `.minepanel-tmp` skipped, fail-closed unknown entries, streaming pinned fd, versioned ETag) and `REPLACE`/`DELETE` ops (strong expected ETag, `RENAME_EXCHANGE` displaced payload kept as trash, `RENAME_NOREPLACE` delete→quarantine, crash/journal/ambiguous evidence, quota charges trash); NestJS `GET entries`, `GET entry`, `GET content` (attachment headers, ETag/If-Match, no range/304, download-start audit, steady-stream session/target polling every ≥4.5 s), `PUT content` replace with exactly one strong `If-Match` (create unchanged), `DELETE entry` bodyless + Idempotency-Key + If-Match; ADMIN-only visibility ordering, fence/target preflight, `SERVER_FILE_MANAGER_ENABLED` gating (uniform bodyless 404 ingress), guard, Swagger filtering, CORS expose/preflight, consolidated rate budgets, audit/events replace/trash/download. Review chain: FAIL → fixes (P1s) → FAIL → fixes → recheck3 PASS (0 P0/0 P1/3 P2), flaky fd test + poll-interval parsing closed in `e716e48`. Gates: Rust 123+6, Nest 1,131 unit + 38 PG e2e (file-manager + file-writes + app), migration/roles, lint 0 warnings, build. `SERVER_FILE_MANAGER_ENABLED=false`; no enable gate claimed. Remaining enable gates: Nest↔compiled real-helper integration, real kernel project quota, real Docker/Pi mount/fence + slow/revoked download, C2 crash/reconcile through helper, load/backpressure/audit measurements, owner trash/retention decisions, PWA (separate repo) |
| 11 | Player management | `IMPLEMENTED` — Slice A1 (`2e6823b`) + B1 Phase 1 shared fence (`cf06e55`) + B1 Phase 2 internal read lane (`bb71208`) merged flag-off; B2.1 internal evidence seam merged at `1a9bdc8` (promotion `9992961`, verified code `2e00d01`); B2.2 public read routes merged flag-off at `50f7f72` (capacity gate PASS, Argus PASS); enablement and C/D pending in 1.0 scope | Flags `SERVER_PLAYER_MANAGEMENT_ENABLED=false` / `_WRITES_ENABLED=false`; A1 typed model/parser/provider capability/permissions enum `0032`/boot warning merged; B1 Phase 1 shared `RconAdmissionService` (ordered reserve, lock `7334`+heartbeat, boot barrier, shutdown drain, exact runtime target tuple, opaque receipts/unknown hold, policy snapshot/withheld) merged after Argus PASS; B1 Phase 2 internal read lane (`player-read.service`, mandatory start-edge gate, exact proof binding + single 10 s invocation budget, bounded policy reads, strict transport parser, frozen required approved-evidence registry) and dedicated `/api/servers/:id/player-management` off-ingress (bodyless 404/no-store) merged after Argus PASS 0 P1; B2.1 internal real-producer evidence seam merged flag-off at `1a9bdc8` (promotion `9992961`, verified code `2e00d01`, Argus final PASS/rerun, bounds 2/2, four reviewed Vanilla 1.21.1 records promoted into frozen private `APPROVED_CAPABILITY_EVIDENCE`, public registry still provisional, normal sealed module empty/frozen, Pi `HostConfig.Memory=0` caveat accepted for this flag-off seam; future enablement requiring memory-limit enforcement needs its own verified capture); B2 read-routes design adopted (`plans/minepanel-phase3-player-management-b2-read-routes-design-20261223.md`, Argus ADOPT 0 P0/0 P1/1 P2); B2.2 public read routes merged flag-off at `50f7f72` (two exact GETs `/player-management/online` and `/whitelist` with ADMIN-only whitelist, dedicated ingress/CORS/budgets 6/min principal + 12/min host, Caddy matrix, Stage 1–7c; full Pi 3×3 capacity gate `20261224T191256Z-f20246` PASS under owner decision `af0f6ea` — GC steady RSS −4.63 MiB mean / −5.04 max arm, raw +13.46 mean / +1 peak, core p95 +4.48%, CPU +3.29 pp, contention/coverage/auth clean, auxiliary off-arm `rssLeakGuard` false positive documented; Argus PASS/READY TO MERGE flag-off; both flags false, no enablement); Phase 1 deployment gate for enabled console/telemetry (real PG17/process drain, tested replacement bound), public read-route enablement (flags remain false), memory-limit-enforced future capture where needed, and C writes remain open |
| 12 | Microsoft Minecraft account linking | `IMPLEMENTED` (Gate A+B merged flag-off; Gate C follow-up merged, closure blocked on P1-3 owner gates) | Gate A merged `a8b7de9` (branch `feat/item12-linking-a` HEAD `561f30b`; migration `0035`); Gate B merged `d8b5344` (branch `feat/item12-linking-b` HEAD `40ac5a8`, code `3395dc5`; Argus PASS/READY TO MERGE 0 P0/0 P1/6 P2); Gate C controlled evidence package PASS controlled only by Argus; follow-up `fix/item12-gate-c-followup` HEAD `a464832` merged master `64915eb` (Argus PASS/READY TO MERGE; P1-1 Caddy redaction docs/Caddyfile.logging/contract check/5 tests, P1-2 expiry drill 86 checks/0 failed + slot assertions, P1-4 audited `minecraft-linking-rebaseline.mjs`/audit vocabulary/runbook/3 e2e; P2 evidence corrected/redacted by Aether post-review); **closure/VERIFIED remains blocked** on P1-3 owner/pre-release gates: browser CHIPS harness (no browser/Playwright on Pi), approved real Microsoft app/account/App-ID/real opt-in end-to-end, production Compose/TLS/egress/header audit, live Google verifier, CI run `51951725629` green, explicit owner enable approval; Caddy finding default log leaked callback state/code and Location `#receipt=` (39 receipt lines vs 32 tracked+7 untracked) now mitigated canonically; flags false; no real provider calls or enablement |
| 13 | Offline player UUID linking | `IMPLEMENTED` (merged flag-off; verification and enable gates open) | Design adopted 2026-12-26; implemented branch `feat/item13-offline-uuid-linking` HEAD `71069e7` (base `4826a99`, 38 files, migration `0036`), merged master `4b62c7e`; Argus PASS/READY TO MERGE flag-off 0 P0/0 P1/4 P2 (`workspaces/argus/minepanel-item13-offline-uuid-linking-review-20261226.md`); self-asserted server-local link separate from Item 12/Java proof/permissions, additive tables/grants/audit, live step-up Option (b), conflict/rename rollback, caps/cleanup, runbooks; flags false; remaining gates independent full run/PG17, real Vanilla fixture, Caddy rehearsal, break-glass/erasure/rollback/quarantine drills, Pi metrics, CI-on-merge, explicit owner enable approval |
| 14 | Plugin and mod management | `IMPLEMENTED` (Gates A–B merged flag-off; Gates C–D pending) | Gate A merged `970e985` (branch `feat/item14-extensions-a` HEAD `f23d943`, base `40d93d4`): flag-off proof seam, 4 additive tables + journal 38/0037, least-privilege grants, bodyless pre-parser 404 ingress, bounded GET 24/24/18,688 B/32 KiB, reciprocal fences, D-8/readiness and `verify_pair_dirfd`; Argus PASS/READY 0 P0/0 P1/4 P2 (P2s carried to Gate B; e2e 503 in-tx coverage, restart side-effect, file retire fence, tombstone/TOCTOU); unit 134/1592, e2e 44 suites/572 pass, readiness proof 2026-12-26; `EXTENSIONS_ENABLED`/`_WRITES_ENABLED` false, `writesEnabled` false because write path not installed; design `plans/minepanel-phase3-item14-plugin-mod-management-design-20261226.md`; Gate B merged `9c88060` (CI fixes `4580cb6`, `78abaa6`): host custody store/journal/publish/rollback, D-8 receipt, prestart verifier, operations/worker/drain, maintenance and worker CLIs, migrations 0038–0041, Argus PASS WITH P2 (0 P0/0 P1) after P1 fixes, unit 147/1750, Rust 174, PG16+PG17 e2e 9/122 each, CI run 52183853318 green; Gates C–D pending (real-Docker/Pi helper fixtures, §4 host disk/inode probes, enable gates); ADMIN-only SHA-pinned local JARs on stopped Paper/Fabric, no marketplace egress/client/commercial |
| 15 | Notifications | `IMPLEMENTED` (A in-app + B SMTP + C webhook flag-off; D controlled evidence PASS, production gates open) | A/B/C merged behind default-false flags; D controlled Pi integration package PASS by Argus 2026-12-26 (isolated real TCP/TLS SMTP/HTTPS endpoints, verification/delivery/HMAC/replay/rotation/kill-switch/expiry; not production operational evidence); real approved relay/mailbox, external receiver/firewall/egress proof, 24 h Pi combined gate and explicit owner enable approval remain deferred; P1 official Dockerfile build-gate fix merged at `c314703` (Argus PASS/READY TO MERGE, stock `docker build` proof and CI job; GitHub runner proof pending); P2 evidence hygiene closed; no external channel enabled |

**Implementation note (2026-12-20):** Console broker, read-only log streaming and stopped-server
backups are implemented, covered by unit/e2e and trusted real-Docker smokes, and remain off by
default. Verified download is implemented behind the flag with a green real-Docker smoke. Restore
E is implemented and merged (`a475326`, CI `50639832723` green) but its full backend real-Docker
boot/rollback fixture remains the enable gate. Player stats/events design is adopted
(`plans/minepanel-phase3-player-stats-events-design-20261220.md`); Slice 2 sessions/statistics plus Slice 1 storage/flag/read API, lease-gated collector and
bounded 30-day retention are implemented behind the default-off flag, while
owner enable decisions and the real-client enable gate remain pending. The long design details stay in SPEC §10.4/§17.2/§18 and the
D-6/D-8 decision register.

Open decisions and accepted engineering items that constrain this phase are listed in §8.

### 5.1 Closure gaps (reconciled 2026-12-21)

- **Item 6 restore:** `CLOSED` flag-gated after the final real-Docker chain and independent PASS;
  single-backend pilot only (multi-instance requires owner sign-off), 422 proof/quota mapping coarse,
  and the proof is an unsigned `0644` filesystem artifact.
- **Item 7 filesystem writes:** `VERIFIED` (enable gates open), not `CLOSED`, after independent PASS
  for create-only increment B (recheck3 on `6daee33`, cleanup `333a0b2`): increments A+B1+B2 (PG boundary/schema/fences,
  migration 0028 approved helper proof, `files-v1` helper with staging/seal/opaque versioned ETag,
  create-only NestJS routes with stopped-target/mount/enrollment/run-identity pre-commit rechecks,
  bounded helper reads, read/IP budgets and crash reconcile). Single-process in-memory rate
  counters and single-backend pilot only; remaining enable gates: real kernel project-quota
  enforcement, increments C (item-10 backend routes) and D (real-Docker arm64/Pi pilot, runbooks),
  enablement decisions. `roadmap.json` marks item 7 not closed while its enable gates remain open.
- **Item 8 scheduler foundation:** `VERIFIED` (enable gates open), not `CLOSED`, after independent PASS
  (recheck3 on `7be2a79`, P2 closure verified on `e7c6b27`, merge `e7c6b27`): migrations `0019`–`0021`/`0031`, fixed-interval
  engine, planner lease/epoch, claim/lease/retry/reap, DB clock + divergence guard, fairness cursor,
  row-locked final revalidation, authority detector and deleted-server retirement, retention/tombstones,
  bounded timeouts, flag-off surface. Remaining enable gates: real Pi multi-process real-clock,
  SIGKILL/SIGTERM drain, DB outage/24 h metrics; item 9 restart/start/stop/commands and backup tasks
  remain separately gated. `roadmap.json` marks item 8 not closed while its enable gates remain open.
- **Item 9 scheduled tasks:** `VERIFIED` (enable gates open), not `CLOSED`, for backup-only v1 after
  independent PASS (closure review recheck on `eef0b10`, merge `eef0b10`): `SERVER_BACKUP` scheduled dispatch over the D-8
  backup domain, bounded pre-intent retries, atomic permit cut-off and ordered locks, reaper/backup
  expiry serialization, exact-op recovery/reconcile, ambiguity log/gauge, planner-wiring tests and
  flag-off clean surfaces (see `docs/scheduled-tasks.md`). Remaining enable gates: real Docker/Pi
  scheduled backup chain, drain, flag toggle with pending rows, 24 h measurements and design §7 owner
  decisions. Restart/start/stop/commands remain deferred (not v1). `roadmap.json` marks item 9 not
  closed while its enable gates remain open.
- **Item 10 file manager:** `VERIFIED` (enable gates open), not `CLOSED`, for increment C backend after
  independent recheck3 PASS on `3c0a1a8` (cleanup `e716e48`): helper `files-v1` read/list + `REPLACE`/`DELETE` with strong
  ETag, exchange/trash and quarantine evidence; NestJS manager routes with ADMIN ordering,
  fence/target preflight and streaming polls, flag/gate/ingress/CORS/Swagger surfaces, audit/events
  and tests (see `docs/filesystem-writes.md`). Remaining enable gates: Nest↔compiled real-helper
  integration, real kernel project quota, real Docker/Pi mount/fence and slow/revoked download
  evidence, crash/reconcile through the helper, load/backpressure/audit measurements, owner trash and
  retention decisions, and the item-10 PWA in its separate repo. `roadmap.json` marks item 10 not
  closed while its enable gates remain open; flags stay off.
- **Items 12–14:** Microsoft/offline linking and plugin/mod management have scope only, no design.
  Long-term product direction (templates, marketplace, declarative plugin integrations, player-facing
  capabilities) is recorded as architecture/product constraints in `SPEC.md` §21 and this roadmap
  §7.4; it is not authorization for immediate implementation or a 1.0 blocker.
- **Item 11 player management:** owner decisions adopted 2026-12-23 (`SPEC.md` §17.2.8 and §21):
  common vanilla-native functionality across Vanilla, Paper, Purpur, Fabric and Forge (Vanilla 1.21.1 is
  the controlled pilot verification boundary, not the product scope); online-mode and offline-mode
  supported with online-mode as the secure default; whitelist enabled-state read/enable/disable, list,
  add/remove with entries preserved while disabled; kick retained as a transient operation; typed
  game-native writes via the existing Docker-exec/RCON boundary with intent→dispatch→result audit, no
  blind replay, reconciliation preferred and stop-only recovery as last resort; `SERVER_PLAYER_ROSTER_READ`,
  vetted `WHITELIST_MANAGEMENT`, ADMIN-only op/deop and dedicated MOD-assignable ban/pardon/kick
  permissions; authoritative whitelist/ban/operator reads in 1.0 scope (explicit unknown when
  unavailable, never inferred from audit alone); the proposed Pi budgets are provisional measured
  safety budgets, not permanent limits. Slice A/B implementation proceeds behind
  `SERVER_PLAYER_MANAGEMENT_ENABLED=false` / `SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`; no
  operator enable decision is granted by closure of a slice.
- **Item 11 Slice A1 merged:** commit `2e6823b` on master (base `0c7f35b`; Argus independent recheck
  PASS, 0 P0/P1, 2 P2 deferred to B1) — typed closed operation model/serializer, strict bounded
  parser/fixtures with explicit provisional/unverified synthetic capability, provider runtime-proof
  fail-closed model, additive `mod_permission` enum migration `0032` (4 new values; no auto-grants),
  exact boot-only flags default false with boot warning, docs/snapshot. No HTTP routes, transport,
  journal, lifecycle or writes. Slice B/C remain pending; all enable gates remain open.
- **Item 11 B1 Phase 1 (shared fence) merged:** commit `cf06e55` on master (base `8551257`; review
  chain FAIL 5 P1 → fixes → recheck PASS 0 P0/P1/4 P2 → P2 hardening fix → Argus targeted recheck2
  PASS 0 P0/P1 2 P2) — single shared `RconAdmissionService` for console/telemetry with ordered
  `7332 → server → reservation` claims and synchronous after-await re-read, target tuple/fence
  integration across lifecycle/backup/restore/filesystem/scheduler, exact runtime target identity on
  actual transports, PG `7334` ownership with bounded heartbeat, ≥20 s boot barrier, orderly
  shutdown/drain, trusted receipt confinement, telemetry slot held through writer settle,
  policy snapshot ≤250 ms/withheld result, unknown/drain hold and console contract docs. No Player
  Management flag/route/ingress/capability/write/journal/migration and no PlayerRead execution in
  this slice. Phase 1 **deployment gate remains open** before deploying the shared-fence refactor to
  enabled console/telemetry hosts (trusted replacement/drain bound + real process/signal drill);
  B1 Phase 2 internal read lane, real Vanilla fixture/provider evidence, authoritative whitelist/
  ban/op reads and C/D writes remain separately gated.
- **Item 11 B1 Phase 2 (internal read lane, flag-off) merged:** master `bb71208` (base `a013e21`, from `feat/player-management-b1p2`) — `src/player-management/player-read.service.ts`
  typed read-only internal lane on the shared `RconAdmissionService` `playerRead` lane (ordered
  `7332 → server → reservation`, single-use handoff, mandatory synchronous start-edge gate, receipt
  driven finish and unknown/drain hold, one monotonic 10 s invocation deadline with bounded
  settlement across policy/proof/confirmation/transport), narrow bound-proof seam
  (`PlayerReadProofSource`; production `DockerPlayerReadProofSource` validates runtime identity and
  fails closed `unsupported`, no exec), exact closed runtime/artifact/config-digest/trusted-bind
  proof binding before reserve/start and after reply, exact approved-evidence fingerprint matching in
  `player-management.ts` (frozen empty approved registry, required internal provider, validated and
  frozen records, synthetic/provisional never admits), bounded DB-fresh visibility/permission/expiry before
  reserve, before start and after reply with withheld snapshot on denial (roster
  `SERVER_PLAYER_ROSTER_READ`, whitelist ADMIN-only), private Docker transport executing only the
  closed `roster.list`/`whitelist.list` union with the strict A1 parser inside the transport boundary
  (4 KiB+5 stdout, 64 KiB raw, no raw echo, no parser-invented empty state), shared low-level exec
  routine with console (console types/controller/Swagger unchanged, no broker/telemetry reuse), and
  the dedicated `/api/servers/:id/player-management` off-ingress in `main.ts` (uniform bodyless
  no-store 404 before parsers/guards/DB/Docker, neighbor routes untouched). Reservation pre-lock
  capacity short-circuit no longer pre-empts the ordered policy/target checks for a target that
  already holds a slot (policy/target precede the `busy` verdict), and SQLSTATE inspection unwraps
  drizzle error causes so a real `lock_timeout` maps to `busy`. No HTTP route/controller,
  capability advertisement, `/api/info` field, Swagger surface, write/journal/migration or enabling
  flag; production remains unsupported/flag-off. Public read routes, enablement, real Vanilla
  fixture/provider evidence and C/D writes remain pending. Independent review: FAIL on initial
  `ba1d48e` (2 P1 runtime proof binding + unbounded proof budget, 2 P2); fix `bb71208`; Argus
  recheck PASS 0 P0/P1 (1 P2 non-blocking). Evidence: unit 1.369, full PG16 450, focused PG17 89.
- **Item 11 B2.1 (internal real-producer evidence seam, flag-off) merged:** master
  `1a9bdc8` (branch `feat/player-management-b2.1` at `9992961`, verified code
  `2e00d01a6f3504de2fb4753bfcee6224ceac37ca`) —
  `APPROVED_CAPABILITY_EVIDENCE` now holds exactly four deeply frozen reviewed Vanilla 1.21.1
  records (provider VANILLA, version `1.21.1`, level `PILOT_VERIFIED`, operations
  `roster.list`/`whitelist.list`, source `REAL_PRODUCER_FIXTURE`, exact per-profile proof
  fingerprints covering online/offline x whitelist disabled/enabled) from the real Pi
  capture; `matchApprovedEvidence` recognizes exactly those profiles for the private seam
  only. `CAPABILITY_REGISTRY` remains public provisional/synthetic, flags stay off, and no
  public route/controller/capability/Swagger/`/api/info` field, B2.2, write/journal,
  migration or enablement is included; the tracked normal sealed-enrollment module remains
  empty/frozen (0 handles) with unchanged gate hashes. Real capture matrix 4/4 rows, 50/50
  assertions, 36/36 exec captures, 4/4 service lane, bounds 2/2; Argus independent final
  review/rerun PASS 0/0/0
  (`workspaces/argus/minepanel-item11-B2.1-final-review-20261224.md`). `HostConfig.Memory=0`
  on `rpi-torino` (`cgroup_disable=memory`) is recorded truthfully as an accepted operational
  caveat for this flag-off seam; no 1024 MB limit is applied or claimed, and future enablement
  or another host requiring memory-limit enforcement needs its own verified capture. Gates:
  typecheck, lint:ci (including sealed-enrollment gate), build, check:sealed-enrollment,
  test:ci (109 suites / 1,429 tests), focused PG16/PG17 player-management e2e (21/21 each).
- **Item 11 B2.2 capacity-gate methodology (owner decision 2026-12-24):** premerge Pi gate uses
  the Argus GC-stabilized steady-state RSS metric (same canary/build, 3 off + 3 on arms, 600 s
  samples, identical warm-up; post-quiescence `Bun.gc(true)` twice 5 s apart, wait 30 s, sample
  `VmRSS` every 5 s for 30 s, median steady-state RSS; on−off delta; 64 MiB limit unchanged).
  Raw sample-window min/mean/max and before/after-GC RSS remain mandatory and are evaluated
  separately against the container operational memory budget; raw exceedance stays visible.
  Verify no progressive growth during prolonged load without forced GC before closing the gate.
  All §5 contention arms (console + telemetry + lifecycle/backup and lifecycle baseline) run
  exclusively on the isolated Pi canary; temporary enablement there is not approval of the B1
  Phase 1 deployment gate, original configuration is restored after tests, and all acceptance
  criteria remain unchanged.
- **Item 11 B2.2 (public read routes, flag-off) merged:** master
  `50f7f7211297ff8adeab8bb570a9e0d675a5edb7` (branch `feat/player-management-b2.2` at
  `133484c`, code `e758077`/docs `8b517b6`/`c369c28`). Exactly two public GETs
  (`/api/servers/:id/player-management/online` → `roster.list`; `/whitelist` →
  `whitelist.list` ADMIN-only) behind the same flags (both false), consuming the
  bounded private read adapter; dedicated ingress/no-store/CORS/filter, shared
  budgets (6/min principal + 12/min host, windows 60 s, maps bounded 1,024,
  fail-closed 429 with `Retry-After`), Caddy matrix, Stage 5 proof-order fix
  (3 proofs, 250 ms policy intact). No write/journal/migration/capability; no
  enablement. Full 3×3 Pi capacity gate `20261224T191256Z-f20246` (5221.5 s,
  6 arms, blockers []) PASS under owner decision `af0f6ea`: core p95 +4.48%
  (<10), CPU +3.29 pp (<10), GC steady RSS −4.63 MiB mean / −5.04 max arm (<64),
  raw +13.46 MiB mean / +1 peak (<64), WAL −13236 B, unexpected/validation 0,
  contention 0, unsafe 0, busy lane×subtype/coverage/slow-overlap/quiescence
  pass, auth 11/11; auxiliary off-arm `rssLeakGuard` (+26.47/+16.25 vs 16 MiB)
  documented by Argus as warm-up asymmetry false positive (404-only arms, on
  arms pass, prolonged `096aa0` flat, no rerun). Argus PASS / READY TO MERGE
  flag-off (`workspaces/argus/minepanel-item11-B2.2-full-gate-review-20261224.md`).
  Enable gates remain open: B1 Phase 1 enabled console/telemetry deployment,
  public route enablement, memory-limit-enforced future capture, C/D writes.
- **Item 15 notifications:** in-app A only, flag-off; owner decisions adopted 2026-12-24
  (`plans/minepanel-phase3-notifications-design-20261221.md` §9.1; `SPEC.md` §17.2.6).
  Approve sequential B (SMTP) → C (HTTPS webhook) → D (enable evidence) with independent
  reviews; A remains flag-off and each external channel has an independent enable gate.
  Audience restrictions confirmed; no dedicated guaranteed-security-alert channel now.
  Retention confirmed (30-day inbox, 14-day delivery evidence, 1 h intake horizon,
  capped/suppressed floods, no per-read audit); backend owns automatic cleanup and restore
  replay protections, deployment operator owns DB backups, restore safety verified by
  dedicated tests. Authenticated preferences opt-out is sufficient; no public RFC 8058
  endpoint in this phase. SMTP provider-agnostic/operator-configurable via deployment
  files/secrets, no project-central SMTP service; pilot uses approved public relays only;
  private relays require separate design/security review; real relay choice/provisioning
  before enablement. Webhook receiver, HMAC secrets, firewall, receiver retention and key
  rotation are deployment-operator responsibilities; no project-central dependency.
  Delivery semantics: no retry after ambiguous effects, no replay, no manual resend/requeue,
  never promise exactly-once. Pilot caps/performance values are baseline, not permanent
  limits; failed performance gates keep the channel disabled and trigger analysis/optimize/
  redesign before changing limits. Email verification requirements confirmed; configuration
  via deployment files/secrets only, no admin config/test-send UI in this phase. No external
  channel may be enabled without verifiable evidence, real relay/receiver tests and explicit
  owner approval. Lifecycle `SPECIFIED → IMPLEMENTED → VERIFIED → OPERATIONAL → CLOSED`;
  implementation completion does not authorize activation.
- **Item 15 B (SMTP email, flag-off) merged and VERIFIED:** master
  `ab0d60e255ec1b7d0572084947750cb2e204efb7` (branch `feat/notifications-b` at `fa00c60`,
  commits `ecbb83a`/`62898eb`/`fa00c60`; base `1693843`), Argus independent review
  BLOCKED on Bun/restore evidence then re-review **PASS / READY TO MERGE, B VERIFIED
  flag-off** (`workspaces/argus/minepanel-item15-notifications-B-review-20261225.md`,
  `minepanel-item15-notifications-B-rereview-20261225.md`). Delivered: static operator
  SMTP config/public-relay allowlist/TLS1.2+ checks, migration `0033` (email revision
  trigger, contacts/challenges/deliveries/rate buckets), email verification/opt-out API,
  single-slot worker with INTENT/UNKNOWN/no-replay/restore-safety, anchored DB-clock caps,
  ≤1,000-row lease-gated reaper/cleanup, no admin config/test-send UI, no public RFC 8058.
  Evidence: Bun 1.3.14 fake-peer TLS 8/8; focused PG16 5 suites/51 tests incl. restore
  safety/digest rollback; `test:ci` 115 suites/1,487 tests; typecheck/lint:ci/build/
  sealed-enrollment/deployment/scripts PASS. Flags remain false; no C/D, real relay/
  firewall/Pi/kill-switch evidence or enablement. Full e2e/PG17 not run locally (CI pins
  PG16; run full e2e in CI/merge). P2 residual: app-clock readiness/display timestamps.
- **Item 15 C (HTTPS webhook, flag-off) merged and VERIFIED:** master
  `2a79f62c3eaf85b1caab314b9d714d083ae826db` (branch `feat/notifications-c-webhook` at
  `891504e`, base `490826c`), Argus independent review **PASS / READY TO MERGE, C VERIFIED
  flag-off** (`workspaces/argus/minepanel-item15-notifications-C-review-20261225.md`; P0/P1
  none; P2s noted: unused discard constant/doc mismatch, cert-regex fallback, 1xx mapping,
  `agent:false` wording, stat/read TOCTOU). Delivered: static bindings/HMAC/CA config,
  public-only pinned-IP HTTPS/TLS/SNI/no-redirect transport, HMAC/replay headers, migration
  `0034`, webhook preferences/readiness/unsubscribe/security rejection, shared worker
  INTENT/UNKNOWN/restore-safety/caps/≤1,000-row reaper, docs/Compose contract. Evidence:
  Bun 1.3.14 fake-peer webhook 10/10 + SMTP 8/8; focused PG16 7 suites/64 tests; `test:ci`
  116 suites/1,492 tests; typecheck/lint/build/sealed/deployment/scripts PASS. Flags remain
  false; D (real receiver/relay evidence, firewall, Pi capacity/kill-switch, explicit owner
  approval) and any enablement remain pending.
- **Item 15 D controlled enable evidence (2026-12-26, PASS as controlled package only):**
  owner directive 2026-12-26 authorized autonomous isolated testground work; Argus review
  `workspaces/argus/minepanel-item15-notifications-D-review-20261226.md` **PASS as controlled
  integration evidence only** (not production operational evidence). Hephaestus report
  `workspaces/hephaestus/minepanel-item15-notifications-D-20261226.md`; evidence
  `workspaces/hephaestus/item15-notifications-D-20261226/`; no product code changes/commit;
  flags false. Candidate `cd997b4` (code `605ef30`) under Bun 1.3.14 on isolated internal
  Docker network with disposable PG16, local TLS SMTP relay/mailbox (465 implicit TLS + 587
  STARTTLS, SNI/TLS1.2+, AUTH, one RCPT) and local HTTPS receiver: verification/lifecycle
  delivery, HMAC v1/replay/dedupe, TLS/name/CA/non-allowlisted/mixed-DNS/proxy-ignored checks,
  failure classifications/no-retry-after-UNKNOWN, rotation/kill-switch/maintenance/expiry/
  crash/drain no-replay and secret/canary scans passed. Short controlled Pi sample RSS
  +6.30 MiB (not a 24 h/combined gate; API latency sample contaminated by 429s and not valid
  evidence). D remains **not VERIFIED/OPERATIONAL/CLOSED**. Production gates deferred:
  approved public SMTP relay/sender + opted-in real mailbox; approved external HTTPS
  receiver/operator/HMAC/firewall/receiver-retention/key-rotation; host/container egress
  firewall proof; design §8 24 h Pi off/on + combined-workload gate; explicit owner enable
  approval per channel (in-app gate separate). P1 follow-up **fixed and merged at `c314703`**
  (branch `fix/dockerfile-sealed-enrollment-gate`, `02bb0d2`; explicit Docker-build-context gate
  mode; strict git gate remains default; stock `docker build -f Dockerfile .` Pi proof + CI job;
  Argus PASS/READY TO MERGE, `workspaces/argus/minepanel-item15-followup-P1-review-20261226.md`;
  GitHub runner proof pending); P2 evidence hygiene closed (manifest 68/68 sha OK, code redacted,
  429 latency invalid, Argus verified). D remains not VERIFIED/OPERATIONAL/CLOSED.
- **Item 12 design adopted (2026-12-26, design only, implementation pending):** owner directive
  2026-12-26 roadmap continuation; Daedalus design
  `plans/minepanel-phase3-item12-microsoft-minecraft-account-linking-design-20261226.md`;
  Argus security-first review `workspaces/argus/minepanel-item12-design-review-20261226.md`
  **ADOPT, 0 P0/0 P1/10 P2**; no fundamental owner decision blocks flag-off implementation.
  Scope: optional Java profile proof via Microsoft `/consumers` OAuth auth-code+mandatory S256
  PKCE chain (Xbox→XSTS→Minecraft profile), no provider token persistence, MinePanel identity
  and server permissions separate, explicit preview+fresh-reauth confirm, unlink/recovery
  without Microsoft, temp tables/link evidence/migration additive, mock-provider PG16 e2e and
  rollback/concurrency acceptance, flags default false. P2 implementation notes: OPERATIONAL
  needs trusted client origin (PWA post-1.0); per-route throttle overrides vs 10/min global;
  TOTP existing replay semantics documented; 128-row saturation test; best-effort audit outside
  tx semantics; Google verifier cert deadline wrapper; confirm commits staged profile only;
  legacy `minecraftUUID` fields not Item 12 authority; refresh rotation client guidance;
  clean worktree baseline. Production enablement + operator-owned Microsoft app registration/
  App-ID approval remain gates. Matrix item 12 stays `SPECIFIED` (no code/VERIFIED claim).
- **Item 12 Gate A merged flag-off (2026-12-26):** branch `feat/item12-linking-a` HEAD
  `561f30b` (code `8c2f58f`, docs `561f30b`), base `f678b72`, merged master `a8b7de9`;
  Argus review `workspaces/argus/minepanel-item12-linking-A-review-20261226.md` **PASS /
  READY TO MERGE flag-off**, 0 P0/0 P1/5 P2; Heph report
  `workspaces/hephaestus/minepanel-item12-linking-A-20261226.md`. Delivered: migration `0035`
  three additive tables + legacy lookup index, restricted grants, module/config flag parsing,
  master-off uniform bodyless no-store 404 ingress, status/unlink/local step-up, password+TOTP
  (existing window/replay semantics) and Google nonce unlink paths, per-route throttles, 128-row
  cap/cleanup, fail-closed provider seams, `/api/info` capability `{version:1,manage:true,
  microsoftProof:false}`, Swagger/CORS gating, docs. Argus verified signature/test evidence
  structurally (did not rerun): 122 suites/1526 unit, focused PG16 e2e 12/12, migration/roles/
  auth-flow, lint/build/deployment/scripts, disposable PG16 cleaned. Flags remain false; no
  provider calls/credentials; no B flow yet. Gate B implementation started on isolated branch
  from `a8b7de9` (Microsoft config/authorization/receipt/preview/confirm, mock-provider e2e) and
  will address Argus A P2s (503 mapping, CORS ingress errors, provider ordering, docs caps,
  rollout note); no production enablement.
- **Item 12 Gate B merged flag-off — item 12 IMPLEMENTED (2026-12-26):** branch
  `feat/item12-linking-b` HEAD `40ac5a8` (code `3395dc5`), base `a8b7de9`, merged master
  `d8b5344`; Argus review `workspaces/argus/minepanel-item12-linking-B-review-20261226.md`
  **PASS / READY TO MERGE flag-off**, 0 P0/0 P1/6 P2; Heph report
  `workspaces/hephaestus/minepanel-item12-linking-B-20261226.md`. Delivered: provider config/
  boot snapshot (four optional provider-local envs; provider effective only both flags true and
  valid config); pinned Microsoft `/consumers` authorize/token + exactly five-hop
  token→Xbox→XSTS→login_with_xbox→profile chain with matching user hash, S256 PKCE, TLS1.2+/
  SNI/CA, public-unicast DNS pin, no proxy/redirect, 64 KiB bounded identities, 3 s hop/10 s
  chain abort, 2-slot limiter, no token/subject persistence; public callback zero-cookie/CORS,
  single-use `AWAITING_PROVIDER→EXCHANGING`, exact strict parser; fresh opaque receipt + 303
  exact `landing#receipt=` fragment; authenticated preview/confirm with fresh password+TOTP
  existing semantics or Google confirm nonce, exact receipt/refresh/incarnation/boot/expiry,
  staged-profile-only atomic link + audit/event, legacy foreign conflict, lock order/timeouts/
  snapshot/recheck/rollback 503; unlink retires pending proof; ingress/CORS/Swagger/capability
  fixes; all five Gate A P2s resolved; docs updated. Verification reported: lint/build/sealed/
  deployment/scripts exit 0; 123 suites/1539 unit; Gate B PG16 e2e 11/11; Gate A 12/12; PG16
  batch 47; auth-flow 4/4; disposable PG16 cleaned; worktree clean. Flags remain false; no
  real Microsoft/Xbox/Minecraft/Google calls or credentials; no push/merge beyond Aether merge.
  Matrix item 12 is **IMPLEMENTED flag-off**, not VERIFIED/OPERATIONAL/CLOSED. Argus B P2s
  (non-blocking): callback-vs-CORS_ORIGIN validation is operator binding; app/DB clock skew
  window; provider-on-with-master-off warning absent; hash/IPv6 textual compare false-closed;
  secret file stat follows symlink; raw landingUri control/percent revalidation.
  Remaining gates: Gate C controlled pinned-image/Caddy/HTTPS + browser CHIPS harness + TLS/
  egress/rollback/kill-switch/resource evidence; CI-on-merge; approved Microsoft app
  registration/App-ID allowlist/real opt-in account end-to-end; production TLS/egress/rotation;
  trusted shipped client origin; explicit owner enable approval (never automatic from merge).
- **Item 12 Gate C controlled evidence package (2026-12-26):** Hephaestus report
  `workspaces/hephaestus/minepanel-item12-linking-C-20261226.md`; evidence
  `workspaces/hephaestus/item12-linking-C-20261226/`; Argus review
  `workspaces/argus/minepanel-item12-linking-C-review-20261226.md` **PASS as controlled
  evidence package; BLOCKED for Gate C closure/VERIFIED (0 P0/4 P1/5 P2)**. Executed: stock
  pinned image from `f8d7445` (image `f8462191…`, dist `8b20b493…`, Bun 1.3.14), isolated
  PG16/Caddy HTTPS/mock Microsoft-Xbox-Minecraft pinned chain, egress DROP; 299 checks across
  15 modes, 0 failed; 175 sentinel scan 0 post-fix hits; short resource sample only; no real
  provider/app/account; no browser binary on Pi so real CHIPS harness not run; no live Google
  nonce; no production Compose/TLS/egress. **Caddy logging finding:** default access log records
  callback `state`/`code` and `resp_headers.Location` `#receipt=`; query-only filtering still
  leaks Location (39 receipt 303 lines; scan undercounted 32), mitigated only in controlled
  config (delete query fields + Location/Set-Cookie), NOT merged. **P1 closure follow-ups:**
  (1) canonical Caddy log-redaction docs/example + deployment-contract check + ROADMAP record,
  merged and re-verified on pinned image; (2) controlled expiry drill on disposable PG;
  (3) browser CHIPS harness + approved real provider end-to-end + production TLS/egress/Compose
  audit (owner gates); (4) audited rebaseline command/audit action before production restore
  re-open. P2 notes: correct raw receipt count 39 vs 32 (7 untracked matches), backend container
  inspect, state `internal=false`/iptables isolation, scan reproducibility limits, explicit
  step-up/slot assertions. CI run `51951725629` must finish green before `VERIFIED`; item 12
  remains `IMPLEMENTED` flag-off; no enablement from this evidence.
- **Item 12 Gate C follow-up merged (2026-12-26):** branch `fix/item12-gate-c-followup` HEAD
  `a464832` (base `cd597e6`, 10 files, +972/−4) merged master `64915eb` (audit-actions keep-both
  conflict with Item 13 resolved; Aether dirty files stashed/restored); Argus review
  `workspaces/argus/minepanel-item12-gate-c-followup-review-20261226.md` **PASS / READY TO
  MERGE flag-off**, 0 P0/0 new P1; prior P1-1/P1-2/P1-4 closed. Delivered: `Caddyfile.logging`
  hardened variant + stock log-free + exact docs rule/runbook + deployment-contract check and 5
  tests; re-verified pinned `f8d7445` controlled stack (86 checks/0 failed; expiry 10 min/2 min,
  session clamp, boot cleanup, step-up 5/min + source 10/min + 2-slot saturation, 66 filtered
  log entries 6×303 clean, 69 sentinels 0 in declared groups); `scripts/minecraft-linking-rebaseline.mjs`
  + `linking:rebaseline` + audit/events vocabulary/runbook/3 e2e (explicit confirm, owner/admin
  role, flags off, schema check, active-session refusal, lock 7337/timeouts, single tx, ACCESS
  EXCLUSIVE, deletes stepups→attempts→links, audit+event, idempotent, no API); P2 evidence
  corrections (`leak-scan-corrections.json`, backend inspect gap/follow-up runtime inspect,
  `internal=false`/iptables, scan limits); Aether post-review redacted raw ephemeral test
  secrets in `env/runtime-inspect.json`, `env/runtime-network.txt`, `scripts/lib.sh` and
  corrected report numeric drift. Remaining P1-3 (owner/pre-release): browser CHIPS harness,
  approved Microsoft app/account/App-ID/real opt-in end-to-end, production Compose/TLS/egress/
  header audit, live Google verifier, CI green, explicit owner enable approval. Item 12 stays
  `IMPLEMENTED` flag-off; Gate C closure/`VERIFIED` remains **BLOCKED**; no production restore
  verified/no enablement.
- **Item 13 design adopted (2026-12-26, design only, implementation pending):** Daedalus design
  `plans/minepanel-phase3-item13-offline-player-uuid-linking-design-20261226.md`; Argus review
  `workspaces/argus/minepanel-item13-design-review-20261226.md` REVISE (0 P0/1 P1/7 P2) then
  re-review `workspaces/argus/minepanel-item13-design-rereview-20261226.md` **ADOPT 0 P0/0 P1**
  (P1-1 resolved Option (b): live auth state, no persisted credential snapshot/plaintext secret;
  password change cascades revoked-refresh intents; retained session proves current password; all
  seven P2s resolved). Scope: offline link is a self-asserted server-local claim — not
  Microsoft/Java profile proof, MinePanel identity or permission grant; explicit confirmation/
  re-auth, conflict/rename handling, audited removal, restore quarantine, additive schema/grants/
  audit/events, mock-only PG16 acceptance, flags default false, no PWA/mobile/mod/commercial.
  P2 implementation notes: explicit flipped-proof-kind error mapping (`403 StepUpRequired` vs
  `409 LinkChanged`) and access-expiry re-prepare race test. Adoption authorizes flag-off backend
  slice only; no enablement/merge/push/production exposure; no owner decision blocks flag-off.
  Matrix item 13 stays `SPECIFIED` (no code/VERIFIED claim).
- **Item 13 implemented and merged flag-off (2026-12-26):** branch
  `feat/item13-offline-uuid-linking` HEAD `71069e7` (single commit, base `4826a99`, 38 files,
  +12,253/−19), merged master `4b62c7e`; Argus review
  `workspaces/argus/minepanel-item13-offline-uuid-linking-review-20261226.md` **PASS / READY
  TO MERGE flag-off**, 0 P0/0 P1/4 P2; Heph report
  `workspaces/hephaestus/minepanel-item13-offline-uuid-linking-20261226.md`. Delivered:
  migration `0036` two additive tables (link + intents, cascading user/refresh/non-null server
  FKs, exact-case/fold/UUID constraints), least-privilege runtime grants, flag parser/snapshot
  with server allowlist max 32, master-off uniform no-store 404 ingress, origin/CORS/CSRF/
  preflight/HEAD/caps/budgets, eligibility (VANILLA 1.21.1 online_mode=false RUNNING|STOPPED),
  self-service GET/prepare/confirm, live step-up Option (b) with password/Google nonce/TOTP,
  P2-R1 error mapping and P2-R2 expiry race, atomic rename rollback, unlink/redaction/audit/
  events with permitted metadata only, coarse probe counters, caps 32/128/prune/cleanup,
  Swagger/capability additive merge, break-glass/erasure runbooks, docs. Verification
  reported: lint/build/contracts OK; 129 suites/1568 unit (6 new offline suites/29); full e2e
  41 passed/1 skipped/555 tests (retry after pre-existing telemetry cursor flake and trimmed
  fixture update), offline e2e 16/16, migration 12/12, roles/telemetry rerun; PG16 cleaned;
  worktree clean. Flags remain false; no real provider/external calls; no production
  enablement. Argus P2s: Swagger GET 403/401 doc mismatch; source budget consumed before Origin
  check; 503 mapping breadth; TOTP-supplied-after-disable 400. Matrix item 13 is
  **IMPLEMENTED flag-off**, not VERIFIED/OPERATIONAL/CLOSED. Remaining gates: independent full
  run/PG17, real Vanilla fixture, Caddy rehearsal, break-glass/erasure/rollback/quarantine
  drills, Pi metrics, CI-on-merge, explicit owner enable approval.
- **Item 14 design adopted (2026-12-26, design only, implementation pending):** Daedalus design
  rev 2 `plans/minepanel-phase3-item14-plugin-mod-management-design-20261226.md`; Argus review
  `workspaces/argus/minepanel-item14-design-review-20261226.md` REVISE (0 P0/4 P1/5 P2) then
  re-review `workspaces/argus/minepanel-item14-design-rereview-20261226.md` **ADOPT 0 P0/0 P1/5
  P2** (all P1/P2 resolved: host custody records/operator runbook, catalog rotation/approval
  recheck at dispatch, D-8 FinishedAt backup evidence fail-closed without schema change, FK/
  de-enrollment audited lifecycle preserving history, host-global worker/24-per-day single-
  instance pilot ceilings keyed for later tenant scoping, Gate B 7–10 days). Scope: backend
  1.0 ADMIN-only management of operator-approved SHA-256-pinned local JARs on explicitly
  enrolled stopped Paper/Fabric servers (pinned Minecraft/loader/JVM/image platform tuples;
  no automatic stop/start/reload/dependency/update/marketplace egress; no client/PWA/mod-code
  work, no new service/commercial capability). Additive schema/grants/audit/events, durable
  rollback/restore quarantine, reciprocal fences/crash recovery, mock-only PG16 acceptance +
  measured Pi capacity, flags default false, Gates A–D. Five non-blocking P2 residuals:
  installation-ID env source, 256-row cap refusal, Gate B estimate basis, "retain" 32 KiB
  wording, exact attestation/FinishedAt fields. No fundamental owner decision; adoption
  authorizes flag-off backend implementation only, no enablement/merge/push/production
  exposure. Matrix item 14 initially stayed `SPECIFIED` (no code/VERIFIED claim).
- **Item 14 Gate A merged flag-off (2026-12-27):** branch `feat/item14-extensions-a` HEAD
  `f23d943` (base `40d93d4`, 52 files) merged master `970e985`; Argus independent review
  **PASS/READY TO MERGE** (0 P0/0 P1/4 P2; no security/design blocker). Delivered flag-off proof
  seam: `EXTENSIONS_ENABLED`/`_WRITES_ENABLED` false, `writesEnabled` requires
  `EXTENSIONS_WRITE_PATH_INSTALLED` (false in Gate A), 4 additive tables + journal 38/0037 with
  least-privilege grants and privilege assertions, bodyless pre-parser 404 ingress over aliases/
  case/encoding/HEAD/OPTIONS, bounded GET (24 items/releases, 18,688 B budget, 32 KiB cap,
  revision binding, ADMIN-only visibility, operation lookup), reciprocal fences across lifecycle/
  backup/restore/file/RCON, D-8/readiness proof and Rust `verify_pair_dirfd`, `docs/extensions.md`,
  `docs/deployment.md`, `docs/access-control.md`. Evidence: unit 134 suites/1,592 tests; focused
  PG16 e2e + full e2e 44 suites/572 pass (1 skip); readiness JSON preserved 2026-12-26. Four
  non-blocking P2s carried to Gate B: in-tx 503 e2e coverage, enrolled-active restart stops then
  503, file-enrollment retire fence, tombstone binding/TOCTOU. Gates B–D pending (write path/
  worker/prestart verifier, real helper/Docker/Pi evidence, enable gates); no enablement, no
  SPEC/roadmap.json edit, all flags false; Item 14 stays `IMPLEMENTED` flag-off, not VERIFIED.
- **Item 14 Gate B merged flag-off (2026-12-28):** branch `feat/item14-extensions-b`
  (23 commits from `09c7068`, 104 files, +70,767 lines) merged `--no-ff` on master `9c88060`;
  post-merge CI fixes `4580cb6` (portable `nlink` widening cast for the x86_64 clippy gate) and
  `78abaa6` (bind-mount fixture capability probe + best-effort CI user-namespace relaxation);
  CI run `52183853318` green on every job including `trusted-lifecycle` and `publish`
  (arm64/amd64/manifest). Delivered flag-off: Rust helper custody store/journal/intake/verify/
  publish/rollback (dirfd-confined, `renameat2`+fsync, sealed off-tree store, typed receipts, no
  fallback) and narrow `verify-pair`; D-8 dispatch-time receipt bound to server/enrollment/op/pair
  with 250 ms freshness; transitions with verified checkpoint (update/remove/rollback); real
  prestart verifier wired into enrolled start/restart/restore; operations admission/state
  machine/worker/durable drain/watchdog with the documented ceilings (4 enrolled / 24 slots /
  16 active / 32 MiB JAR / 256 loader entries / 24 ops per rolling PG day); operator
  `extensions-maintenance` (enroll/rebaseline/retire/tombstone/drain) and `extensions-worker`
  CLIs with systemd runbook; migrations 0038–0041; 5 new e2e suites; docs. Evidence: unit 147
  suites/1,750 tests; Rust 129 lib + 45 integration (including a real-binary store-lock
  coexistence fixture and the ported bind-mount fixture, which ran verified on the GitHub
  runner); PG16 and PG17 e2e 9 suites/122 tests each; full Pi pre-push tier green (50 e2e
  suites). Reviews: Argus initial **APPROVE WITH FIXES** 0 P0/2 P1/4 P2 (reviewed `c381c3a0`,
  P1s enable-gate blockers only, fail closed) and focused recheck **PASS WITH P2** 0 P0/0 P1,
  all findings closed at `d125157`; the reviewer ran the same model family as the writer, so the
  review is session-independent only and the enable-gate package needs an independent-model
  review. Flags remain `false` (`SERVER_EXTENSIONS_ENABLED`, `SERVER_EXTENSIONS_WRITES_ENABLED`,
  `EXTENSIONS_WRITE_PATH_INSTALLED`); no enablement, no deploy. Remaining before `VERIFIED`:
  real-Docker/Pi helper container fixtures (custody intake bind mount, custody publish,
  inspector, real prestart scan, D-8 verify-pair), host filesystem probes for the design §4
  disk/inode floors (not implemented, not claimed), controlled integration Gate C on pinned
  helper/Paper/Fabric tuples with real Docker and PG16, then Gate D operational/activation with
  explicit owner approval. Item 14 stays `IMPLEMENTED` flag-off, not `VERIFIED`; `roadmap.json`
  unchanged.
- **Committed backend outside Phase 3:** API keys, outbound webhooks, external integrations and
  system-event consumers (§7.1) are committed backend scope; complete them or obtain an explicit
  owner scope change before the backend-complete audit.
- **Cross-cutting:** Elysia-parity black-box contracts are incomplete; the independent comprehensive
  backend audit has not run; owner retention/read-audit/online-mode decisions remain open.

---

## 6. Conditional — post-feature-completion tracks

Neither track is current work, and neither is a completion blocker. Both are `future` in
`roadmap.json` and none of their items has a normative design today.

### 6.1 Backend 2.0 — Elysia 2 (phase `backend-2`)

A parity-first port from NestJS to Elysia 2 after the Nest baseline is frozen. It is **not** current
preparation work and no Elysia code exists in the repository.

Every start gate is required:

1. The intended Nest backend feature set is complete.
2. Deferred functionality is explicitly documented.
3. SPEC, roadmap and supporting docs are synchronized.
4. Stable API and error contracts exist — satisfied (SPEC §12).
5. Trusted real-Docker lifecycle coverage exists — satisfied (SPEC §14.2).
6. Framework-neutral black-box HTTP and WebSocket conformance coverage exists.
   This baseline grows incrementally with each closed backend feature, reusing existing behavioural
   tests; it is not a separate large-scale testing or refactoring initiative.
7. The final Nest baseline is tagged and frozen.
8. Elysia 2 is stable enough for the required deployment.
9. The required Elysia ecosystem works reliably on the selected Bun runtime.

**Migration rule — parity first.** The port preserves routes, HTTP statuses, response bodies, error
codes, cookies, auth/session semantics, CORS/CSRF behaviour, database schema and migrations, Docker
lifecycle semantics, container labels and WebSocket protocol semantics. `protocolVersion` MUST NOT
change because the framework changed. Performance, image size, startup time and ergonomics are
secondary to black-box compatibility and operational correctness.

### 6.2 MCP Server / Agent Interface (phase `mcp-server`)

| Item | Objective | Dependencies | Acceptance condition | Status |
|------|-----------|--------------|----------------------|--------|
| MCP boundary adapter | Thin, client-agnostic MCP server over the application/domain layer for agent clients | Phase 6.1 (Elysia 2) complete | MCP capabilities are composed from the same application services as the HTTP API — no direct Docker, filesystem or database access | Conditional |
| Scoped MCP auth | Authorization for agents, including per-server restrictions | Existing authorization boundary | Every MCP operation passes MinePanel authorization; read / control / destructive capabilities are separable | Conditional |
| Capability surface | Server state, logs, metrics, players, backups, node resources, lifecycle and console operations | Phase 3 core operations; decision D-8 for anything touching server data | Each capability exists as an application service first and is exposed, not reimplemented | Conditional |
| Structured diagnostics | Higher-level composed tools such as `diagnose_server` and `safe_restart` | Capability surface above | Tools compose existing services and add no privileged path | Conditional |
| Audit attribution | Agent-triggered mutations are attributable | Phase 2A audit log | Every agent-triggered mutation carries its originating principal | Conditional |
| Client compatibility | Generic MCP clients, with Hermes as an example integration | MCP boundary adapter | A generic MCP client can connect without MinePanel-specific client code | Conditional |

Binding constraints for this track are recorded in `SPEC.md` §17.6: MCP is a boundary adapter over the
application/domain layer, never direct Docker, filesystem or database access; it MUST NOT become a new
privileged path; and it may start only after the Elysia 2 port. **MCP is not implemented** — no MCP
server, endpoint or transport exists in the repository today, and this section is not evidence that
it does.

---

## 7. Later

### 7.1 Committed, unscheduled

| Item | Track | Notes |
|------|-------|-------|
| API keys | Backend phase `2b` | Consumer of the system-event model |
| Outbound webhooks | Backend phase `2b` | Consumer of the system-event model |
| External integrations | Backend phase `2b` | Must not gate core management |
| System-event consumers | Backend phase `2b` | Internal consumers of Phase 2A events |
| Dashboard operations surface | `minepanel-pwa` phase `3` | Console, backups, file manager, player/plugin management, notifications — tracks the backend Phase 3 API |

### 7.2 Optional identity follow-ons (phase `identity-future`)

GitHub OAuth, invitation/alternate registration modes, and magic-link authentication (only when SMTP
is deliberately enabled) are optional. Microsoft Minecraft linking and offline UUID linking are
deferred until player-management consumers and identity ownership rules — provider, verification,
unlinking and offline-mode semantics — are defined.

Columns `users.githubId`, `users.minecraftUUID`, `users.minecraftName` and `users.minecraftVerified`
exist in the schema but no code path writes them: their presence is not evidence of an implemented
linking flow (SPEC §6.1).

### 7.3 Exploratory — not committed scope

`Velocity networking` and `Geyser/Bedrock support` remain exploratory ideas under discussion. No
phase number, design, dependency or deadline is assigned, and none is a completion blocker. Server
templates/creation presets, plugin/mod discovery and marketplace, declarative plugin integrations and
the mobile/player surface are longer-term product direction recorded in §7.4; recording direction is
not implementation authorization. SPEC §3 previously labelled the mobile/player surface "Phase 6";
no such phase exists in `roadmap.json` and the label is withdrawn.

**B-COMPAT-1 — hosted-browser expansion — conditional.** It starts only if product requirements move
beyond the supported hosted-browser contract (public HTTPS PWA, secure context, CHIPS partitioned
cookies, Web Locks). Any future browser-based OAuth authorization-code flow MUST use PKCE and receive
a fresh security/design review against then-current guidance. PKCE is not implemented, is not a
Stable-v1 gap, and is advertised as unsupported by `GET /api/info` (SPEC §8.5).

### 7.4 Long-term product direction — owner decision 2026-12-23 (not current implementation scope)

The owner confirmed MinePanel's product positioning and long-term identity:
**self-hosted Minecraft server management for admins and players — one panel, two perspectives**.
Administrators manage their servers and infrastructure; players access their server-specific
statistics, activity and future features. MinePanel remains self-hosted, open source, multi-backend
and independent of any required cloud service. This is a lightweight, extensible Minecraft management
platform for administrators, moderators and players across multiple native clients; always distinguish
implemented backend capabilities from currently available client features. The main website redesign is
owned and handled separately by ChatGPT and does not alter backend priorities or this sequence. The
binding architectural compatibility constraints and security rules are normative in `SPEC.md` §21; this
section records their roadmap placement and boundary:

* **Sequence:** complete the committed NestJS backend → independent comprehensive backend audit →
  resolve blockers and establish a verified baseline → port to Elysia 2 when a suitable stable release
  exists → verify behavioral parity, security, reliability and performance → PWA → mobile app →
  Minecraft client mod → coordinated public launch. No implementation resources are allocated to PWA,
  mobile or client mod during the current backend phase. The final 1.0 release scope is explicitly
  confirmed by the owner; these long-term objectives are not mandatory 1.0 blockers.
* **Server templates and provisioning:** versioned community/private templates describing provider,
  Minecraft version, config, resources, plugins/mods, preset config and supported environment fields;
  reuse existing server creation, resource admission, filesystem, authorization and plugin boundaries;
  do not assume every deployment needs a manually supplied IP.
* **Plugin and mod marketplace:** discovery, search, provider/version compatibility, dependencies,
  install/remove/update, configuration, safe artifact/config handling and backup/recovery integration.
  Do not prematurely commit to one marketplace or distribution service; respect artifact integrity,
  licensing, redistribution and upstream API terms.
* **Declarative plugin integrations and builder:** a versioned, client-independent manifest format
  (community and private) describing fields, validation, UI semantics, conditional visibility,
  semantic operations, permissions, confirmations, reload/restart and error/unavailable states; a
  visual builder emits the same canonical format and execution model. Not every plugin is
  integrable without a separately reviewed adapter.
* **Cross-client declarative schemas and player-facing experience:** PWA, mobile and Minecraft client
  mod consume the same backend capabilities and declarative UI schemas using native rendering;
  schemas stay independent of React/HTML/CSS/mobile/Minecraft. Player-facing capabilities preserve
  separate MinePanel identities, Minecraft identities, server access, administrative permissions,
  native Minecraft privileges and plugin permissions; plugin capabilities may be exposed to
  authorized ADMIN/MOD/USER audiences only with explicit authorization.
* **Commercial managed-hosting compatibility (owner update 2026-12-26):** MinePanel remains fully
  self-hosted and open-source, while the owner intends eventually to offer commercial Minecraft
  server hosting with MinePanel integrated as the management platform. Current and future
  architectural decisions must remain compatible with commercial managed hosting, multi-tenancy and
  strong customer isolation, distributed infrastructure/multi-node management, automated
  provisioning and lifecycle management, resource quotas/limits/capacity management, future
  billing/subscription integrations, centralized observability/auditing/operational controls and
  secure reliable notification delivery. Do not implement these commercial capabilities
  prematurely; preserve extensibility without unnecessary abstractions or delaying v1.0. Normative:
  `SPEC.md` §21.8; architecture: `ARCHITECTURE.md` §14.
* **Discipline:** direction is an architectural compatibility constraint, not authorization to build
  a universal manifest engine, marketplace, template system, builder or client renderer now. Build
  concrete, secure, verified domain capabilities first; coordinate design with the owning agents when
  reaching these items; distinguish implemented, committed-incomplete, newly recorded direction,
  deferred and unresolved owner decisions; escalate material obstruction rather than silently
  downgrading committed scope.

---

## 8. Engineering backlog tracked outside the roadmap

Accepted internal improvements with no product commitment and no milestone gate. Contracts and
status markers for the implemented behaviour they touch live in SPEC §4, §8.9, §13.1 and §15.

| ID | Item | Status |
|----|------|--------|
| B-P2-4 | Document/restrict inter-container traffic on the managed Minecraft bridge; per-server networks remain proposed | Documented (restriction proposed) |
| B-P2-5 | Run the backend container as a non-root user with `group_add` for the Docker group instead of `user: root` | Done |
| B-P2-6 | Version-string consistency (`package.json` `1.0.0`, `PANEL_VERSION` default `1.0`, Swagger fallback `N/A`) and backend container hardening (`cap_drop: [ALL]`, `read_only: true`, `tmpfs: /tmp`) | Done |
| B-P2-8 | `system.stats.usedRamMb` combines Docker `info.MemTotal` with the backend's `os.freemem()`; a runtime whose `/proc/meminfo` is cgroup-scoped rather than host-wide would skew the derived value. Display telemetry only — never an admission or authorization input | Open |
| B-P2-10 | Replace manual production preflight with a declarative config schema (`ConfigService` has none) | Done |
| B-P3-3 | Swagger UI at `/docs` is public in current builds | Done |
| B-P3-4 | A MOD with a global `SERVER_LIFECYCLE` grant still gets 404 on a `PRIVATE` server without an approved access row | Open |
| B-P3-5 | The 2FA failure lockout is in-process memory and is lost on restart (accepted: single-instance) | Accepted |
| B-P3-10 | License reconciliation (D-11 adopted: MIT) across `package.json`, SPEC, README and PWA metadata | Adopted |
| D-6 | Primary WebSocket auth path (cookie handshake vs one-time ticket) | Adopted (2026-12-18); Slice 1 implemented behind `SERVER_CONSOLE_STREAM_ENABLED=false`, unit + mocked-Docker PG e2e green, real-Docker trusted smoke green 2026-12-19 |
| D-8 | Write architecture for data-tree mutations (sidecar vs read-write mount vs per-operation exec) | Adopted (2026-12-18); Slice 1 backups implemented behind the flag, trusted backup smoke green (run `50490451820`, helper digest `sha256:30f9f0b5…`); Slice 2 increment A landed (`4452533`, CI `50504973185`), B landed (`e8a7408`, real-Docker download smoke green in `50531624038`), C landed (`7bb2a5d`, CI `50546936408`), D landed (`a40c2d7`, CI `50555276972`), E landed (`a475326`, CI `50639832723`; full backend real-Docker boot/rollback fixture remains the restore enable gate); operator probes pending; owner decisions 2026-12-18: local backups with configurable quota, refuse at full, no auto-prune unless enabled in a future release, off-host/encryption deferred (storage boundary stays extensible to S3-compatible targets), standard extensible protected-file set, ADMIN-only pilot, MOD `FILE_MANAGER` deferred |

---

## 9. Documentation maintenance

| Document | Update when |
|----------|-------------|
| [`SPEC.md`](./SPEC.md) | Observable product behaviour, contracts or invariants change |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | System structure, component boundaries or data flows change |
| `ROADMAP.md` (this file) | Planned work changes state, scope, dependencies or gates |
| [`roadmap.json`](./roadmap.json) | Progress items change — same commit as this file |
| [`DEVELOPMENT.md`](./DEVELOPMENT.md) | Developer workflow, tooling, environment or validation gates change |
| `docs/*.md` | The domain they describe changes; keep them consistent with SPEC and ARCHITECTURE |
