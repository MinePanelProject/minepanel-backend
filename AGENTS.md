# AGENTS.md — MinePanel Backend

## 1. Overview

MinePanel Backend is a self-hosted Minecraft server-management API. It is a NestJS 11 application written primarily in TypeScript 5 with PostgreSQL 16 through Drizzle ORM. The API authenticates users with JWT cookie sessions and TOTP, manages Docker-backed Minecraft server lifecycle and access control, publishes minimal host metrics through Socket.IO, and runs behind Caddy in the Compose deployment. Development uses the Nest CLI; production runs the compiled application with Bun.

### 1.1 Authoritative context — read before changing behaviour

| Question | File |
|----------|------|
| Which repository am I in, and what does it own? | [`ARCHITECTURE.md`](./ARCHITECTURE.md) §2 |
| What must the system do? Contracts, invariants, status markers | [`SPEC.md`](./SPEC.md) |
| How is it built today? Modules, flows, boundaries | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |
| What is planned, deferred or conditional? | [`ROADMAP.md`](./ROADMAP.md) |
| How do I build, test and validate? | [`DEVELOPMENT.md`](./DEVELOPMENT.md) |
| What must I not do? | §14 Red Lines in this file |

Rules that follow from that hierarchy:

- `SPEC.md` wins over any other repository document: it defines the **intended** contracts and invariants. Production code, migrations, tests and runtime configuration define what is **currently implemented**. Neither silently overwrites the other — when they disagree, investigate and classify the discrepancy per `SPEC.md` §1 (implementation defect, intentional contract change needing a spec update, stale spec, or unresolved); never rewrite the spec just because the code behaves differently, and never assume code is correct because it ships.
- Never document planned behaviour as implemented. Status markers (`[IMPLEMENTED]`, `[ACCEPTED]`,
  `[PROPOSED]`, `[CONTRADICTED]`, `[DECISION REQUIRED]`) are the mechanism; use them.
- Inspect the current code before changing behaviour, and read `ROADMAP.md` before assuming future
  scope. Tests are behavioural evidence; comments and README prose are not.
- Update the canonical document that owns a change in the same commit: contracts → `SPEC.md`,
  structure → `ARCHITECTURE.md`, planning → `ROADMAP.md` **and** `roadmap.json`, workflow →
  `DEVELOPMENT.md`. Do not create a new Markdown file when an existing canonical document can hold
  the content.
- `memory/` and `CLAUDE.md` are gitignored local scratch files, not project context. A stale
  `memory/MEMORY.md` describes a pre-Drizzle (Prisma-era) state and must not be treated as truth.

## 2. Repository Structure

```text
src/
  main.ts                    # bootstrap, production preflight, migrations, global Nest setup
  app.module.ts              # module composition and global guard ordering
  app.controller.ts          # public GET /health and GET /api/info only
  admin/                     # ADMIN user management and MOD permission grants
  auth/                      # sessions, JWT, TOTP, guards, auth DTOs
    guards/                  # JWT, roles, permissions, and pre-auth guards
    dto/                     # request DTOs and colocated specs
  common/                    # cross-feature decorators, guards, filters, utilities, logger
  db/                        # sole Drizzle provider, schema, and production migrations
  docker/                    # Dockerode boundary, constants, and managed-container guardrails
  gateway/                   # Socket.IO adapter, reservation, metrics, and events gateway
  servers/                   # lifecycle, resource admission, visibility, access workflows, DTOs
  setup/                     # first-admin status and setup flow
  users/                     # user lookup/update and public-user projection
scripts/
  postbuild.mjs              # rewrites compiled src/ aliases for the dist-only runtime
test/                        # e2e tests: live PostgreSQL, mocked Docker boundary
drizzle/                     # generated Drizzle migrations and metadata
docs/                        # deployment, auth, access-control, realtime, and server docs
  engineering/anti-slop.md   # governing anti-slop policy (§13)
.github/workflows/ci.yml     # test, migration, e2e, image, trusted-lifecycle, and publish jobs
SPEC.md                      # contract-level truth: behaviour, invariants, decisions
ARCHITECTURE.md              # how the current system is built
ROADMAP.md                   # planning state, dependencies, gates
DEVELOPMENT.md               # setup, commands, validation gates
roadmap.json                 # published machine-readable projection of ROADMAP.md
```

