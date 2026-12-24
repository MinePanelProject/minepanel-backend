# Player Management Item 11 B2.2 — premerge evidence (Stages 1–7c + full 3×3 gate)

Status: premerge branch evidence; full 3×3 Pi capacity gate PASS reviewed by Argus
(`workspaces/argus/minepanel-item11-B2.2-full-gate-review-20261224.md`, READY TO
MERGE flag-off); not yet merged or pushed. Base `09d0573`; Stage 1 `67fbae4`;
Stage 2 `b2c412a`; Stage 3 `a2c0b5e`; Stage 5 fix `e758077`; Stage 7a docs
`8b517b6`; Stage 7c docs `c369c28`; full-gate run `20261224T191256Z-f20246` on
Pi. Both flags remain default `false` (`SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
`SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`). No public enablement claim;
Pi capacity gate PASSed under owner decision `af0f6ea`; merge/push and final
canonical docs reconciliation remain pending.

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

## Stage 7c — Argus Stage 7a blockers + clean prolonged verification (local branch only)

Date 2026-12-24. Argus advisory
`workspaces/argus/minepanel-item11-B2.2-stage7a-advisory-20261224.md` addressed
in driver/preload outside the repo (`rpi-torino:~/minepanel-work/fixtures/b2.2-capacity-gate/`).
Final hashes: `b22-capacity-gate.mjs` SHA-256
`23607a6f6c12ae4e94b68b28409cc00074ab58307223f5bc08241db79d6ef79d`;
`supervisor-preload.cjs` SHA-256
`0a3b61d2e0716cd70a67293b80cea1bbe875f4023d03d28c45a1d15e2fa76f95`.
Workspace copies in `workspaces/hephaestus/item11-b2.2-stage7c/`. Candidate code
HEAD `8b517b6fdf1a074523c1e947d0366776b7e8bb54`; no repo source change; only
this docs file committed on the branch (no push, no merge, no enablement).

### Driver/preload changes (Argus blockers)

1. Both off/on arms boot the SAME canary dist: off arm flag `SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
   on arm `true`; both spawn `canaryDir/dist/src/main.js` with `PM_DIST_ROOT=canaryDir/dist`.
   Per-arm dist tree SHA-256 (runtime files, excluding non-runtime tsc `.tsbuildinfo`)
   computed before/after each arm and must equal the canary build hash; off still
   returns bodyless 404, on 200. Normal worktree build is comparison only and is
   never booted; its dist differs from canary only in
   `src/player-management/evidence/sealed-enrollment.generated.js` and `.js.map`
   (624 files each) proving no other normal-vs-canary build difference.
2. Strict GC evidence: preload emits `gc_done` with actual `hasGc`, `rounds`,
   `roundTimestamps`, `startedAt`, `finishedAt`, `gapMs`; driver requires
   `hasGc===true && rounds===2` with two round timestamps >=4 s apart per invoke
   (warm-up-end and arm-end) and fails otherwise. On-arm disclosure recorded:
   quiescence probe is a real player online read (200) immediately before SIGUSR2;
   its allocations are included in before-GC RSS (off-arm probe is 404).
   Operational memory envelope is labeled an invented host envelope (host MemTotal
   minus 1024 MiB game allocation), not a container/cgroup budget; raw 64 MiB delta
   exceedance is computed and visible (not hardcoded false); the 64 MiB gate limit
   applies to the GC-stabilized steady-state metric.
3. Busy 409 sub-typing lane-aware: trace records lane x busy subtype cross-tab
   (`deniedBusyByLane`) and `playerReadKind`; `playerRead` safe busy
   (`same_target_slot`/`pending_admission_cap`) is matched per arm and category to
   player 409s (`player_online` = `roster.list`, `player_whitelist` = `whitelist.list`);
   console/telemetry `same_target_slot` never masks missing playerRead trace;
   all-lane safe total is informational only and not compared to player 409s;
   any `fenceObserved!==null` fails unconditionally (`fenceObservedCount`).
4. Slow-reply windows require an observed overlapping/contended request, not just
   `applied>0`: after the first request enters `DockerService.executePlayerRead`
   (detected via trace `docker_execute_read_start`, slot held and admission tx
   committed), a second same-target player read is fired mid-delay so it contends
   on the held slot; request-level overlap/contention plus trace interval overlap
   with a denied `admission_reserve` are required per on-arm slow window. Off-arm
   (flag false) player endpoints return 404 before PlayerReadService/DockerService,
   so off-arm slow windows are explicitly recorded as not applicable (expected 404).
   Fault injection label/scope retained: synthetic delay at executePlayerRead
   return via `PM_SLOW_REPLY_MS` + SIGUSR1, not a real Minecraft slow reply, no
   upstream RCON slow-reply/deadline/drain coverage claimed.
5. Child-env-only temporary enablement proof recorded before/after arms: worktree
   HEAD/status/diff clean and unchanged, tracked compose/env-example hashes
   unchanged, no worktree/fixture `.env`, driver process flag env off/unset, all
   arm backend children exited; temporary flags never written to host/.env and
   restored on child exit. Also quiescence wait now keys off last sample request
   completion +62 s so the shared 60 s host budget/Nest throttle is clean before
   the probe.
6. Prolonged `--mode prolonged`: preload samples `process.memoryUsage()`
   (heapUsed/heapTotal/external/arrayBuffers/rss) at 1 s and `bun:jsc.heapStats()`
   at 5 s, observation only, no forced GC; driver performs cycle-based analysis
   from inferred GC drops (heapUsed >=0.5 MiB, VmRSS >=5 MiB), excludes GC events
   in the last 60 s (sample-end GC), computes cycles >=4 with post-GC trough minima
   and cycle peaks, trough/peak slopes, monotonic trough-rise and unbounded-peaks
   block rules, request-count-normalized slopes (MiB per 1000 requests), explicit
   request counts/rates, and auth check (child-env `JWT_EXPIRES_IN=2h`; 401 count
   in sample and last 120 s, invalid counts, quiescence probe). Modal blockers fail
   the run visibly; prolonged never claims a gate pass.

### Smoke `20261224T182541Z-e692a3` (shortened timings, never gate pass)

Command: `bun b22-capacity-gate.mjs --mode smoke --sample-seconds 20 --warmup-seconds 0 --gc-wait-seconds 2 --gc-sample-seconds 5 --gc-sample-interval-seconds 1 --slow-reply-ms 400`.
Duration 582.4 s, exit 0, blockers []. Assertions verified:
- Same canary dist both arms tree SHA-256
  `32db5a6fa795231840a1f94fef68151ef527de31694a3af87e6677fc694baa92` (624 files,
  unchanged during each arm); off flag false, on flag true; off probe 404, on probe
  200; build comparison only generated enrollment module differs.
- Strict GC evidence both arms/invokes: `hasGc=true`, `rounds=2`, gap ~5.05 s,
  timestamps recorded; warm-up-end and arm-end evidence present.
- Busy lane-aware: on arm playerRead `same_target_slot=6` matched per category
  (`player_online` roster.list 4/4, `player_whitelist` whitelist.list 2/2), console
  `same_target_slot=1` informational only, `fenceObservedTotal=0`;
  `busySubtypeCoverage.exceeded=false`, `busySubtypeLaneCrossTab.exceeded=false`.
- Slow overlap: on-arm window 5 overlapping contended pairs and 6 trace overlaps
  (5 playerRead same_target_slot, 1 console same_target_slot);
  `slowReplyOverlap.exceeded=false`; off-arm window recorded N/A (expected 404).
- Config/worktree proof equal true; all arm backends exited; all arms same canary
  dist; no b22cap containers/networks/volumes; ports 25565/25575 free; data/backups
  roots and helper token removed.
- `failedThresholds=[coreApiP95, perCoreCpuDelta, rssLeakGuard]` in this shortened
  smoke only (warmup 0, sample 20 s, GC wait 2 s/sample 5 s); smoke is never a gate
  pass claim. Evidence copied to workspace `smoke-summary-stage7c.json`,
  `smoke-report-stage7c.json`, `smoke-stage7c-20261224b.log`.

### Clean prolonged `20261224T183627Z-096aa0` (1200 s, no forced GC, 2 h auth TTL)

Command: `bun b22-capacity-gate.mjs --mode prolonged --sample-seconds 1200 --warmup-seconds 61`.
Duration 1627.5 s, exit 0, blockers [], `gatePassClaimed=false`; child env
`JWT_EXPIRES_IN=2h` (7200 s) covers warmup 61 s + sample 1200 s. Evidence copied
to `workspaces/hephaestus/item11-b2.2-stage7c/run-20261224T183627Z-096aa0/`.
- Auth/tail check clean: sample statuses 200=325, 409=17, 429=76, 401=0; last 120 s
  30 requests (200=23, 409=1, 429=6), 401=0; playerInvalid=0, coreInvalid=0;
  quiescence probe 200 valid; `authClean=true`.
- Memstats: 1197 sample-window 1 s records; `explicitBunGcMarkerCount=0`;
  heapUsed min/mean/max 88.55/136.91/205.40 MiB (slope +0.270 MiB/min),
  heapTotal 35.76/38.05/43.77 MiB, external 51.41/114.23/174.96 MiB,
  arrayBuffers 16.01/18.91/27.76 MiB; 21 inferred heapUsed GC drops.
- Requests: 418 total in sample, 20.9/min (player 304 total: 211 200, 76 429,
  17 409; core 114 total: 114 200; 15.2 player/min, 5.7 core/min).
- Raw RSS 5 s series: min/mean/max 215.32/255.22/309.52 MiB; half-growth +6.94 MiB;
  linear slope +0.475 MiB/min.
- HeapUsed cycles (1 s): 19 cycles; troughs
  [92.38,110.38,141.9,141.35,101.62,102.74,107,102.93,101.5,106.23,99.79,99.05,124.97,131.55,108.68,98.05,98.37,145.28,142.07] MiB;
  peaks [122.48,205.4,170.28,169.85,128.08,137.44,129.45,133.56,132.82,134.19,132.56,165.49,160.83,162.7,133.35,134.27,186.98,181.53,174.24] MiB;
  trough slope +0.904 MiB/min (43.2536 MiB/1000 requests), peak slope +0.896
  MiB/min, trough last-first +49.69 MiB (non-monotonic), peak last-first +51.76 MiB;
  monotonicTroughRise=false, unboundedPeaks=false; 2 sample-end GC events excluded
  at t=1151.5 s and 1193.6 s.
- VmRSS cycles (1 s): 20 cycles; troughs
  [270.98,266.46,256.06,224.62,226.4,229.89,226.77,238.02,226.6,231.1,226.95,224.49,253.74,257.81,243.66,233.76,225.61,225.09,271.09,270.57] MiB;
  peaks [290.28,287.19,256.06,243.62,251.54,246.46,248.88,249.93,250.44,251.23,249.63,277.26,279.63,279.63,243.66,250.89,250.59,295.88,298.83,291.72] MiB;
  trough slope +0.575 MiB/min (27.512 MiB/1000 requests), peak slope +1.587
  MiB/min, trough last-first -0.41 MiB, peak last-first +1.44 MiB;
  monotonicTroughRise=false, unboundedPeaks=false; 2 sample-end GC events excluded
  at t=1151.3 s and 1194.4 s.
- Driver conclusion: "No progressive growth suspected over prolonged
  no-forced-GC load: 19 heapUsed cycles / 20 VmRSS cycles (>=4); post-GC trough
  slope 0.904 MiB/min heapUsed and 0.575 MiB/min VmRSS, normalized
  43.2536/27.512 MiB per 1000 requests; no monotonic trough rise, no unbounded
  peaks, sample-end GC excluded, auth clean (no 401 tail). Diagnostic only, not a
  gate pass."
- Honest caveat: heapUsed trough slope 0.904 MiB/min is below but near the 1.0
  MiB/min block rule and trough last-first is +49.69 MiB (non-monotonic, spread
  92.38-145.28 MiB); RSS trough slope is +0.575 MiB/min with last-first -0.41 MiB.
  Treat as diagnostic clean-but-review-required, not a leak clearance or gate pass.
- Cleanup: `remainingRunContainers=0`, `remainingRunNetworks=0`,
  `remainingRunVolumes=0`, ports 25565/25575 free, data/backups/tmp roots removed,
  helper token removed, no harness/stale fixture processes left; worktree clean
  at `8b517b6` before the docs commit.

### Full 3×3 capacity gate `20261224T191256Z-f20246` (PASSed, flag-off)

Executed on `rpi-torino` with driver `b22-capacity-gate.mjs` SHA-256
`23607a6f6c12ae4e94b68b28409cc00074ab58307223f5bc08241db79d6ef79d` and preload
`supervisor-preload.cjs` SHA-256 `0a3b61d2e0716cd70a67293b80cea1bbe875f4023d03d28c45a1d15e2fa76f95`,
`--mode full --samples 3 --sample-seconds 600 --warmup-seconds 61 --allow-other-head`
(HEAD `c369c28388ad0ba39a0e6ae77c6924dfd7086739`, docs-only commit over code
`e758077`/`8b517b6`; `--allow-other-head` used because the driver pins code HEAD
`8b517b6`). Run duration 5221.5 s, six arms off/on pair-alternating, exit 0,
`blockers=[]`. Evidence workspace copy:
`workspaces/hephaestus/b2.2-capacity-gate-20261224-stage7c-full/`; Pi original
`~/minepanel-work/fixtures/b2.2-capacity-gate/runs/20261224T191256Z-f20246/evidence/`.

- All six arms booted the same canary dist (tree SHA-256 `5a7cdf35cc6ba0edcbdc2d4c9eb5673994c2a1a847fa79ec35d0e0e6c9bc2a03`,
  unchanged during/after each arm); normal-vs-canary differs only in generated
  `sealed-enrollment.generated.js(.map)`; off flag false/404, on flag true/200.
- Core API p95: off median 52.756 ms, on median 55.121 ms, +4.48% (<10%). Per-core
  CPU max delta +3.29 pp (<10 pp).
- Owner-decision GC-stabilized steady-state RSS: off medians
  [193.32, 205.88, 196.80], on [190.77, 200.84, 190.50] MiB; mean delta −4.63 MiB,
  max arm delta −5.04 MiB (<64). All 12 forced-GC invokes recorded
  `hasGc=true, rounds=2`, gaps 5.04–5.08 s with timestamps.
- Raw RSS: on mean 229.76 vs off 216.30 MiB = +13.46 MiB mean; on peak 268.41 vs
  off peak 267.41 MiB = +1.0 MiB peak (<64, raw visible; `maxDeltaMiB:1` is
  max(on peak)−max(off peak), P2 naming only). Operational envelope 6794.61 MiB.
- WAL write delta −13236 B; unexpected status/validation failures 0; contention
  workload failures 0; unsafe starts/holds/drains 0; fenceObserved 0; busy
  lane×subtype cross-tab and coverage pass; slow-reply overlap pass (on-arm
  windows; off N/A 404); quiescence failures 0; auth 11/11.
- §5 contention/coverage: six window types seen, missing []/holes []; per arm 154
  player requests (52 online, 102 whitelist); totals console 180, telemetry 120,
  lifecycle stop/start 60, backup 12, slow-reply applied 29. P2: summary's
  `maxListRequests/onePrincipalRequests/twoPrincipalsRequests` counters are
  hardcoded zero although actual category counts prove the windows ran.
- Auxiliary `rssLeakGuard` (warm-up-end post-GC vs arm-end steady median, 16 MiB)
  flagged only off arms: off-2 +26.47 MiB, off-3 +16.25 MiB; off-1 +13.18 and all
  on arms passed. Off arms are 404-only, never execute `PlayerReadService`, raw
  means are lower than on arms, and the guard compares a single warm-up sample
  against a 30 s median (asymmetric by construction). Argus verified this is a
  harness false positive, not a B2.2 leak; binding GC steady delta is −4.63 MiB
  and clean prolonged `096aa0` showed flat RSS (trough last−first −0.41 MiB). No
  full-gate rerun required; optional future driver hardening symmetric guard +
  derived counters.
- Cleanup: remaining run containers/networks/volumes 0, ports 25565/25575 free,
  data/backups roots and helper token removed, worktree/config hashes unchanged,
  host flags unset before/after, all arm backends exited. Pre-existing Pi
  containers listed in `hostAfterCleanup` (`fb2-pg`, `files-e2e-pg`, `pt-e2e-pg`,
  `minepanel-e-e2e-pg`, `minepanel-c-e2e-pg`, patchdeck services) are unrelated
  and predate this run.

### Argus full-gate review

`workspaces/argus/minepanel-item11-B2.2-full-gate-review-20261224.md` —
**PASS / READY TO MERGE** flag-off under owner decision `af0f6ea` and design §5;
all numbers independently recomputed; `rssLeakGuard` off-arm failures documented
as auxiliary harness asymmetry; no 3×3 rerun required; no blocking issue before
merge/push; flags remain default false and no enablement. P2 notes only (raw
`maxDelta` naming, hardcoded zero contention counters, incomplete pre-final
`report.partial.json`).

### Pending

Aether merge/push of `feat/player-management-b2.2` and canonical docs
reconciliation (`SPEC.md`, `ROADMAP.md`, `roadmap.json`); B1 Phase 1 deployment
gate for enabled console/telemetry, public read-route enablement (flags remain
off), memory-limit-enforced future capture and C/D writes remain open; no
enablement.
