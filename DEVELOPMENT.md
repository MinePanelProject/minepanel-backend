# MinePanel Backend — Development Guide

How to work on this repository: environment, commands, local topology, validation gates, and the
cross-repository compatibility rules that constrain changes. This documents the **current** workflow
and is updated when the tooling or gates change.

Read first: [`SPEC.md`](./SPEC.md) for contracts and invariants, [`ARCHITECTURE.md`](./ARCHITECTURE.md)
for the current structure, [`ROADMAP.md`](./ROADMAP.md) before assuming future scope, and
[`AGENTS.md`](./AGENTS.md) for code style and red lines.

---

## 1. Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Bun | `>=1.3.14` (pinned by `packageManager`) | Package manager and production runtime |
| Node.js | 20+ | Development tooling only (`nest start`, Jest, drizzle-kit run under Bun or Node) |
| Docker Engine + Compose plugin | v2 (`docker compose`) | Local PostgreSQL, image builds, real-lifecycle smoke |
| PostgreSQL | 16 | Provided by `docker-compose.dev.yml`; e2e requires a loopback instance |

`bun install --frozen-lockfile` is the supported install; keep `bun.lock` synchronized when adding
dependencies.

---

## 2. Local setup

```bash
bun install
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d   # local PostgreSQL only
bun db:push                                      # sync schema (development)
bun run start:dev                                # nest --watch
```

The API listens on `http://localhost:3000` (global prefix `api`, except `/health`); Swagger UI is at
`http://localhost:3000/docs`.

Direct (non-Compose) execution reads configuration from `.env`. Production behaviour — preflight,
cookie attributes, boot migrations — differs from development; see §4.

### 2.1 Minimal development environment

`.env.example` documents every variable. For a working local API the essentials are:

* `DATABASE_URL` — the `docker-compose.dev.yml` default is
  `postgresql://minepanel:changeme@localhost:5432/minepanel`. Plain local development uses a single role and `drizzle.config.ts` falls back to `DATABASE_URL` when `MIGRATION_DATABASE_URL` is unset. Production Compose uses the split roles (`minepanel` break-glass superuser, `minepanel_owner` migrator, `minepanel_app` runtime); `MIGRATION_DATABASE_URL` and one-time `ADMIN_DATABASE_URL` are documented in `.env.example` and `docs/deployment.md`.
* `MIGRATION_DATABASE_URL` — optional for local dev; takes precedence over `DATABASE_URL` for `bun db:migrate`. If set in a local production-like run, boot migrations use it; otherwise production boot skips migrations and logs `Database migrations delegated to the migrate service`.
* `JWT_SECRET` — any string ≥ 32 characters.
* `JWT_EXPIRES_IN` — e.g. `15m`.
* `ENCRYPTION_KEY` — exactly 64 hex characters; generate with `openssl rand -hex 32`. Required for
  TOTP secret encryption.
* `CORS_ORIGIN` — the single exact frontend origin (e.g. `http://localhost:5173` for the PWA dev
  server). Wildcards and lists are not supported.
* `MC_DATA_PATH` / `MC_DATA_BIND_SOURCE` / `DOCKER_SOCKET` — required for real Docker operations.

`GOOGLE_CLIENT_ID` is optional; when unset the `googleOAuth` capability is `false` and Google sign-in
is unavailable. `SMTP_*` and `MICROSOFT_*` variables are reserved for future features and are not
read by any code path.

Full variable semantics, including which variables are consumed by the application versus declared
for Compose only, are in `SPEC.md` §13.2 and `.env.example`.

---

## 3. Commands