> **Repo-wide:** create an HTTP feature in `src/<feature>/` with module, controller, service, DTOs, and colocated specs; register it in `AppModule`. Keep controllers as request/response adapters and put business rules in services.

- Keep all Drizzle tables, enums, inferred row types, and schema relations in `src/db/schema.ts`; never split the schema.
- Put shared code only in `src/common/`; cross-feature imports use `src/<feature>/<file>`, never `../../` traversal.
- Colocate unit specs as `<subject>.spec.ts`. Keep e2e specs in `test/`.
- Keep root source code out of the repository root. Root files are configuration, deployment, setup wizards, scripts, and project documentation.
- Do not add generated artifacts under `src/`; `dist/` and `coverage/` stay ignored.

## 3. Commands and Workflows

```bash
# Dependencies
bun install
bun install --frozen-lockfile

# Local development
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d
bun db:push
bun run start:dev

# Build and production
bun run build                 # nest build, then scripts/postbuild.mjs
bun run start:prod

# Formatting and linting
bun run format                # mutates files
bun run lint                  # mutates files
bun run lint:ci               # read-only CI check

# Tests
bun run test
bun run test:ci
bun run test:e2e

# Database
bun db:generate
bun db:migrate
bun db:push
bun db:studio
```

Use `bun install --frozen-lockfile`, `bun run lint:ci`, `bun run build`, and `bun run test:ci` for the unit-test CI gate. Never run `bun run lint` in CI: it writes changes.

`bun run test:e2e` uses a live PostgreSQL instance and applies migrations, but mocks Docker. It does not create real Minecraft containers. Real daemon-backed coverage lives in `scripts/docker-lifecycle-smoke.mjs`, run by the release-gated `trusted-lifecycle` job (create → readiness → graceful RCON stop → delete → retained data) and by the trusted `publish` job's health-200 smoke. Never present mocked Docker coverage as a real container-lifecycle test.

## 4. Code Formatting

Formatter and import organizer: Biome 2.4 in `biome.json`. Generate formatter-compliant code directly; do not rely on a cleanup pass.

### TypeScript

```typescript
import { Controller, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SetupService } from './setup.service';

@ApiTags('setup')
@Controller('setup')
export class SetupController {
  constructor(private readonly setupService: SetupService) {}

  @Get('status')
  @HttpCode(HttpStatus.OK)
  async getStatus(): Promise<SetupStatus> {
    return this.setupService.getSetupState();
  }
}
```

- Indent with two spaces; never tabs.
- Keep lines within Biome's configured width of 100 characters.
- Leave one blank line after imports and between top-level declarations. Leave one blank line between class methods; class members begin immediately after the opening brace.
- Use K&R braces, semicolons, single-quoted strings, and trailing commas in multiline imports, arguments, objects, and arrays.
- Use spaces around binary operators and after commas. Do not put spaces inside parentheses, brackets, or braces.
- Place decorators directly above their target without blank lines between decorators. Separate decorated members from the preceding member with one blank line.
- Use implicit continuation inside delimiters; never use a TypeScript line-continuation backslash.
- Keep imports contiguous; Biome orders and organizes them.

```typescript
if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') {
  throw new Error('Missing required environment configuration');
}
```

### JavaScript (`scripts/`) [tentative]

`scripts/postbuild.mjs` is the only maintained JavaScript source. Follow its single-quote, semicolon, `const`, arrow-function, and `node:` import style when editing it. Do not generalize additional JavaScript conventions without more evidence.

```javascript
const relativeTo = (fromFile, target) => {
  const rel = toPosix(path.relative(path.dirname(fromFile), target));
  return rel.startsWith('.') ? rel : `./${rel}`;
};
```

### Bash setup wizards [tentative]

The Linux and macOS wizards use Bash with a portable shebang, strict mode, uppercase state variables, and boxed section banners.

```bash
#!/usr/bin/env bash
set -euo pipefail

# ── Step 1: Prerequisites ─────────────────────────────────────────────────────
step "1/3" "Checking prerequisites"
```

