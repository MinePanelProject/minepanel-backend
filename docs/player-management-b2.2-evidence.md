# Player Management Item 11 B2.2 — premerge evidence (Stage 1 + Stage 2 + Stage 3)

Status: premerge branch evidence only; not merged, not pushed, not enabled.
Base `09d0573`; Stage 1 `67fbae4`; Stage 2 `b2c412a`; Stage 3 commit recorded in the handoff.
Stage 5 Argus P1 policy-age/proof-order fix: see the Stage 5 section below and the handoff.
Both flags remain default `false` (`SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
`SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`). No public enablement claim; Pi capacity
gate, whitelist grant inventory, real producer/canary run, Argus re-review and merge
remain pending.

## Contract (current implementation, B2.2)

Backend-only, dedicated `/api/servers/:id/player-management` subtree. No body,
query, paging, raw commands, writes, status, journal or mutation routes.

| Method/path | Policy | Success body |
|---|---|---|
| `GET /api/servers/:id/player-management/online` (`roster.list`) | Visible target; ADMIN or MOD with global/exact `SERVER_PLAYER_ROSTER_READ`. | Bounded `{count,maxPlayers,players:[{name}],observedAt}`. |
| `GET /api/servers/:id/player-management/whitelist` (`whitelist.list`) | **ADMIN-only** in this increment. | Bounded `{players:[{name}],observedAt}`. |

- Ingress runs before auth/DB/Docker and is installed ahead of Nest's global body
  parser, but the parser remains installed. Off/invalid flag: uniform bodyless
  `Cache-Control: no-store` 404 for the protected subtree. Exact raw lower-case canonical
  path only; encoded slash/backslash/malformed escapes/case/dot/repeated/trailing aliases,
  HEAD/unsupported methods, bodies/non-zero framing, override headers and invalid
  preflight are bodyless 404 without reaching parser/guards/filter/DB/Docker. Admitted
  GETs are zero-body framed, so the parser receives no bytes (it is not removed). Bad
  plain ID/query/body/override/framing on an exact GET shape is fixed ingress 400;
  disallowed GET Origin is fixed ingress 403; valid preflight is 204 with exact route
  CORS/Vary and no guards. Ingress 400 responses intentionally have no route CORS
  (wrong-shape/pre-guard 400); canonical route CORS is emitted only on recognized GETs
  and allowed-origin errors (including guard/filter errors).
- Allowed GET CORS bypasses only the shared broad policy for this subtree, sets
  `Cache-Control: no-store`, credentials/Origin/Vary and exposes `Retry-After` +
  `X-Request-Id`; same-origin/no-Origin callers still work. Global CORS/CSRF/filters
  are unchanged for neighbors. Errors are fixed `{statusCode,error,message}` envelopes
  normalized by the controller-scoped `PlayerReadHttpFilter`; hidden/absent are 404 and
  no raw error/name/command detail is emitted. Static 503 covers unexpected handler
  failures; 503/504/409 mappings remain as in Stage 1.
- Global guard order stays `JwtAuthGuard -> RolesGuard -> PermissionsGuard ->
  ThrottlerGuard`; the management budget is charged in the controller after guards and
  before `PlayerReadService`, so JWT/auth denials and throttler 429s never charge budget
  and never reach the service. Existing global IP throttle (10/min/IP per handler) and
  B1 `playerRead` single-slot/aggregate/lane receipt rules are unchanged.
- Whitelist stays ADMIN-only. Existing `WHITELIST_MANAGEMENT` grants confer neither
  access nor visibility; no grant is modified. Inventory/disposition remains pending.
- Production sealed enrollment remains empty: on a flag-on build eligible calls return
  fixed `409 PlayerCapabilityUnsupported / Player read profile unsupported` with zero
  live proof or Docker exec.

### Shared read budget (provisional tunables)

- 6 charged attempts/min per authenticated principal (`req.user.id`) and 12/min per
  client host/IP (`req.ip` via existing `trust proxy = 1` Caddy boundary), shared across
  both GET handlers; never keyed by target UUID.
- Monotone 60 s fixed windows anchored at a bucket's first charge; both maps bounded at
  1,024 buckets, pruned only after clean expiry, fail closed to the next provable clean
  window when full (no active eviction/early refill). No durable/daily quota, polling,
  caching, retry, second slot map or target disclosure.
- Charge occurs after well-formed ingress + guards and before any service DB/proof
  lookup, so hidden/absent/visible-forbidden targets consume. Off/invalid flags,
  preflight, invalid ingress shapes, missing/invalid cookies and guard-rejected
  accounts do not charge.
- Exhaustion returns fixed `429 RATE_LIMITED / Too many requests` with no-store,
  applicable route CORS and genuine-time `Retry-After` seconds; no service/DB/proof/
  Docker call. B1 capacity holds remain 429 without a reliable `Retry-After`.
- Tunables live in `src/player-management/player-read-budget.ts` and must be re-reviewed
  with Pi capacity measurement.

## Stage 5 — Argus P1 policy-age / proof-order fix (local branch only)

Argus advisory `workspaces/argus/minepanel-item11-B2.2-policy-age-advisory-20261224.md`
ruled the previous order a genuine P1 deviation from B2 design §2.3 line 55, boundary (a)
line 61 and §5 line 151: there was no proof after reserve and before `ExecCreate`, and the
fresh pre-start proof ran after `confirmBeforeStart` inside the final 250 ms policy-age
window. The Pi capacity smoke hit `stale_authorization` once in 12 normal reads with
`policyAgeMs 316.926 > 250` (confirm ACK + ~255 ms proof + final inspect).

Implemented Argus option C with the existing three proofs (no fourth inspect):

- Under-ticket proof: the previously pre-reserve live proof is relocated after reserve and
  post-reserve enrollment validation, before `executePlayerRead`/`ExecCreate`. It runs the
  fresh proof plus binding, approved-evidence and enrollment checks; any failure or expiry
  calls `cancelUnused` on the ticket with zero `ExecCreate`/`ExecStart`/Docker execution.
  Policy query, sealed enrollment capture and cheap candidate selection stay before reserve.
- Pre-start proof first: `beforeStart` now runs the fresh pre-start proof and
  binding/approved-evidence/enrollment checks, then `confirmBeforeStart` policy/commit,
  then post-confirm enrollment validation and `handoff`. The Docker last runtime inspect
  and synchronous `assertStartAllowed` still gate `exec.start`. Policy age now excludes
  the pre-start proof and includes only the confirm ACK and final runtime inspect; the
  observed trace implies ~102 ms.
- The post-reply proof, release checks, receipts, unknown-outcome hold, clock latch and
  expiry behavior are unchanged. The 250 ms limit was not tuned and no proof was skipped,
  faked or synthesized.
- Expected smoke-blocker outcome: resolved (pre-start proof latency is outside the policy
  window); the full Pi capacity gate has not been re-run and remains pending for Aether
  after re-review. No ROADMAP/SPEC/roadmap.json change and no capacity-pass claim.

### Stage 5 verification (Pi, disposable PG16/PG17, cleaned)

- `bun run typecheck` — PASS (exit 0).
- `bun run lint:ci` — PASS (exit 0; typecheck + oxlint + biome + sealed gate).
- `bun run build` — PASS (exit 0; postbuild rewrote 0/208; sealed hashes match).
- `bun run check:sealed-enrollment` — PASS (`source c16300ce...e96ed`, `dist 8b20b493...f67c`).
- `bun run check:deployment` — PASS (`deployment/release contract ok`).
- `bun run test:ci` — PASS: **112 suites / 1468 tests** (includes the updated
  `player-read.service.spec.ts`: under-ticket proof order, reserve+`cancelUnused` and zero
  Docker on first-proof failure/expiry, pre-start drift before confirm/handoff, stalled
  under-ticket/pre-start proofs).
- Focused **PG16** and **PG17**:
  `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config ./test/jest-e2e.json --runInBand
  test/player-management.e2e-spec.ts test/player-management-read.e2e-spec.ts
  test/player-management-caddy.e2e-spec.ts` — PASS **3 suites / 44 tests** on each PG
  version, against disposable migrated `postgres:16-alpine`/`postgres:17-alpine`
  containers on 127.0.0.1:15443/15444. Includes the real-admission e2e regression where
  the pre-start proof advances the monotonic clock by 251 ms before confirm and
  `assertStartAllowed` passes with no `stale_authorization`, and exact pre-exec.start-gate
  expiry with zero starts. Both containers were stopped/removed after the runs; no temp
  env or artifacts left. The ~60-minute capacity full gate was intentionally not run.

## Verification actually run (Stage 3 merge evidence, Pi, disposable PG16/PG17, flags off on host)

All commands ran in `rpi-torino:~/minepanel-work/worktrees/player-management-b2.2`
with the Pi toolchain (`bun 1.3.14`, Node 22.20.0), disposable migrated PostgreSQL 16 and
17 containers on loopback, and CI e2e env (`JWT_SECRET`/`ENCRYPTION_KEY`/`CORS_ORIGIN`
`http://localhost:3000`/`REQUIRE_ADMIN_APPROVAL=false`/`PANEL_VERSION=1.0.0`,
sentinel `DATABASE_URL`, loopback `TEST_DATABASE_URL`). Full/focused e2e runs set
`PLAYER_MANAGEMENT_CADDY_E2E=1`.