| Purpose | Command |
|---------|---------|
| Development server | `bun run start:dev` |
| Debug server | `bun run start:debug` |
| Build (Nest + alias rewrite) | `bun run build` |
| Run compiled output | `bun run start:prod` |
| Typecheck | `bun run typecheck` |
| Format + lint (mutates files) | `bun run format`, `bun run lint` |
| Read-only CI check | `bun run lint:ci` |
| Unit tests | `bun run test` |
| Unit tests, CI mode | `bun run test:ci` |
| e2e tests | `bun run test:e2e` |
| Generate a migration | `bun db:generate` |
| Apply migrations | `bun db:migrate` (`MIGRATION_DATABASE_URL ?? DATABASE_URL`) |
| Notifications maintenance (flags off) | `bun run notifications:maintenance` (`DATABASE_URL` required; reap/expire/cleanup only) |
| Push schema (development) | `bun db:push` |
| Drizzle Studio | `bun db:studio` |
| Package-script contract | `bun run check:scripts` |
| Deployment/release contract | `bun run check:deployment` |
| Install/check tracked pre-push hook | `bun run hooks:install` / `bun run hooks:check` (`node scripts/install-git-hooks.mjs --install\|--check`) |
| Compiled TOTP seam smoke | `bun run smoke:totp` |
| Script/teardown helper tests | `bun run test:scripts` |
| Real-Docker lifecycle smoke | `bun run docker:lifecycle` |

Never run `bun run lint` or `bun run format` in CI — they write to the working tree. CI uses
`bun run lint:ci`.

`bun run build` also runs `scripts/postbuild.mjs`, which rewrites compiled `src/...` import specifiers
for the dist-only runtime; a build that reports rewritten files is normal.

---

## 4. Production behaviour you must not forget locally

* `NODE_ENV=production` triggers `runProductionPreflight` in `src/main.ts`, which validates the
  consumed environment through the declarative Zod schema in `src/config/env-schema.ts` and fails
  startup with the generic `Missing required environment configuration` on missing/invalid required
  values (including `DATABASE_URL`, `JWT_SECRET` < 32 chars or the placeholder, empty
  `JWT_EXPIRES_IN`, non-64-hex `ENCRYPTION_KEY`, a `tcp://` or relative `DOCKER_SOCKET`, or a
  `CORS_ORIGIN` that is not a single absolute `https:`/loopback origin; MC ranges and image/network
  constraints are validated from the same schema).
* Production also runs the whole migration chain before the HTTP server listens, under advisory lock
  `7333`. A failing migration prevents the port from opening.
* Session cookies use `Secure; SameSite=None; Partitioned; Path=/` in production and
  `SameSite=Lax` without `Secure`/`Partitioned` in development.
* Docker daemon absence is **not** fatal: the process starts in degraded mode, `/health` returns 503,
  and Docker operations return 503.

---

## 5. Database work

* All tables, enums and inferred row types live in `src/db/schema.ts`. Do not declare a Drizzle table
  anywhere else.
* Schema change → `bun db:generate` produces a numbered SQL file plus journal metadata in `drizzle/`.
  Review the generated SQL; never hand-edit `drizzle/` SQL or the journal.
* Migrations are forward-only. `ALTER TYPE ... ADD VALUE` is safe only under the single-process
  invariant documented in `SPEC.md` §11.7.
* Production applies migrations through `runProductionMigrations`; the `migration` CI job applies the
  full chain to a fresh PostgreSQL 16 database.

---

## 6. Tests and validation

### 6.1 Unit tests

`bun run test` runs Jest over `src/**/*.spec.ts` with mocked `DRIZZLE` and `DOCKERODE` providers. Unit
suites must never connect to PostgreSQL or Docker, and must never read live secrets.

### 6.2 e2e tests

`bun run test:e2e` runs `test/**/*.e2e-spec.ts` against a **live loopback PostgreSQL** and a mocked
Docker boundary. It is guarded by `test/test-database.ts`:

* `TEST_DATABASE_URL` is required, must be a `postgres:` URL on a loopback host, and must not be the
  same target as `DATABASE_URL`.
* `NODE_ENV=production` refuses to run them at all.

Every suite runs against its **own database**, so suites cannot observe each other's rows or
environment mutations:

* `test/global-setup.cjs` sweeps leftovers from crashed runs, then creates and migrates one template
  database (`<base>__template`, full `drizzle/` chain through the production migrator) once per run.
* `test/environments/suite-db-environment.cjs` (Jest `testEnvironment`) clones the template per suite
  with `CREATE DATABASE <base>__suite_<hash> TEMPLATE <base>__template`, rewrites
  `TEST_DATABASE_URL` to that database and restores `DATABASE_URL` to its launch value. Teardown
  asserts the suite database exists, drops it `WITH (FORCE)` and asserts it is gone.
* `test/global-teardown.cjs` fails the run if any per-suite database survived, then drops the
  template database.
* Set `E2E_DB_ISOLATION_LOG=<path>` to append JSON lines for template/suite create and drop.
* `test/support/db-isolation.cjs` mirrors the `test-database.ts` contract (loopback only, never the
  `DATABASE_URL` target, never production) with the same error messages.

Suites still create/drop databases on that server, so point `TEST_DATABASE_URL` at a throwaway
instance; the user must be able to `CREATE DATABASE`. `test/database-roles.e2e-spec.ts` additionally
creates/drops cluster-global roles and blank databases, so the `TEST_DATABASE_URL` user must be a
superuser on that throwaway server; it provisions roles, runs migrations and applies grants itself,
and cleans roles/databases in `afterAll`. `src/db/roles.spec.ts` is a unit suite (no DB) for URL
parsing and validation.

Suite cleanup (`afterAll`) runs inside `try/finally` so `sql.end()` always runs, and removes fixture
rows in dependency order — `scheduler_runs` -> `scheduler_definitions` -> `servers` -> `users`
through `test/support/fixture-cleanup.ts#deleteFixtureRows` — which also deletes servers still owned
by the removed users (`servers.owner_id -> users.id` has no `ON DELETE cascade`), so a failed test
cannot turn cleanup into a foreign-key error, an open pool and a hung Jest run.

Suites that boot `SchedulerModule` for deterministic planner tests pass
`SchedulerModule.register(enabled, { autoStart: false })`; the planner's 2s background auto-tick
loop (production default `true`) would otherwise race the suite's manual
`SchedulerPlannerService.tick()` calls. `src/scheduler/scheduler-planner.bootstrap.spec.ts` covers
the seam, and the e2e suites still exercise `tick()` explicitly.

No e2e suite creates a real Minecraft container. Real Docker coverage lives in
`scripts/docker-lifecycle-smoke.mjs`, exercised by the release-gated `trusted-lifecycle` CI job.

### 6.3 Real-Docker lifecycle smoke

`bun run docker:lifecycle` requires a reachable Docker daemon, a live database, and an immutable
`MINECRAFT_IMAGE` (it refuses `:latest` and any reference without an `@sha256:` digest). It creates an
isolated temporary data root and a unique bridge network, drives create → readiness → graceful RCON
stop → delete, asserts the retained data directory, and cleans up. Teardown is bounded and logged per
phase (socket.io clients, Docker event watcher, database, backend child, managed container, network,
data root, event-loop drain); the backend child gets a bounded SIGTERM grace (default 25s, above the
20s RCON shutdown drain) and is escalated to SIGKILL only as a fallback, the helper settles on
process exit, destroys stdio so an inherited pipe cannot hold the parent, keeps a no-op error
listener for late errors and escalates SIGKILL in its `finally` if the child is still alive, and
`LIFECYCLE_TEARDOWN_TIMEOUT_MS` (default 90000) fails the run non-zero with the stalled phase and
active resource summary instead of hanging. The smoke asserts the backend exit is graceful:
`escalated=false`, `exitCode=0`, `signal=null`; a SIGKILL escalation or non-zero exit fails the run.
The backend closes its Socket.IO engine and force-closes HTTP connections before `httpServer.close`
(avoiding the Bun 1.3.14 close-callback hang) and bounds `app.close()` in the shutdown coordinator;
`bun run test:scripts` includes a Bun-runtime SIGTERM regression covering zero, keep-alive and
WebSocket clients. The success line is emitted only after cleanup completes.