Use `docker compose`, never `docker-compose`. Do not source `.env`; parse only required values because it is untrusted input. `setup.ps1` is the only PowerShell source, so do not invent repository-wide PowerShell style rules.

## 5. Naming Conventions

### TypeScript

- Use `camelCase` for values and methods: `getSetupState`, `checkMemoryAdmission`, `completeTwoFactorLogin`.
- Use `PascalCase` for classes, DTOs, services, types, and errors: `ServersService`, `CreateServerDto`, `RconUnavailableError`.
- Use `UPPER_SNAKE_CASE` for module constants and injection tokens: `LIFECYCLE_LOCK_KEY`, `DRIZZLE`, `DOCKERODE`.
- Use no leading underscore for private members. Reserve `_name` for intentionally discarded destructuring values only.
- Name injection tokens as exported uppercase symbols from their module/constants file.
- Prefer descriptive type aliases for object shapes and unions. `AuthTokens` is an existing exported `interface`; do not add an `I` prefix to any type.
- Use kebab-case filenames. Auth DTO filenames are an established exception (`editUser.dto.ts`, `updatePw.dto.ts`); match the directory being edited.
- Name tests `<subject>.spec.ts` and fixtures `make<Subject>` where a full fixture is needed.

```typescript
const makeServer = (overrides: Partial<Server> = {}): Server => ({
  id: 'server-1',
  name: 'Survival',
  ...overrides,
});
```

- Keep schema table constants camelCase (`refreshTokens`, `serverAccess`), inferred row types PascalCase (`Server`, `RefreshToken`), and enum constants with the existing `Enum` suffix where used.
- Use UPPER_SNAKE_CASE environment variables in `.env.example` and setup wizard output.

## 6. Type Annotations

### TypeScript

Use explicit return types for public or exported asynchronous methods and boundary helpers. Use `private readonly` constructor injection with explicit dependency types.

```typescript
async createServer(dto: CreateServerDto, principal: ServerPrincipal): Promise<PublicServer> {
  // ...
}
```

- Use `T | null` and `T | undefined`, not `Optional<T>`.
- Prefer `unknown` for untrusted values, then narrow it. Use `as` only at typed boundaries.
- Mark type-only imports with `import type` or inline `type`; `isolatedModules` is enabled.
- Type test mocks with `Pick<Dependency, 'method'>` and narrow structurally different mocks through `unknown`.
- `tsconfig.json` enables `strictNullChecks` but not full strict mode. Do not introduce implicit uncertainty merely because `noImplicitAny` is disabled.

```typescript
type ReconciliationOutcome =
  | { kind: 'state'; status: ServerStatus; containerId: string | null }
  | { kind: 'unavailable' }
  | { kind: 'unchanged' };
```

## 7. Imports

### TypeScript

Order imports as: `node:` builtins, third-party packages, `src/` module imports, then local relative imports. Keep the block contiguous with one blank line before declarations. Use namespace imports only for CommonJS interop.

```typescript
import crypto from 'node:crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type PublicUser, toPublicUser } from 'src/users/public-user';
import { LoginUserDto } from './dto/login.dto';
```

Never cross feature boundaries through relative traversal. Do not use wildcard imports as a re-export mechanism.

## 8. Error Handling

### TypeScript

Use Nest built-in exceptions with human-readable messages. Reserve structured `{ error: 'MachineCode' }` payloads for client-discriminable auth and authorization states. Let `DbExceptionFilter` map PostgreSQL codes; do not duplicate SQLSTATE handling in services.

```typescript
if (userExists) {
  throw new ConflictException('User already exists');
}
```

Guard and boundary code converts unexpected verification failures to unauthorized responses while preserving deliberate typed failures:

```typescript
try {
  const payload = await this.jwtService.verifyAsync<PreAuthPayload>(bearerToken);
  // ...
} catch (error) {
  if (error instanceof ForbiddenException) throw error;
  throw new UnauthorizedException();
}
```

- Use bare `catch` only when the fallback is defined, such as Docker ping returning `false` or best-effort stream cleanup.
- Production configuration and migrations fail before Nest starts. Keep the single sanitized `process.exit(1)` boundary in `main.ts`; do not add one elsewhere.
- Docker daemon absence is nonfatal at startup. Health becomes degraded and Docker operations return 503; a lifecycle operation already in progress may settle its row as `ERROR` when the daemon outcome is unknown.
- Preserve the timing-equalized password flow: compare against `DUMMY_PASSWORD_HASH` when no user exists.

