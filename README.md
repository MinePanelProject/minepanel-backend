<div align="center">
  <img src="https://minepanel.xyz/og.png" alt="MinePanel" width="100%" />
</div>

<br/>

<div align="center">

**Self-hosted Minecraft server management for admins and players. One panel. Two perspectives.**

[minepanel.xyz](https://minepanel.xyz) · [Deployment Guide](./docs/deployment.md)

</div>

---

MinePanel runs entirely on your own hardware via Docker: no cloud lock-in, no external services.
This repository is the backend: a **NestJS REST + WebSocket API** that handles authentication, manages
Minecraft server containers through the Docker socket, and serves the hosted protocol-1 dashboard
([`minepanel-pwa`](https://github.com/MinePanelProject/minepanel-pwa)).

> **Status: pre-1.0. There is no stable semver release yet:** the `edge` image built from `master` is
> the current channel, and the first stable `v1.0.0` is planned at phase-3 closure. The release target
> and open gates live in [`ROADMAP.md`](./ROADMAP.md).

Implemented backend capabilities are documented separately from currently available client features:
a backend capability does not imply every client exposes it yet.

**Stack:** NestJS 11 · TypeScript 5 · Bun 1.3.14 · PostgreSQL 16 + Drizzle · Dockerode · Socket.IO 4 ·
Caddy · Biome 2.4 + oxlint · Swagger at `/docs` when `SWAGGER_ENABLED=true`.

---

## Quick start

**Requirements:** a Linux or macOS host with Docker Engine and the Compose plugin, a domain pointing
to it, and ports 80/443 reachable.

```bash
curl -fsSLo docker-compose.yml https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/docker-compose.yml
curl -fsSLo .env.example https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/.env.example
curl -fsSLo Caddyfile https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/master/Caddyfile
cp .env.example .env
sed -i 's|^MINEPANEL_IMAGE=.*|MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:edge|' .env
```

Set at minimum in `.env`: `DOMAIN`, `CORS_ORIGIN`, `POSTGRES_PASSWORD`, `JWT_SECRET`,
`ENCRYPTION_KEY` (64 hex chars, `openssl rand -hex 32`), `SETUP_TOKEN`, `MC_DATA_PATH_HOST`,
`DOCKER_GID` (host Docker socket group, `stat -c '%g' /var/run/docker.sock`), the
`DATABASE_URL` / `MIGRATION_DATABASE_URL` role passwords, and the one-time `ADMIN_DATABASE_URL`
(remove it after the first successful start).

```bash
docker compose pull && docker compose up -d
```

The Compose service uses `pull_policy: missing`, so an ordinary `up` reuses a locally cached image;
the explicit `docker compose pull` refreshes it. The one-shot `migrate` service provisions the
`minepanel_owner` / `minepanel_app` roles and runs
migrations; `nestjs` starts as the runtime role. Caddy provisions HTTPS automatically and the panel
is live at `https://your-domain.com`. The full reference covers variables, role separation, non-root
container hardening, proxy alternatives, updates and troubleshooting:
[`docs/deployment.md`](./docs/deployment.md) and [`.env.example`](./.env.example).

---

## Documentation

| Document | Read it for |
|----------|-------------|
| [`SPEC.md`](./SPEC.md) | The contract: API, auth and authorization, lifecycle, invariants, decisions, security requirements |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | How the system is built: modules, request pipeline, persistence, Docker boundary, realtime |
| [`ROADMAP.md`](./ROADMAP.md) | Completed, next, committed and conditional work with gates and acceptance |
| [`DEVELOPMENT.md`](./DEVELOPMENT.md) | Setup, commands, migrations, test suites and validation gates |
| [`AGENTS.md`](./AGENTS.md) | Coding-agent working rules and red lines |
| [`docs/`](./docs) | Domain detail: deployment · servers · auth · access control · backups · realtime · filesystem writes · scheduler · scheduled tasks · notifications · player telemetry · player management · extensions · account linking |

`SPEC.md` wins over every other document: it defines what the system is *required* to do; code,
migrations, tests and deployment configuration define what it *currently* does. When they disagree,
the discrepancy is classified in `SPEC.md` §1.

---

## Architecture

```
┌──────────────────────────────────────────────┐
│                  Docker Host                  │
│                                              │
│  Caddy (HTTPS) ──► NestJS ──── PostgreSQL   │
│                      │                       │
│      /var/run/docker.sock (root, local)      │
│                      ▼                       │
│   mc-{id} (itzg/minecraft-server, pinned)    │
│   on managed bridge (memory/CPU/PIDs capped) │
└──────────────────────────────────────────────┘
```

- **Caddy** handles automatic HTTPS; set `DOMAIN` and `CORS_ORIGIN` in `.env`
- **NestJS** mounts the local Docker socket to create and control MC containers
- Each Minecraft server runs in its own container on the shared managed bridge (`DOCKER_NETWORK`, Docker ICC enabled by default; per-server networks remain proposed)
- MC data lives in `{MC_DATA_PATH_HOST}/{serverId}/`; the backend sees it **read-only**

Only Caddy publishes ports (80/443). The backend is never published: publishing port 3000 would break
the `trust proxy = 1` assumption and defeat both per-IP throttling and the CSRF origin check
(`SPEC.md` §4.2).

---

## Configuration

See [`.env.example`](./.env.example) for every variable with descriptions and defaults; the
distinction between application-consumed and Compose-only variables is in `SPEC.md` §13.2. The
operator-facing settings most often touched:

| Variable | Purpose | Default |
|----------|---------|---------|
| `MINEPANEL_IMAGE` | Backend image used by Compose | `...:latest` (set `:edge` pre-stable) |
| `MINECRAFT_IMAGE` | Managed MC container image; pinned multi-arch digest, `:latest` rejected | pinned digest |
| `REQUIRE_ADMIN_APPROVAL` | New registrations start as PENDING until an admin approves | `true` |
| `MC_DATA_PATH_HOST` | Host data root; mounted read-only at `/mc-data` | required in Compose |
| `MC_PORT_MIN` / `MC_PORT_MAX` | Host port range for Minecraft containers | `25565` / `25665` |
| `STOP_WARN_SECONDS` | Player warning before a graceful shutdown (`0`-`300`) | `30` |
| `GOOGLE_CLIENT_ID` | Enables Google sign-in and the `googleOAuth` capability | unset |
| `SWAGGER_ENABLED` | Serve Swagger UI/JSON at `/docs`/`/docs-json` (unauthenticated on the panel origin) | off in production, on elsewhere |

Feature flags (`SERVER_*`, `MINECRAFT_*`) default to `false`; each feature's contract and enable gate
live in `docs/`.

---

## API

Exhaustive, always-current reference: **Swagger UI at `/docs`** while `SWAGGER_ENABLED=true`
(on by default in dev/test, off in production). Global prefix, status codes, error envelope,
capability discovery and auth flows: `SPEC.md` §7, §8, §12. Endpoint groups: setup, auth (including
2FA and Google), admin, servers, server access, plus `GET /health` and `GET /api/info`.

`GET /api/info` returns protocol 1 and explicit capability flags and is the compatibility contract
for hosted clients: they must branch on those flags, never on `PANEL_VERSION`. Production session
cookies are `HttpOnly; Secure; SameSite=None; Partitioned; Path=/` (CHIPS). WebSocket surface:
[`docs/realtime.md`](./docs/realtime.md).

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

Schema lives in [`src/db/schema.ts`](./src/db/schema.ts); migrations in `drizzle/` with
`bun db:generate`, `bun db:migrate` (`MIGRATION_DATABASE_URL` takes precedence) and `bun db:studio`.
Full command reference and validation gates: [`DEVELOPMENT.md`](./DEVELOPMENT.md).

---

## Roadmap

Live progress is rendered at [minepanel.xyz/#roadmap](https://minepanel.xyz/#roadmap) from
[`roadmap.json`](./roadmap.json), which the site fetches server-side; rationale, dependencies and gates
live in [`ROADMAP.md`](./ROADMAP.md) and the two are updated together. Backend 2.0 (Elysia 2) starts
only after the `ROADMAP.md` §6.1 gates; the MCP Server / Agent Interface is a conditional track (§6.2)
after that port; neither is in preparation.

---

## License

MIT. See [LICENSE](./LICENSE).

Not affiliated with Mojang Studios or Microsoft. Minecraft is a trademark of Mojang Synergies AB.