### 6.4 What to run before claiming completion

| Change | Minimum validation |
|--------|--------------------|
| Documentation only | Link/path sanity; the contract scripts below if the touched files are validated by them |
| `src/**` behaviour | `bun run lint:ci`, `bun run test:ci`, `bun run build` |
| Database schema or migrations | Above + `bun db:migrate` on a fresh database + `bun run test:e2e` (including `database-roles` and `database-migration` suites against a throwaway superuser PostgreSQL) |
| Docker boundary, lifecycle, Compose, Dockerfile | Above + `bun run check:deployment` + `bun run docker:lifecycle` |
| `package.json` scripts | `bun run check:scripts` |
| Anything touching `README.md` or `docs/deployment.md` deployment claims | `bun run check:deployment` |
| Pre-push hook, installer or local-gates scripts | `bun run test:scripts` + `bun run check:scripts` + `bun run check:deployment` |
| CI workflow (`.github/workflows/ci.yml`) | `bun run check:deployment` + `bun run test:scripts` |

`check:scripts` and `check:deployment` assert that the documented workflow, image channels, Compose
flags and asset-download instructions still match the repository. Editing `README.md`,
`docs/deployment.md`, `docker-compose.yml`, `.env.example` or `.github/workflows/ci.yml` can break
them even when no application code changes.