## 9. Comments and Docstrings

### TypeScript

Do not add JSDoc or method/class docstrings. Express public API intent with Swagger decorators. Use short `//` comments for non-obvious flow, security rationale, or magic values; do not narrate obvious statements.

```typescript
// the only inbound path is the Caddy reverse proxy on the app network:
// honor X-Forwarded-* from it so protocol/host detection (CSRF same-origin
// check) and per-client throttling see the real client
httpAdapter.set('trust proxy', 1);
```

- Keep comments adjacent to the code they justify.
- Do not leave commented-out code, `TODO`, or `FIXME` markers.
- Use trailing comments for error-code or unit explanations when needed.
- Group `.env.example` variables with section banners and document non-obvious values near their declaration.

## 10. Testing

### TypeScript

Jest 30 with ts-jest is configured in `package.json`. Unit specs live next to source under `src/`; e2e specs live under `test/`.

```typescript
describe('ServersService', () => {
  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ServersService,
        { provide: DRIZZLE, useValue: db },
      ],
    }).compile();

    service = module.get(ServersService);
  });
});
```

- Use `describe('<ClassName>', ...)` and behavior sentences in `it(...)`.
- Hand-roll mocks with `jest.fn()`. Mock `DRIZZLE`, `DOCKERODE`, and Docker services in unit tests; no mock library.
- Use fixtures such as `makeServer(overrides)` and assert observable behavior, transitions, errors, and delegated calls.
- Unit tests must never connect to PostgreSQL or Docker and must not read live secrets.
- E2e tests use live loopback PostgreSQL with `TEST_DATABASE_URL`, but override the Docker boundary. Do not claim or write e2e tests that assume a daemon unless they are explicitly release-only integration coverage.
- Never add “should be defined” scaffolding assertions.

## 11. Git

> **Repo-wide:** use Conventional Commit prefixes for all new commits.

- `feat:` — new user-visible capability.
- `fix:` — defect correction.
- `docs:` — documentation or specification change.
- `chore:` — tooling, dependency, or maintenance change.
- `refactor:` — behavior-preserving code restructuring.
- `ci:` — CI-specific change when that scope is unambiguous.

Use an optional scope only when the change is clearly feature-local, for example `fix(auth):`. Keep subjects imperative and lowercase-initial. Keep history linear; rebase rather than create merge commits. Do not commit, push, publish, or alter the user's existing uncommitted changes without explicit approval.

### Local pre-push validation and push batching

- A tracked pre-push hook (`.githooks/pre-push` → `scripts/pre-push.mjs`) is mandatory. Install/check it with `bun run hooks:install` / `bun run hooks:check` (or `node scripts/install-git-hooks.mjs --install|--check`). The installer is idempotent, worktree-aware and never changes `core.hooksPath`; a pre-existing hooks path must be fixed explicitly, not bypassed. Agents must never use `git push --no-verify` or any bypass environment variable.
- The hook validates the actual outgoing commit(s) from pre-push stdin, not `HEAD` or the working tree, and fails closed on missing/non-executable hooks or unsupported/malformed refs. Old branches predating the hook must merge or rebase onto `master` first; a docs-only fast path (`check:scripts` + `check:deployment`) is only for non-master branch updates. Every push to `master` (including docs-only) runs the full fast + integration gate; do not assume a docs-only `master` push is cheap.
- Fast gate: `bun install --frozen-lockfile`, `check:scripts`, `check:deployment`, `test:scripts`, anti-slop tests, `lint:ci` + `build` in parallel, sealed-enrollment dist gate, `smoke:totp`, and related unit tests (full unit suite when the base is unknown). Integration tier: disposable local `postgres:16-alpine` migration chain + `migrate-cli` role provisioning and isolation assertions, related/all e2e suites, Rust fmt/clippy/test when `fs-helper/**` changes, and Docker lifecycle/backup smokes only where Docker reports memory-limit support.
- On the Raspberry Pi (`cgroup_disable=memory`), the Docker lifecycle/backup smokes are explicitly `UNSUPPORTED`; do not weaken assertions, fake a skip, or change Pi boot without owner approval. CI `trusted-lifecycle` (or another memory-capable host) is authoritative for those smokes. Record unsupported coverage honestly in reports.
- Successful tier results are cached under `${XDG_CACHE_HOME:-~/.cache}/minepanel-pre-push/` keyed by immutable commit OID, tier, validation scope, hook/script hash and tool/platform versions; cache hits are not a pass for changed OID/scope, and failures or unsupported coverage are never cached. Temporary worktrees, containers, volumes and temp roots must always be cleaned up.
- Push coherent, independently verified increments. Before pushing `master`, check active CI (`gh run list` or Actions) and avoid starting another `master` push while `trusted-lifecycle` or `publish` is active; workflow concurrency cancels superseded PR runs but serialises `master`/tag runs. Agents never fetch/push, merge, tag, or rewrite history on their own; Aether owns merge and push for agent branches, and review agents remain read-only.
- Details, timings and edge cases are documented in `DEVELOPMENT.md` §6.5–§6.6; this file is the repository workflow authority, `SPEC.md` is intended behaviour, and source/tests are actual behaviour.