- `bun run typecheck` — PASS (exit 0).
- `bun run lint:ci` — PASS (exit 0; typecheck + oxlint + biome + sealed gate; 38
  pre-existing infos in unrelated scripts/files, no errors).
- `bun run build` — PASS (exit 0; postbuild rewrote 0/208; sealed hashes match).
- `bun run check:sealed-enrollment` — PASS (`source c16300ce...e96ed`, `dist
  8b20b493...f67c`, normal gate satisfied, empty/frozen).
- `bun run check:deployment` — PASS (`deployment/release contract ok`).
- `bun run test:ci` — PASS: **112 suites / 1468 tests**.
- New wiring e2e `test/player-management-wiring.e2e-spec.ts` — PASS **7 tests** on
  PG16 and PG17: real `AppModule.forRoot` + main-order ingress/guards/filters +
  `setupSwagger(app, configService, snapshot)` with explicit off/on boot snapshots
  (no global env mutation) against a real migrated PG fixture. Off: dedicated
  path bodyless no-store 404, `/api/info` false/false, Swagger omits family. On:
  `/api/info` true/false, fixed 401 unauthenticated on both GETs behind real
  guards, fixed 409 `PlayerCapabilityUnsupported` on the authenticated normal build
  with zero live proof/Docker/admission work, Swagger only the two GET paths. No
  production wiring fix was needed.
