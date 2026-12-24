# Player Management Item 11 B2.2 — premerge evidence (Stage 1 + Stage 2 + Stage 3)

Status: premerge branch evidence only; not merged, not pushed, not enabled.
Base `09d0573`; Stage 1 `67fbae4`; Stage 2 `b2c412a`; Stage 3 commit recorded in the handoff.
Both flags remain default `false` (`SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
`SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`). No public enablement claim; Pi capacity
gate, whitelist grant inventory, real producer/canary run, Argus Stage 3 recheck and merge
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
arms, p95/RSS/WAL/start-age gates), `mod_permissions` whitelist inventory/disposition,
real producer/canary run with reviewed sealed enrollment, Argus recheck of Stage 3
fixes, and Aether merge/push plus ROADMAP/SPEC closure. The real-Caddy collision
matrix is opt-in (`describeIfCaddy` skips in plain `bun run test:e2e`), so it must be
run explicitly with `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config
./test/jest-e2e.json --runInBand test/player-management-caddy.e2e-spec.ts` (or
`PLAYER_MANAGEMENT_CADDY_E2E=1 bun run test:e2e --runInBand`) and is part of the
required gate set. No B2.1 approved evidence, migrations, journal, writes or live
services were changed; Stage 2/3 are committed only on the local worktree branch,
with no push, merge or flag enablement.