## 12. Dependencies and Tooling

### TypeScript and JavaScript

- Bun is the package manager, pinned by `packageManager` and `bun.lock`. Add dependencies with `bun add <package>` or `bun add -d <package>` and keep the lockfile synchronized.
- Biome is the formatter, linter, and import organizer. Its scope currently includes `src/**` and `test/**`; root Markdown and JSON files are ignored by Biome unless the configuration changes.
- TypeScript uses `nodenext`, ES2022, decorator metadata, and `src/` base-url aliases. The production build runs `scripts/postbuild.mjs` because compiled artifacts must not retain `src/...` imports.
- Drizzle schema changes require a generated migration (`bun db:generate`) and the appropriate migration validation; development may use `bun db:push`.
- Controllers and DTOs use `class-validator`, `class-transformer`, and Swagger decorators. Global validation whitelists, transforms, and rejects extra properties.
- CI contains separate unit/build, migration, e2e, image, and trusted publish jobs. Preserve the daemon boundary: ordinary PR image tests run degraded without a mounted Docker socket.

## 13. Anti-slop and trust-boundary checklist

Repository policy: `docs/engineering/anti-slop.md`. Anti-slop lint rules are
guardrails, never the reason a design exists. Before completing any lint
remediation, every agent must verify all of the following:

1. Did any trust boundary change from `unknown` to a typed generic?
2. Did any runtime guard disappear?
3. Did runtime reflection appear solely to avoid an assertion?
4. Did a new production abstraction exist only because tests/lint required it?
5. Did tests begin mocking the exact integration that needs validation?
6. Are SAFETY comments describing actual producer + invariant?
7. Did package scripts/config/files unrelated to the task change?
8. Would this production code exist without the linter?

If any answer indicates the linter drove the code, fix the code or the lint rule.

## 14. Red Lines

> **Repo-wide:** these prohibitions are grounded in the current codebase and release design.

- Never use double-quoted TypeScript string literals when a single-quoted literal is sufficient.
- Never indent TypeScript with tabs or omit statement semicolons.
- Never cross modules with `../../` imports; use `src/<feature>/<file>` paths.
- Never define a Drizzle table, enum, or inferred schema type outside `src/db/schema.ts`.
- Never put lifecycle, authorization, Docker, or data-access rules in a controller.
- Never use `Optional<T>` or an `I` prefix for TypeScript types; use nullable unions and descriptive names.
- Never add `any` without a localized justification; narrow external values from `unknown`.
- Never let a unit test connect to PostgreSQL or Docker, or read live production secrets.
- Never represent mocked Docker coverage as a real container-lifecycle test.
- Never commit `.env`, `dist/`, `coverage/`, `node_modules`, or other generated runtime artifacts.
- Never create an unprefixed commit subject or a merge commit in the linear `master` history.
- Never return access or refresh session tokens in JSON. The five-minute 2FA `preAuthToken` is the deliberately scoped exception and may authorize only the 2FA verification flow.
- Never log or store plaintext passwords. Preserve bcrypt hashing and the dummy-hash comparison path.
- Never expose the backend port directly in Compose deployments; Caddy is the trusted inbound proxy for throttling and CSRF origin semantics.
- Never mount Minecraft data read-write into the backend before the write-architecture decision in `SPEC.md` is implemented.