- Full **PG16**: `PLAYER_MANAGEMENT_CADDY_E2E=1 bun run test:e2e --runInBand`
  — PASS **35 suites / 486 tests**, 0 failures (includes Caddy 9 tests and wiring 7
  tests; no skipped suites).
- Full **PG17**: `PLAYER_MANAGEMENT_CADDY_E2E=1 bun run test:e2e --runInBand`
  — PASS **35 suites / 486 tests**, 0 failures.
- Focused **PG17**:
  `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config ./test/jest-e2e.json --runInBand
  test/player-management.e2e-spec.ts test/player-management-read.e2e-spec.ts
  test/target-fence-reservation.e2e-spec.ts test/lane-admission-wiring.e2e-spec.ts
  test/player-management-wiring.e2e-spec.ts test/player-management-caddy.e2e-spec.ts`
  — PASS **6 suites / 136 tests**, 0 failures.
  `player-management.e2e-spec.ts` covers 17 tests, including shared both-handler/
  principal 6th vs 7th (boundary/refill), host 12th vs 13th and dimension
  independence, hidden/absent/visible-forbidden charge before 404/403,
  unauth/invalid/preflight/off no charge, JWT/throttler precedence, Caddy-facing
  CORS/Retry-After envelope and disconnect: the request enters `PlayerReadService`
  and blocks on a DB lock, proving no response is written and zero admission
  proof/Docker work (service entry is not zero).
- Explicit opt-in Caddy gate command (run by full and focused checks above on
  PG16 and PG17): `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config
  ./test/jest-e2e.json --runInBand test/player-management-caddy.e2e-spec.ts`
  — PASS **9 tests** on each PG version using disposable `caddy:2-alpine` in
  host-network mode with a minimal `reverse_proxy` Caddyfile against the real Nest
  ingress/module/guards/filter boot. Observed: malformed percent escape `%E0%A4%A`
  is rejected by Caddy's HTTP parser with 400 for all methods before the app (zero
  app work); all other aliases/escapes/raw backslash/dot paths/HEAD/methods/framing/
  override/Origin/OPTIONS rows are never admitted and do zero parser/auth/SQL/Docker
  work on reject; valid preflight 204, 400/403 precedence, JWT 401/403 precedence,
  throttler 429 with `Retry-After: 60`, service 404/409/403 normalization and
  neighbor `/api/info` routes all hold. The Caddy harness removed its temp
  container/Caddyfile in `afterAll`. The disposable PG16/PG17 containers created for
  this pass (`pm-heph-pg16`, `pm-heph-pg17`, loopback-only on 127.0.0.1:15443/15444)
  remain for owner/Aether cleanup because Hermes tool policy blocked `docker stop`/
  `docker rm` in this pass; no env files were written.

