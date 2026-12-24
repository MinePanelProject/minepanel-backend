# Player Management Item 11 B2.2 — premerge evidence (Stage 1 + Stage 2)

Status: premerge branch evidence only; not merged, not pushed, not enabled.
Base `09d0573`; Stage 1 `67fbae4`; Stage 2 commit SHA is recorded in the handoff.
Both flags remain default `false` (`SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
`SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`). No public enablement claim; no
Pi capacity gate, whitelist grant inventory, Argus review, full PG16/17 e2e run or
merge has been performed in this pass.

## Contract (current implementation, B2.2)

Backend-only, dedicated `/api/servers/:id/player-management` subtree. No body,
query, paging, raw commands, writes, status, journal or mutation routes.

| Method/path | Policy | Success body |
|---|---|---|
| `GET /api/servers/:id/player-management/online` (`roster.list`) | Visible target; ADMIN or MOD with global/exact `SERVER_PLAYER_ROSTER_READ`. | Bounded `{count,maxPlayers,players:[{name}],observedAt}`. |
| `GET /api/servers/:id/player-management/whitelist` (`whitelist.list`) | **ADMIN-only** in this increment. | Bounded `{players:[{name}],observedAt}`. |

- Ingress runs before body parsing/auth/DB/Docker. Off/invalid flag: uniform bodyless
  `Cache-Control: no-store` 404 for the protected subtree. Exact raw lower-case canonical
  path only; encoded slash/backslash/malformed escapes/case/dot/repeated/trailing aliases,
  HEAD/unsupported methods, bodies/non-zero framing, override headers and invalid
  preflight are bodyless 404 without parser/guards/filter/DB/Docker. Bad plain ID/query/
  body/override/framing on an exact GET shape is fixed ingress 400; disallowed GET Origin
  is fixed ingress 403; valid preflight is 204 with exact route CORS/Vary and no guards.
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

## Verification actually run (Pi, disposable PG16/PG17, flags off on host)

All commands ran in `rpi-torino:~/minepanel-work/worktrees/player-management-b2.2`
with the Pi toolchain (`bun 1.3.14`, Node 22.20.0), disposable migrated PostgreSQL 16 and
17 containers on loopback, and CI e2e env (`JWT_SECRET`/`ENCRYPTION_KEY`/`CORS_ORIGIN`
`http://localhost:3000`/`REQUIRE_ADMIN_APPROVAL=false`/`PANEL_VERSION=1.0.0`,
`DATABASE_URL=postgresql://unused:unused@127.0.0.1:1/ambient_sentinel`).

- `bun run typecheck` — PASS (exit 0).
- `bun run lint:ci` — PASS (exit 0; typecheck + oxlint + biome + sealed gate; only
  existing warnings/infos in unrelated scripts/files).
- `bun run build` — PASS (exit 0; postbuild rewrote 0/208; sealed hashes match).
- `bun run check:sealed-enrollment` — PASS (`source c16300ce...e96ed`, `dist
  8b20b493...f67c`, normal gate satisfied, empty/frozen).
- `bun run check:deployment` — PASS (`deployment/release contract ok`).
- `bun run test:ci` — PASS: **112 suites / 1468 tests** (includes new
  `player-read-budget.spec.ts`, controller/filter/ingress/evidence units).
- Focused e2e on **PG16** and **PG17**:
  `bunx jest --config ./test/jest-e2e.json --runInBand test/player-management.e2e-spec.ts
  test/player-management-read.e2e-spec.ts test/target-fence-reservation.e2e-spec.ts
  test/lane-admission-wiring.e2e-spec.ts test/app.e2e-spec.ts
  test/server-authorization.e2e-spec.ts`
  — PASS **6 suites / 154 tests** on PG16 and **6 suites / 154 tests** on PG17.
  `player-management.e2e-spec.ts` covers 17 tests: shared both-handler/principal 6th
  vs 7th (boundary/refill), host 12th vs 13th and dimension independence, hidden/
  absent/visible-forbidden charge before 404/403, unauth/invalid/preflight/off no
  charge, JWT/throttler precedence, Caddy-facing CORS/Retry-After envelope and
  disconnect with zero admission/service/Docker work.
- Real-Caddy collision harness (opt-in) on **PG16** and **PG17**:
  `PLAYER_MANAGEMENT_CADDY_E2E=1 bunx jest --config ./test/jest-e2e.json --runInBand
  test/player-management-caddy.e2e-spec.ts`
  — PASS **9 tests** on each PG version using disposable `caddy:2-alpine` (local image
  ID `sha256:003a9780...636f0`) in host-network mode with a minimal `reverse_proxy`
  Caddyfile against the real Nest ingress/module/guards/filter boot. Observed:
  malformed percent escape `%E0%A4%A` is rejected by Caddy's HTTP parser with 400 for
  all methods before the app (zero app work); all other aliases/escapes/raw backslash/
  dot paths/HEAD/methods/framing/override/Origin/OPTIONS rows are never admitted and do
  zero parser/auth/SQL/Docker work on reject; valid preflight 204, 400/403 precedence,
  JWT 401/403 precedence, throttler 429 with `Retry-After: 60`, service 404/409/403
  normalization and neighbor/`/api/info` routes all hold. Containers and temp files were
  removed; the pulled Caddy image and disposable PG containers/env files were removed
  after the run.

Not run in this pass (pending verification/review): full PG16 and PG17
`bun run test:e2e --runInBand` (verification pass after Argus review), real producer/
canary or Pi capacity measurement (three 10-minute arms, p95/RSS/WAL/start-age gates),
`mod_permissions` whitelist inventory/disposition, Argus independent review, and
Aether merge/push. No B2.1 approved evidence, migrations, journal, writes or live
services were changed; Stage 2 is committed only on the local worktree branch, with no
push, merge or flag enablement.