CI does not filter documentation-only changes out of the workflow. The `changes` job classifies
every event into `backend`, `rust` (`fs-helper/**`), `ci` (`.github/**`, `.githooks/**`), `all` (unknown paths) and
`docs` (`README.md`, `SPEC.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `DEVELOPMENT.md`, `AGENTS.md`,
`roadmap.json`, `LICENSE`, `docs/**`, `.github/FUNDING.yml`, `.vscode/**`). A docs-only event runs
only `changes` and the fast `docs-contract` job (`check:scripts` + `check:deployment`, no install or
heavy jobs), so README/`docs/**`/Caddyfile contract inputs are still validated. Mixed
documentation+code changes set both `docs` and the code class (docs-contract plus the relevant code
gates). Tags, missing base/head commits and empty before/unknown revisions force `all=true`. Push
events to `master` or `v*` tags run the full gate set for any non-documentation class, while pull
requests skip unrelated expensive jobs (backend-only PRs skip Rust; `fs-helper`-only PRs run Rust
and the image job and skip backend test/migration/e2e/dockerfile-build). Trusted-lifecycle and
publish remain push-master/tag only, so untrusted PRs never receive the runner Docker socket.
PR-built image smokes (`image`, `dockerfile-build`) run on the default bridge network, reach the
runner-published PostgreSQL service via `host.docker.internal:host-gateway`, publish health only on
`127.0.0.1:3000` and never mount the Docker socket; only the trusted push-only `publish` smoke keeps
`--network host` alongside the daemon socket. `concurrency` cancels superseded pull-request runs
(`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`) while `master`/tag runs serialize,
so a newer push cannot cancel an in-flight `trusted-lifecycle` or `publish` run. `trusted-lifecycle`
waits only on the fast gates (`test`, `migration`), not on `e2e`/`image`; `publish` waits on every
required gate including `dockerfile-build`, `trusted-lifecycle`, `image` (with Trivy), `migration`,
`e2e`, `rust` and `test`, and only runs when all of them succeed. The push-only release path is
three stages. `publish` builds the amd64 release image, runs the migration and daemon-backed smokes
and is the only job with host networking and the runner Docker socket; it holds no registry write
permission and nothing is pushed to GHCR before it passes. `publish-images` then builds both images
natively in a matrix (`amd64` on `ubuntu-latest`, `arm64` on `ubuntu-24.04-arm`, no QEMU), pushes
each platform by digest (`push-by-digest=true`) with `provenance: mode=max` and `sbom: true`, and
uploads the digests as artifacts. `publish-manifest` verifies every source digest carries its
platform image plus attestation manifest, merges both platforms with
`docker buildx imagetools create` under the existing `metadata-action` tags, and re-checks that the
published `sha-<commit>` index has exactly one `linux/amd64` and one `linux/arm64` manifest, each
with an attestation. Buildx cache scopes are per platform: the single-platform `image` job owns
`backend-amd64` and `fs-helper-amd64`, each `publish-images` leg owns `backend-<platform>` and
`fs-helper-<platform>`, and `dockerfile-build` plus the `publish` smoke only read `backend-amd64`.
A single shared scope let the amd64-only jobs replace the cache index and drop the arm64 layers the
release build needed. If the `ubuntu-24.04-arm` runner label ever becomes unavailable, the
documented fallback is to restore `docker/setup-qemu-action` and one
`platforms: linux/amd64,linux/arm64` build-push step per image (scopes `backend-multiarch` and
`fs-helper-multiarch`, written only by that job and read in addition to the amd64 scopes): QEMU
emulation returns, but the manifest, attestation and smoke gates stay identical. Adding a new
canonical Markdown file at the repository root means adding it to the
`changes` classifier's documentation pattern; otherwise a documentation commit falls into the
conservative `all=true` full CI run.

### 6.5 Local pre-push gates, installer and cache

Tracked `.githooks/pre-push` is the entry point for local pre-push validation; `scripts/pre-push.mjs`
implements the checks and `scripts/install-git-hooks.mjs` installs a shared dispatcher.

```bash
node scripts/install-git-hooks.mjs --install   # or: bun run hooks:install
node scripts/install-git-hooks.mjs --check     # or: bun run hooks:check
```

* The installer writes `pre-push` into the repository's common hooks directory (shared by the main
  checkout and every linked worktree) and never changes git configuration (local, worktree or
  global). A pre-existing `core.hooksPath` is reported and left untouched; the installer fails
  clearly instead of silently bypassing hooks. The most recently preserved unmanaged `pre-push`
  hook is kept as the single chained `pre-push.pre-minepanel-legacy` hook (its stdin is replayed)
  and runs before the tracked hook. Older preserved hooks are archived as
  `pre-push.pre-minepanel-legacy-<hash>` and are never chained, so repeated installs cannot
  accumulate multiple old hooks. A preserved hook that is not executable (or a dangling symlink) is
  ignored with a warning instead of failing every push, and an existing `pre-push` symlink
  (including a dangling one) is preserved rather than silently overwritten.
* The dispatcher resolves the active worktree at push time and fails closed when that checkout or
  the outgoing commit tree lacks an executable `.githooks/pre-push` (old branches must merge or
  rebase onto `master`; there is no silent skip and no bypass environment variable). Never use
  `git push --no-verify` for this repository; it is policy, not a developer option.
* The hook validates the actual outgoing commits from the pre-push stdin ref lines, not `HEAD` or
  the working tree. Each tip commit is materialised in a temporary detached worktree, so a dirty
  checkout and a tip different from `HEAD` are supported. Malformed input, unresolvable objects,
  deletions mixed with updates, tags, new branches without a merge-base, unknown path classes and
  security-sensitive paths take the conservative full fallback.
* Documentation-only branch updates run only the docs contract checks (`check:scripts` and
  `check:deployment`) on the pushed tree; this fast path is never taken for pushes to `master`,
  which always run the full gate. Code pushes run the fast gate on a fresh worktree:
  `bun install --frozen-lockfile`, `check:scripts`, `check:deployment`, `test:scripts`, anti-slop
  rule tests, `lint:ci` and `build` in parallel, the sealed-enrollment dist gate, `smoke:totp`, and
  related unit tests (`jest --runInBand --findRelatedTests`; full unit suite when the base is
  unknown).
* The integration tier runs when backend, database, tooling, CI, Docker or Rust paths change. It
  starts an isolated local `postgres:16-alpine` container on a free loopback port (the image must
  already be present locally; the hook never pulls images or publishes), applies the migration
  chain to a fresh database, runs the `migrate-cli` role provisioning smoke with its isolation
  assertions, runs related e2e suites selected from the changed files (all suites for security,
  mixed, tag, unknown-base and `master` pushes, plus database migration/role suites for database
  changes), and runs `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and
  `cargo test --locked` when `fs-helper/**` changes. Trusted Docker lifecycle and stopped-server
  backup smokes run only on hosts where Docker reports memory-limit support. On hosts where Docker
  reports no memory-limit support (for example the Raspberry Pi with `cgroup_disable=memory`) the
  hook reports explicit `UNSUPPORTED` coverage instead of weakening the smoke assertion; CI
  `trusted-lifecycle` (or a memory-capable host) remains authoritative for those smokes.
* Successful tier results are cached under `${XDG_CACHE_HOME:-~/.cache}/minepanel-pre-push/` and
  keyed by immutable commit OID, tier, validation scope (changed paths/plan), hook/script hash,
  platform/architecture and Bun/Node/Docker/PostgreSQL-image/Rust versions. Entries are written
  atomically (temp file + rename), only after every required check in that tier succeeds; failures
  and unsupported Docker coverage are never recorded as passes. A per-repository lock serialises
  concurrent validations and recovers dead-PID locks; temporary worktrees, containers, volumes and
  data roots are always removed, including on failure.
* The hook has bounded per-command timeouts: a command that outlives its timeout is terminated with
  SIGTERM, then SIGKILL after a short grace, and the hook settles within a bounded stdio drain
  deadline even when an escaped grandchild keeps stdout/stderr open, so validation fails instead of
  hanging. It prints redacted failure tails (URL credentials and token-like values are redacted),
  never prints environment/secrets, never commits or pushes. `bun run test:scripts` covers the
  installer (idempotency, linked worktrees, subdirectories, single active legacy hook, archived and
  non-executable legacy hooks, dangling symlink, existing hooks path, missing tracked hook) and the
  hook (docs path, full fast gate, failure/no-cache, cache hits, classification fallbacks including
  docs-only `master` pushes, locks, redaction, timeout bound, stale-resource cleanup, dispatcher
  end-to-end).

### 6.6 Push batching and CI ownership

* Push coherent, independently verified increments. Do not push a series of small fixup commits
  while the same check is still running; batch local fixes and re-run the pre-push gates first.
* Before pushing `master`, check active CI for the repository (`gh run list` or the Actions page)
  and avoid starting another `master` push while a `trusted-lifecycle` or `publish` run is active.
  Workflow concurrency cancels superseded pull-request runs, but serialises `master`/tag runs so a
  newer push is queued; a third pending push can replace an earlier pending run, so keep pushes
  purposeful.
* Agents never fetch/push, merge, tag or rewrite history on their own: Aether owns merge and push
  for agent branches. Personal/other workflow changes are also pushed in batched, verified
  increments after reviewing active CI. Review agents stay read-only.

### 6.7 Gate harness (`scripts/gates.sh`)

`scripts/gates.sh` is the single-file gate harness (contract v3.3: bash entry plus an embedded
Python body) that runs one named gate and emits a JSON record. It complements the pre-push hook in
§6.5, which stays the local pre-push entry point.

```bash
bash scripts/gates.sh --mode selftest --json
bash scripts/gates.sh --mode <unit|rust|e2e> --dispatch-base <40-hex> --expect <40-hex> \
     --tier <light|standard|critical> --workdir <worktree> [--evidence-dir <dir>] [--inc <seg>] [--json]
bash scripts/gates.sh --mode witness --red <40-hex> --witness-side <red|green> --file <rel> \
     --expect-failure '<normalized literal>' [--expect <40-hex>]   # plus the base/tier/workdir flags
```

Modes:
* `selftest` — harness self-check; accepts only `--mode` and `--json` and prints the full row matrix.
* `unit`, `rust`, `e2e` — gate modes: each runs the command list, capability requirements and
  `json_report`/`spec_glob` settings of that mode in `pipeline.adapter.json` against a worktree whose
  tip is `--expect` and whose dispatch base is `--dispatch-base`.
* `witness` — red/green single-file proof; both sides execute the `--red` blob of `scripts/gates.sh`
  itself, with `--file`, `--expect-failure` and `--witness-side red|green`.
* `preflight` — chair-side stage: only the Aether-owned wrapper
  `/home/debian/hermes-workspace/scripts/pipeline/preflight-entry.sh` passes `--mode preflight` and
  `--dispatch-base` and runs the dispatch-base blob; calling `bash scripts/gates.sh --mode preflight`
  directly is refused with exit 70 `entry_not_dispatch_base`.

`pipeline.adapter.json` holds the two path lists the harness and hook share: `prepush_security_paths`
(the pre-push classifier's security-sensitive paths, `scripts/pre-push.mjs`) and `boundary_paths`
(the critical-review boundary for tier promotion; a change touching one is refused with exit 86
`tier_underclassified`). Evidence records go under `--evidence-dir`, else the adapter's `evidence_dir`
key if set, else `GATES_EVIDENCE_DIR`, else `~/.local/state/gates-evidence`; a root inside any worktree
of the repository is refused with exit 70 `evidence_root_in_checkout`, an existing record with 85
`evidence_exists`. `bash scripts/gates.sh --mode selftest --json` is the self-check; the PR workflow
`.github/workflows/pipeline-selftest.yml` runs it, prints sha256 pins of `scripts/gates.sh`,
`pipeline.adapter.json` and `scripts/gates-e2e.sh`, and uploads `gates-selftest.json` plus the pins.

---

## 7. Working across the MinePanel repositories

This repository defines the backend contract consumed by `minepanel-pwa` and referenced by
`minepanel-site`. Two rules keep the repositories consistent:

1. **Capability flags are the compatibility mechanism.** A client feature that depends on new backend
   behaviour must be advertised through `GET /api/info` as a boolean capability (see
   `ARCHITECTURE.md` §8). Clients branch on flags and never on version strings. Adding a flag is
   backward compatible; changing or removing a published flag requires a protocol version decision.
2. **Cross-repository facts must be updated together.** When you change a port, path, environment
   variable name, route, cookie attribute, capability flag, or roadmap item that another repository
   documents or consumes, update that repository in the same work session — in particular
   `minepanel-pwa` (`SPEC.md`, `README.md`, `src/api/types.ts`, `src/api/backend-client.ts`) and
   `minepanel-site` (`src/lib/data/endpoints.ts`, `static/llms.txt`, README).

Roadmap changes are always two files in one commit: [`ROADMAP.md`](./ROADMAP.md) for rationale and
[`roadmap.json`](./roadmap.json) for published progress. Never rename a `phases[].id`.

---

## 8. Documentation maintenance

| File | Update when |
|------|-------------|
| [`SPEC.md`](./SPEC.md) | Observable product behaviour, contracts, status markers or the decision register change |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Modules, boundaries, data flow, trust boundaries or storage model change |
| [`ROADMAP.md`](./ROADMAP.md) + [`roadmap.json`](./roadmap.json) | Planned work changes state, scope or gates |
| `DEVELOPMENT.md` (this file) | Tooling, commands, environment or validation gates change |
| `docs/deployment.md` | Deployment topology, variables, release channels or operator procedures change |
| `docs/servers.md`, `docs/realtime.md`, `docs/auth-architecture.md`, `docs/access-control.md` | The corresponding domain changes |
| [`AGENTS.md`](./AGENTS.md) | Repository conventions or red lines change |

Put durable detail in the canonical document that owns it and link to it from `README.md` instead of
duplicating it. Do not create a new Markdown file when an existing canonical document can hold the
content.