Remaining gates (explicitly NOT satisfied): Pi capacity measurement (three 10-minute
arms, p95/RSS/WAL/start-age gates, including the re-run after the Stage 5 proof-order fix), `mod_permissions` whitelist inventory/disposition,
real producer/canary run with reviewed sealed enrollment, Argus re-review of Stage 3/Stage 5
fixes, and Aether merge/push plus ROADMAP/SPEC closure. The real-Caddy collision
matrix is opt-in (`describeIfCaddy` skips in plain `bun run test:e2e`), so it must be
run explicitly with `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config
./test/jest-e2e.json --runInBand test/player-management-caddy.e2e-spec.ts` (or
`PLAYER_MANAGEMENT_CADDY_E2E=1 bun run test:e2e --runInBand`) and is part of the
required gate set. No B2.1 approved evidence, migrations, journal, writes or live
services were changed; Stage 2/3 are committed only on the local worktree branch,
with no push, merge or flag enablement.

## Stage 7a — capacity-gate driver extension (owner decision `af0f6ea`, local branch only)

Owner decision master `af0f6ea` (`SPEC.md` §17.2.8, `ROADMAP.md` §5.1): premerge Pi
capacity gate uses the GC-stabilized steady-state RSS metric per Argus protocol
(same canary/build, 3 off + 3 on arms, 600 s samples, existing warm-up identical
both arms; after arm quiescence with no traffic, `Bun.gc(true)` twice 5 s apart,
wait 30 s, sample `VmRSS` every 5 s for 30 s; value = median steady-state RSS;
delta on minus off; 64 MiB limit unchanged). Raw sample-window min/mean/max and
before/after-GC RSS remain mandatory and visible, evaluated separately against
the documented container operational memory budget (nestjs compose service has
no cgroup limit; reference is Pi host MemTotal minus 1024 MiB game allocation);
raw exceedance is never hidden. Leak guard: post-GC RSS at warm-up end vs
arm-end median (16 MiB limit) plus raw first/second-half growth. Prolonged
no-forced-GC load verification is required and never a gate pass claim. All §5
contention arms run only on the isolated Pi canary with temporary enablement
(not B1 Phase 1 deployment-gate approval; original config restored; no host
enablement).

Driver/preload remain outside the repo at
`rpi-torino:~/minepanel-work/fixtures/b2.2-capacity-gate/` (schema
`minepanel.b2.2.pi-capacity-fixture.v2`). Changes: GC-stabilized steady-state
median + raw/before/after/leak fields; §5 contention arms (both endpoints, max
list 128, slow replies, one/two principals at aggregate cap, console +
telemetry + lifecycle/backup contention, identical core API/lifecycle baseline);
console/telemetry/filesystem flags enabled only in disposable canary child env
for contention arms; lifecycle/backup run on separate non-enrolled targets
(alpine lifecycle container; stopped private backup target via local fs-helper)
so the enrolled target is never invalidated; trace busy sub-typing
(`same_target_slot`, `pending_admission_cap`, `fence`, `lock_or_unknown`,
`other_install_denial`) with only same-target/pending-cap exclusions and
fence/lock failing; new `--mode prolonged` diagnostic with raw 5 s RSS series,
half-growth/slope and conservative conclusion. Slow replies use clearly labeled
harness fault-injection delay at `DockerService.executePlayerRead` return
(`PM_SLOW_REPLY_MS` + SIGUSR1), not a real Minecraft slow-reply condition.

Actual Stage 7a verification (candidate code `e758077`):
- Smoke `20261224T163314Z-22e181` (20 s sample, shortened smoke GC timing):
  exit 0, cleanup clean; auth 11/11; off raw 175.68 mean / GC steady 177.66 MiB,
  on raw 193.52 / GC steady 179.57 MiB (steady delta 1.91 MiB, leak deltas
  10.32/8.99 < 16); busy 5/5 traced `same_target_slot`; console 8, lifecycle
  stop/start 2/2, backup 2 (202), telemetry trace reservations 2, slow-reply
  applied 9; smoke `failedThresholds=[perCoreCpuDelta]` (smoke never gate pass).
- Prolonged `20261224T164424Z-806e14` (300 s, no forced GC): exit 0, cleanup
  clean; raw RSS 215.5–308.45 (mean 265.57) with GC sawtooth drops (~190/235/295 s)
  and late plateau 277.41 for ~40 s; half-growth 31.2 MiB, slope 11.222 MiB/min;
  conservative report conclusion "possible progressive growth" (diagnostic
  only, `gatePassClaimed=false`). Owner/Argus review needed.
- Not run: full 3x3 600 s gate (~80–90 min on rpi-torino). Still pending: full
  rerun with updated driver SHA, Argus review, Aether merge/push. No
  ROADMAP/SPEC/roadmap.json merge-status change; no B2.1 evidence change; flags
  remain default off and no host enablement.