## 15. Delivery methodology and closure gates

Owner directive (2026-12-21). This section defines how work is sequenced and closed; `ROADMAP.md` §1.3
is the status vocabulary and §5 is the feature inventory.

### 15.1 Strategic sequence

1. Complete the committed NestJS backend scope.
2. Run an independent comprehensive backend audit.
3. Resolve audit blockers and establish a verified behavioural baseline.
4. Port the backend to Elysia 2 only when a suitable stable release exists.
5. Verify behavioural parity and evaluate performance.
6. Complete the PWA.
7. Develop the mobile application.
8. Develop the Minecraft client-side mod.
9. Prepare the coordinated public launch.

Until step 1 is complete, do not allocate development resources to the PWA, mobile application,
Minecraft mod or unrelated repositories without explicit owner authorization. Frontend feature parity
is deliberately deferred and is not a current backend blocker.

### 15.2 Canonical authority

`SPEC.md` defines intended behaviour and invariants; `ARCHITECTURE.md` defines boundaries and approved
design; source, schema, configuration and tests evidence actual behaviour; `ROADMAP.md` tracks
committed scope and delivery; this file defines repository workflow. Never rewrite the specification
to legitimize an implementation deviation. Classify a disagreement explicitly as an implementation
defect, documentation defect, unresolved decision or approved scope change. Do not expand committed
product scope autonomously.

### 15.3 Closure states

Every committed feature carries one explicit state: `SPECIFIED`, `IMPLEMENTED`, `VERIFIED`,
`OPERATIONAL`, `CLOSED` (`ROADMAP.md` §1.3). A feature flag is **not** completion evidence. A
flag-gated feature may be `CLOSED` only when its intended enabled behaviour has been verified and any
remaining activation restrictions are documented. Never mark partially delivered functionality
complete.

### 15.4 Orchestration and integration

Maintain the remaining-backend dependency graph. Parallelize independent work, but serialize or
explicitly coordinate shared invariants, database schema, authorization, Docker lifecycle, filesystem
authority, backup/restore and scheduler execution. Prefer closing an existing increment over opening
another partial feature; avoid repeated analysis, duplicated review and documentation churn. For every
nontrivial increment: define scope and acceptance; implement within boundaries; run applicable tests;
obtain independent review; resolve blocking findings; validate the integrated result; commit/push
through the established workflow; verify CI and reconcile delivery status. Review depth is
proportional to risk; security-sensitive and destructive changes require concurrency, authorization,
crash-recovery, idempotency and failure-path evidence. Never weaken assertions to make a pipeline pass.

### 15.5 Parity baseline and complexity control

Build reusable black-box contract/integration coverage for the eventual Elysia 2 port: HTTP
behaviour/error contracts, WebSocket protocols, auth/session lifecycle, per-server authorization,
persistence/migrations, Docker lifecycle, filesystem boundaries, backup/restore, scheduled execution
and feature-flag configurations. Prefer externally observable assertions and reuse existing tests; do
not duplicate the suite or add abstractions solely for the future port. Prefer the simplest
implementation satisfying approved requirements and security invariants. Every significant
abstraction, dependency, background process, persistent state machine or cross-module mechanism needs
a concrete justification. Escalate consequential unresolved decisions to the owner and continue
independent work instead of blocking the whole project.

### 15.6 Reporting and audit readiness

Maintain a concise current record of closed features, remaining committed features, pending
activation/operational gates, known blockers and unresolved decisions, accepted technical debt,
independent-review evidence and CI/real-infrastructure evidence. Report progress as features closed,
acceptance criteria satisfied, blockers resolved, dependency-critical work and verification evidence —
not commit counts, lines of code, agent activity or test counts alone. Before declaring the NestJS
backend complete, produce an audit-ready release candidate with a pinned commit SHA, reproducible
deployment instructions, reconciled canonical documentation, verified feature inventory and documented
limitations. The final comprehensive audit is independent of the implementation agents.

