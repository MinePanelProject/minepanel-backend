<div align="center">
  <img src="https://minepanel.xyz/og.png" alt="MinePanel" width="100%" />
</div>

<br/>

<div align="center">

**Self-hosted Minecraft server management for admins and players. One panel. Two perspectives.**

[minepanel.xyz](https://minepanel.xyz) · [Deployment Guide](./docs/deployment.md)

</div>

---

MinePanel is self-hosted Minecraft server management for admins and players — one panel, two
perspectives. It runs entirely on your own hardware via Docker — no cloud lock-in, no external
services. Administrators manage their servers and infrastructure; players access their server-specific
statistics, activity and future features. This repository is the backend: a **NestJS REST + WebSocket
API** that manages authentication, spawns Minecraft server containers through the Docker socket, and
serves the hosted protocol-1 dashboard
([`minepanel-pwa`](https://github.com/MinePanelProject/minepanel-pwa)).

Implemented backend capabilities in this repository are documented separately from currently
available client features; a backend capability does not imply that every client exposes it yet. The
main website redesign is handled separately (ChatGPT).

> **Status: v1.0 release candidate — first stable release planned at phase 3 closure.** Authentication (JWT HttpOnly
> cookies, TOTP, admin approval, Google sign-in), the transactional first-admin bootstrap, protocol-1
> capability discovery, server lifecycle, per-server access control with MOD granular permissions, host
> metrics over WebSocket, DB role separation (runtime app role, migration owner role, one-time
> provisioning), and the one-command Docker deployment (Caddy auto-HTTPS, one-shot migrations,
> multi-arch GHCR images) are shipped. There is no stable semver release yet: `v1.0.0` is planned at
> the closure of ROADMAP phase 3; the `edge` image built from `master` is the current channel. Planning
> state and gates: [`ROADMAP.md`](./ROADMAP.md).

---

## Engineering documentation

| Document | Read it for |
|----------|-------------|
| [`SPEC.md`](./SPEC.md) | The contract: supported clients, deployment topology, data model, HTTP/WS API, auth and authorization semantics, lifecycle state machine, error and configuration contracts, invariants, decision register, security requirements |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | How the current system is built: module structure, request pipeline, persistence and advisory locks, Docker boundary, realtime, capability negotiation, deployment |
| [`ROADMAP.md`](./ROADMAP.md) | What is completed, next, committed, conditional or exploratory - with dependencies, gates and acceptance conditions |
| [`DEVELOPMENT.md`](./DEVELOPMENT.md) | Local setup, commands, migrations, test suites, and the validation expected before claiming a change is done |
| [`AGENTS.md`](./AGENTS.md) | Coding-agent working rules, style conventions and red lines |
| [`docs/`](./docs) | Domain detail: [deployment](./docs/deployment.md) · [servers](./docs/servers.md) · [auth](./docs/auth-architecture.md) · [access control](./docs/access-control.md) · [realtime](./docs/realtime.md) |

`SPEC.md` wins over any other document in this repository: it defines what the system is *required* to
do. The code, migrations, tests and deployment configuration define what it *currently* does; when
they disagree, the discrepancy is investigated and classified in `SPEC.md` §1 rather than silently
reconciled in either direction.

---

## Architecture

```
docker compose pull && docker compose up -d
┌──────────────────────────────────────────────┐
│                  Docker Host                  │
│                                              │
│  Caddy (HTTPS) ──► NestJS ──── PostgreSQL   │
│                      │                       │
│      /var/run/docker.sock (root, local)      │
│                      ▼                       │
        mc-{id} (itzg/minecraft-server pinned image)        │
        on managed bridge (memory/CPU/PIDs capped)          │
└──────────────────────────────────────────────┘
```

- **Caddy** handles automatic HTTPS - set `DOMAIN` and `CORS_ORIGIN` in `.env`
- **NestJS** mounts the local Docker socket to create and control MC containers
- Each Minecraft server runs in its own container on the shared managed bridge (`DOCKER_NETWORK`, Docker ICC enabled by default; per-server networks remain proposed)
- MC data lives in `{MC_DATA_PATH_HOST}/{serverId}/`; the backend sees it **read-only**

Only Caddy publishes ports (80/443). The backend is never published: publishing port 3000 would break
the `trust proxy = 1` assumption and defeat both per-IP throttling and the CSRF origin check
([`SPEC.md`](./SPEC.md) §4.2).

---

## Tech stack

| Layer | Technology |
|-------|------------|
| Framework | [NestJS](https://nestjs.com/) v11 |
| Language | TypeScript 5 |
| Runtime | [Bun](https://bun.sh/) 1.3.14 (production and package manager) |
| Database | PostgreSQL 16 + [Drizzle ORM](https://orm.drizzle.team/) |
| Auth | JWT via HttpOnly cookies, TOTP, Google Identity Services (no Passport) |
| Docker | [Dockerode](https://github.com/apocas/dockerode) over a local Unix socket |
| Realtime | Socket.IO 4 |
| Proxy | [Caddy](https://caddyserver.com/) - automatic HTTPS, included in Compose |
| Validation | `class-validator` + `class-transformer` |
| API docs | Swagger / OpenAPI at `/docs` and `/docs-json` when `SWAGGER_ENABLED=true` (default off in production, on in dev/test) |
| Lint/format | Biome 2.4 + oxlint |

---

## Quick deploy

**Requirements:** a Linux or macOS host with Docker Engine and the Compose plugin, a domain pointing
to it, and ports 80/443 reachable.

There is no published stable semver release yet, so the current channel is `edge`, built from
`master`. Download the deployment assets without cloning the source:

```bash
curl -fsSLo docker-compose.yml https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/docker-compose.yml
curl -fsSLo .env.example https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/.env.example
curl -fsSLo Caddyfile https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/Caddyfile
cp .env.example .env
sed -i 's|^MINEPANEL_IMAGE=.*|MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:edge|' .env
```

Edit `.env` - the required values are:

```env
DOMAIN=your-domain.com
CORS_ORIGIN=https://your-domain.com
POSTGRES_PASSWORD=strong-random-password
DOCKER_GID=999
# Runtime role used by nestjs (DML only; audit_log/system_events SELECT/INSERT only)
DATABASE_URL=postgresql://minepanel_app:<url-encoded-app-password>@postgres:5432/minepanel
# Migration role used only by the one-shot migrate service (schema owner)
MIGRATION_DATABASE_URL=postgresql://minepanel_owner:<url-encoded-owner-password>@postgres:5432/minepanel
# One-time superuser URL for role/ownership convergence; remove after the first successful up
ADMIN_DATABASE_URL=postgresql://minepanel:<url-encoded-postgres-password>@postgres:5432/minepanel
JWT_SECRET=long-random-string
# Generate exactly 32 random bytes encoded as 64 hexadecimal characters: openssl rand -hex 32
ENCRYPTION_KEY=64-hex-character-output
# One-time first-admin secret; send as X-Setup-Token to POST /api/setup/init
SETUP_TOKEN=random-secret
# Absolute host directory for Minecraft data (e.g. $HOME/.minepanel/mc-data)
MC_DATA_PATH_HOST=/absolute/path/to/mc-data
```

```bash
docker compose pull && docker compose up -d
```

Remove `ADMIN_DATABASE_URL` after the first successful `docker compose up -d`. The `migrate` service provisions the roles from the URL usernames (`minepanel_owner` / `minepanel_app` defaults) and runs migrations as the owner; `nestjs` starts only after it succeeds and connects as the runtime app role. Passwords must be URL-safe or percent-encoded. The backend and migrate containers run as non-root uid/gid `10001:10001` with dropped capabilities, read-only root filesystem and a `/tmp` tmpfs; set `DOCKER_GID` to the host Docker socket group (`stat -c '%g' /var/run/docker.sock`, commonly 999) so `group_add` grants socket access. That Docker socket authority is still root-equivalent on the host; role separation and container hardening are defense-in-depth, not container isolation.

The Compose service uses `pull_policy: missing`, so an ordinary `up` reuses a locally cached image;
the explicit `docker compose pull` refreshes it. Caddy provisions the HTTPS certificate
automatically and the panel is live at `https://your-domain.com`.

**Stable is not published yet.** When a `vX.Y.Z` release exists, download the assets from that exact
raw GitHub ref and set `MINEPANEL_IMAGE` to the matching `X.Y.Z` image tag, so the Compose file,
`.env.example`, `Caddyfile` and image all carry the same version. See the
[deployment guide](./docs/deployment.md) for pinning, updating, proxy alternatives, troubleshooting,
socket configuration and retained-data cleanup.

---

## Development

```bash
git clone https://github.com/MinePanelProject/minepanel-backend
cd minepanel-backend
bun install
docker compose -f docker-compose.dev.yml up -d   # local PostgreSQL only
cp .env.example .env
bun db:push
bun start:dev
```

API: `http://localhost:3000/api` · Swagger: `http://localhost:3000/docs`

Full command reference, environment setup, migration workflow and validation gates:
[`DEVELOPMENT.md`](./DEVELOPMENT.md).

---

## Configuration

See [`.env.example`](./.env.example) for the complete list, with descriptions and defaults. The
variables an operator must set are in **Quick deploy** above; the ones that most often need tuning:

| Variable | Purpose | Default |
|----------|---------|---------|
| `MINECRAFT_IMAGE` | Image identity shared by the Compose prefetch and every managed Minecraft container; a pinned multi-arch digest in `.env.example`, `:latest` rejected | pinned digest |
| `MINEPANEL_IMAGE` | Backend image used by Compose | `ghcr.io/minepanelproject/minepanel-backend:latest` |
| `REQUIRE_ADMIN_APPROVAL` | New registrations start as PENDING until an admin approves | `true` |
| `MC_DATA_PATH_HOST` | Host data root; mounted read-only at `/mc-data` and used as the container bind source | required in Compose |
| `MC_PORT_MIN` / `MC_PORT_MAX` | Host port range for Minecraft containers | `25565` / `25665` |
| `MC_CPU_NANO_CPUS` / `MC_PIDS_LIMIT` | Per-container CPU quota and process limit | `2000000000` / `512` |
| `MIN_FREE_DISK_MB` / `MAX_MEMORY_RATIO` | Admission thresholds for create and start | `2048` / `0.90` |
| `STOP_WARN_SECONDS` | Player warning before a graceful shutdown (`0`-`300`) | `30` |
| `GOOGLE_CLIENT_ID` | Enables Google sign-in and the `googleOAuth` capability | unset |
| `DATABASE_URL` | Runtime app-role URL consumed by `nestjs` (DML only; append-only tables SELECT/INSERT only) | `minepanel_app` example in `.env.example` |
| `MIGRATION_DATABASE_URL` | Migration-role URL consumed only by the one-shot `migrate` service and `bun run db:migrate` | `minepanel_owner` example in `.env.example` |
| `ADMIN_DATABASE_URL` | One-time superuser URL for role/ownership provisioning; remove after first successful run | empty |
| `DOCKER_GID` | Host Docker socket GID added to the non-root backend container's group list | `999` |
| `SWAGGER_ENABLED` | Serve Swagger UI/JSON at `/docs`/`/docs-json`; explicit `true` required in production (when enabled it is unauthenticated on the panel origin) | off in production, on in dev/test |
| `PANEL_VERSION` | Optional display-only override; default is the `package.json` version (`1.0.0`) | package version |
| `SERVER_CONSOLE_ENABLED` | Console command broker flag (exact `true`/`false`); when on, `POST /api/servers/:id/console/commands` serves ADMIN and MOD with a `SERVER_CONSOLE_EXECUTE` grant on a visible server (SPEC §17.2.1) | `false` |
| `SERVER_NOTIFICATIONS_ENABLED` | In-app notifications (increment A) flag, exact `true`/`false`; `/api/info` exposes `capabilities.notifications.inApp` | `false` |
| `SERVER_NOTIFICATIONS_SMTP_ENABLED` | SMTP email channel (increment B) flag, exact `true`/`false`; requires the main notifications flag plus static relay env/secret files; `capabilities.notifications.email`. See [`docs/notifications.md`](./docs/notifications.md) | `false` |
| `SERVER_NOTIFICATIONS_WEBHOOK_ENABLED` | HTTPS webhook channel (increment C) flag, exact `true`/`false`; requires the main notifications flag plus static bindings/secret files; `capabilities.notifications.webhook`. See [`docs/notifications.md`](./docs/notifications.md) | `false` |

The distinction between variables the application consumes and variables that exist only for Compose
interpolation is documented in [`SPEC.md`](./SPEC.md) §13.2.

---

## Database

Schema: [`src/db/schema.ts`](./src/db/schema.ts) (the single authoritative schema). Migrations:
`drizzle/`.

```bash
bun db:push      # sync schema to the database (development)
bun db:generate  # generate SQL migrations from schema changes
bun db:migrate   # apply migrations; MIGRATION_DATABASE_URL takes precedence over DATABASE_URL
bun db:studio    # Drizzle Studio
```

Plain local development can keep using a single `DATABASE_URL` role; `drizzle.config.ts` falls back to it when `MIGRATION_DATABASE_URL` is unset. In production Compose the one-shot `migrate` service receives `MIGRATION_DATABASE_URL` (schema owner) and the optional one-time `ADMIN_DATABASE_URL` (superuser), provisions/converges the `minepanel_owner` and `minepanel_app` roles, runs migrations as the owner, and applies runtime grants (append-only `audit_log`/`system_events` are SELECT/INSERT-only, no DDL/trigger disable/`session_replication_role`/`drizzle` schema). `nestjs` receives only the runtime `DATABASE_URL`; boot migrations run only when `MIGRATION_DATABASE_URL` is explicitly present, otherwise the app logs `Database migrations delegated to the migrate service`. Without Compose, run `bun dist/src/db/migrate-cli.js` with `MIGRATION_DATABASE_URL` set, or set `MIGRATION_DATABASE_URL` for single-container boot migrations. Existing single-role deployments can upgrade explicitly by setting the three URLs for one `docker compose up -d`, then removing `ADMIN_DATABASE_URL`; `minepanel` remains a superuser for rollback. See [`docs/deployment.md`](./docs/deployment.md) "Database roles and upgrades".

---

## API

Exhaustive, always-current reference: **Swagger UI at `/docs`** while the server runs with Swagger enabled (`SWAGGER_ENABLED=true` in production — unauthenticated on the panel origin; on by default in dev/test). Architecturally
important semantics (global prefix, status codes, error envelope, capability discovery, auth flows)
are in [`SPEC.md`](./SPEC.md) §7, §8 and §12; the endpoint groups are setup, auth (including 2FA and
Google), admin, servers, server access, plus `GET /health` and `GET /api/info`.

`GET /api/info` returns protocol 1 and explicit capability flags and is the compatibility contract
for hosted clients - they must branch on those flags, never on `PANEL_VERSION`. Production session
cookies are `HttpOnly; Secure; SameSite=None; Partitioned; Path=/` (CHIPS), coordinated with Web Locks
by the hosted dashboard where required. See [`docs/realtime.md`](./docs/realtime.md) for the WebSocket
surface.

---

## Roadmap

Live progress is rendered at [minepanel.xyz/#roadmap](https://minepanel.xyz/#roadmap) from this
repository's [`roadmap.json`](./roadmap.json), which the site fetches server-side - a roadmap update
needs no site deployment. The rationale, dependencies and gates behind those progress items live in
[`ROADMAP.md`](./ROADMAP.md); the two files are updated together.

The current NestJS backend remains the implementation target through feature completion. Backend 2.0
(Elysia 2) is a future, parity-first milestone that starts only after every gate in
[`ROADMAP.md`](./ROADMAP.md) §6.1 is satisfied, and the MCP Server / Agent Interface is a further
conditional track (§6.2) that may start only after that port; neither is in preparation and no MCP
server exists today.

---

## License

MIT - see [LICENSE](./LICENSE).

Not affiliated with Mojang Studios or Microsoft. Minecraft is a trademark of Mojang Synergies AB.
