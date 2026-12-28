# Deployment Guide

## Requirements

- A Linux or macOS server with Docker Engine and the Compose plugin (Windows uses Docker Desktop)
- A domain name with an A/AAAA record pointing to the server IP
- Ports 80 and 443 open on the firewall
- A GitHub account with access to the image registry (only if you pin a private GHCR image)

## Quick Start

The normal operator does not need a source checkout. Download the three root
deployment assets at a named backend revision, then configure the environment:

```bash
# Use master for the current pre-stable edge channel.
BACKEND_REF=master
BASE_URL="https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/${BACKEND_REF}"
curl -fsSLo docker-compose.yml "$BASE_URL/docker-compose.yml"
curl -fsSLo .env.example "$BASE_URL/.env.example"
curl -fsSLo Caddyfile "$BASE_URL/Caddyfile"
cp .env.example .env
```

Edit `.env` and set the required values:

| Variable | Description |
|----------|-------------|
| `DOMAIN` | Your domain (e.g. `panel.yourdomain.com`) — required for HTTPS |
| `CORS_ORIGIN` | Exact origin of the frontend (e.g. `https://minepanel.xyz`) — never `*` |
| `POSTGRES_PASSWORD` | Strong random password for the Postgres superuser/break-glass `minepanel` role; also used in `ADMIN_DATABASE_URL` |
| `DOCKER_GID` | Host GID owning `/var/run/docker.sock` (`stat -c '%g' /var/run/docker.sock`; default `999`); required to match on rootless/custom Docker hosts |
| `DATABASE_URL` | `postgresql://minepanel_app:<url-encoded app password>@postgres:5432/minepanel` — runtime app role (DML only; no DDL; append-only audit/event tables are SELECT/INSERT only) |
| `MIGRATION_DATABASE_URL` | `postgresql://minepanel_owner:<url-encoded owner password>@postgres:5432/minepanel` — migration role, passed only to the one-shot `migrate` service |
| `ADMIN_DATABASE_URL` | `postgresql://minepanel:<url-encoded Postgres password>@postgres:5432/minepanel` — **one-time** superuser URL for role/ownership convergence; remove/empty it after the first successful `up` |
| `JWT_SECRET` | Long random string for JWT signing (min 32 chars; not the example placeholder) |
| `ENCRYPTION_KEY` | Exactly 32 random bytes encoded as 64 hexadecimal characters. Generate with `openssl rand -hex 32`. |
| `SETUP_TOKEN` | Required one-time secret for `POST /api/setup/init`; generate a random value and keep it private. If omitted, the backend generates and logs a one-time token once per incomplete process. |
| `MC_DATA_PATH_HOST` | Absolute host directory for Minecraft data (e.g. `$HOME/.minepanel/mc-data`) — required, mounted read-only into the backend |

Role passwords are read from the URL itself, so they must be non-empty, URL-safe or percent-encoded, and must not contain control characters, a backslash, `<` or `>`. The database name in every URL must be a lowercase identifier matching `^[a-z_][a-z0-9_]{0,62}$`, and all three URLs must target the same database and the same `host:port`. The role names are derived from the URL usernames (`minepanel_owner` / `minepanel_app` are the documented defaults, not hardcoded application constants). `POSTGRES_USER/POSTGRES_DATABASE` on the Postgres service stay unchanged (`minepanel`/`minepanel`); no init scripts provision roles.

For today's pre-stable deployment, select the edge image explicitly:

```bash
sed -i 's|^MINEPANEL_IMAGE=.*|MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:edge|' .env
docker compose pull && docker compose up -d
```

> The first-admin endpoint requires `X-Setup-Token: $SETUP_TOKEN`. A configured token is never logged or returned. If `SETUP_TOKEN` is omitted, retrieve the generated token from `docker compose logs nestjs` and use it before setup completes; it changes on restart.

## Optional backups overlay (D-8, opt-in)

The stock Compose model is unchanged: no helper, no filesystem routes and
`SERVER_FILESYSTEM_ENABLED=false`. Backups require the separate overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.backups.yml up -d
```

Set these operator values in `.env` first (see `.env.example`):

| Variable | Purpose |
|---|---|
| `FS_HELPER_IMAGE` | Digest-pinned helper artifact published by CI (`ghcr.io/minepanelproject/minepanel-fs-helper@sha256:...`); a local tag is acceptable only for a dry run |
| `FS_BACKUP_QUOTA_BYTES` | Positive canonical decimal, identical in backend and helper; no auto-prune |
| `FS_BACKUP_PATH_HOST` | Host directory for published backups, mounted rw at `/backups` |
| `FS_HELPER_TOKEN_PATH_HOST` | Narrowly readable token file mounted ro at `/run/secrets/fs-helper-token` for both services |
| `FS_HELPER_PROBE_PATH_HOST` | Writable `.minepanel-ops` directory on the same filesystem as the data root, mounted at `/probe`; `/data` itself stays read-only |
| `FS_BACKUP_NETWORK` | Name of the private `internal: true` bridge (default `minepanel-fsbackup-network`) |

The helper runs as `1000:1000`, with `read_only: true`, `cap_drop: [ALL]`,
`no-new-privileges`, a tmpfs `/tmp`, CPU/RAM/PID limits and no published ports.
It joins only the private bridge; `nestjs` joins the default app network plus
that bridge. Its rootless healthcheck executes `/fs-helper healthcheck`, which
reads the read-only token and calls the authenticated `/healthz`; no shell or
curl is present in the scratch image.

CI builds the helper image in the image job and publishes a multi-arch
(amd64/arm64) artifact from the same commit after `trusted-lifecycle`; the
published digest is recorded in the workflow summary. The trusted `backup-smoke`
step is green in run `50490451820` (`e94a76e`, helper digest
`sha256:30f9f0b5…`); the flag still defaults to `false` and enablement remains an
explicit operator decision after the operator-local probes in
[`docs/backups.md`](./backups.md) pass. Rollback is setting
`SERVER_FILESYSTEM_ENABLED=false` and recreating `nestjs`; archives, audit rows
and leases are preserved.

## How it works

- `docker compose pull` fetches the configured `MINEPANEL_IMAGE` and `MINECRAFT_IMAGE` before any container is recreated. Both services use `pull_policy: missing` semantics through Compose's explicit pull workflow.
- `MINECRAFT_IMAGE` is required and is the single image identity for the prefetch helper and every managed Minecraft container. The template pins a verified amd64/arm64 manifest digest; changing it is an explicit operator decision.
- The `nestjs` container runs as non-root uid/gid `10001:10001` (fixed in the image): `cap_drop: [ALL]`, `read_only: true`, `security_opt: no-new-privileges`, and a writable tmpfs at `/tmp` only. It reads `/app` and `/mc-data` read-only and writes no persistent application files; logs go to stdout. `group_add: ["${DOCKER_GID:-999}"]` grants the Docker socket group so the non-root process can reach `/var/run/docker.sock`.
- Database role provisioning, ownership sweep and migrations run in the one-shot `migrate` service **before** `nestjs` starts (`depends_on: condition: service_completed_successfully`). The `nestjs` service listens only after that service exits successfully.
- `migrate` is the only service that receives `MIGRATION_DATABASE_URL` (schema owner) and the optional one-time `ADMIN_DATABASE_URL` (superuser). It runs as the same non-root uid/gid `10001:10001` with `cap_drop: [ALL]`, `read_only: true`, tmpfs `/tmp`, no-new-privileges and no volumes, ports, Docker socket or application secrets; it only runs `bun dist/src/db/migrate-cli.js` against the database.
- `nestjs` receives only `DATABASE_URL` (`minepanel_app` by default): DML on runtime tables, SELECT/INSERT only on `audit_log`/`system_events`, no DDL, no `ALTER TABLE ... DISABLE TRIGGER`, no `session_replication_role`, and no access to the `drizzle` schema. The app has no admin or migration URL. `main.ts` runs boot migrations only when `MIGRATION_DATABASE_URL` is explicitly present; otherwise it logs `Database migrations delegated to the migrate service`.
- Role separation and container hardening are **defense-in-depth**, not a complete container boundary: the `nestjs` process is non-root with dropped capabilities and a read-only root filesystem, but its supplementary Docker group still grants Docker-socket authority (root-equivalent on the host by design).
- The backend only exposes port 3000 internally; Caddy is the only service reachable from the internet on 80/443.
- Minecraft server containers are attached to a shared managed bridge (`minepanel_network` by default); Docker inter-container communication is enabled by default, so containers can reach each other on listening ports (per-server networks remain proposed; B-P2-4).
- The host MC data directory is mounted **read-only** into the backend; the actual Minecraft containers mount the same host path read/write.

## Release channels and deployment assets

There is no stable semver release yet: the first stable release, `v1.0.0`, is planned at the closure
of ROADMAP phase 3. Until then the `edge` image, built from every `master` push, is the current
development/cutting-edge channel. Each master push also publishes an immutable
`sha-<full-40-character-commit-sha>` image.

When a stable `vX.Y.Z` tag is published, CI emits matching `X.Y.Z`, `X.Y`,
`X`, `latest`, and immutable SHA tags. Download deployment assets from the same
versioned raw GitHub ref so the Compose, environment template, and Caddyfile
match the image:

```bash
BACKEND_REF=vX.Y.Z
BASE_URL="https://raw.githubusercontent.com/MinePanelProject/minepanel-backend/${BACKEND_REF}"
curl -fsSLo docker-compose.yml "$BASE_URL/docker-compose.yml"
curl -fsSLo .env.example "$BASE_URL/.env.example"
curl -fsSLo Caddyfile "$BASE_URL/Caddyfile"
cp .env.example .env
```

Set `MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:X.Y.Z` for a
stable release, or use the immutable `sha-<full-40>` tag when pinning exactly.
An edge deployment uses `MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:edge`.

## Environment Variables Reference

See `.env.example` for the full list with descriptions and defaults.

Key variables:

| Variable | Default | Notes |
|----------|---------|-------|
| `DOMAIN` | — | **Required.** Caddy uses this for HTTPS. |
| `CORS_ORIGIN` | — | **Required.** Exact frontend origin; not derived from `DOMAIN`. Never `*` in production. |
| `MINEPANEL_IMAGE` | `ghcr.io/minepanelproject/minepanel-backend:latest` | Image used by the `nestjs` service. `latest` is reserved for a future stable release; use `:edge`, a semver tag, or a full SHA tag explicitly. |
| `POSTGRES_PASSWORD` | — | **Required.** Break-glass Postgres superuser (`minepanel`) password; used by the Postgres service and in the one-time `ADMIN_DATABASE_URL`. |
| `DATABASE_URL` | — | **Required.** Runtime app-role PostgreSQL URL (`minepanel_app` default). In Compose this is injected verbatim into `nestjs`; never constructed inside `docker-compose.yml`. |
| `MIGRATION_DATABASE_URL` | — | **Required for the `migrate` service.** Migration-role URL (`minepanel_owner` default); also used by `bun run db:migrate` when set (`drizzle.config.ts` precedence `MIGRATION_DATABASE_URL ?? DATABASE_URL`). Not passed to `nestjs`. |
| `ADMIN_DATABASE_URL` | empty | One-time superuser URL for `migrate` to create/converge the two roles, transfer ownership and set passwords. Leave empty after the first successful run; without it, migrations fail closed if objects are not owned by the migration role. |
| `PANEL_VERSION` | package.json version shipped in the image | Optional display-only override (validated: `[0-9A-Za-z][0-9A-Za-z._+-]{0,63}`) for `GET /api/info`, `/health`, and Swagger; empty, unset or invalid uses the version baked into the image from `package.json`. |
| `SWAGGER_ENABLED` | production: disabled; non-production: enabled | Explicit `true`/`false` overrides the environment default; only the literal `NODE_ENV=production` disables the default (`SWAGGER_ENABLED=false` is the explicit kill switch on host-run deployments). When disabled `/docs` and `/docs-json` return 404. Production must opt in with `SWAGGER_ENABLED=true`; while enabled, the UI and JSON spec are reachable without authentication by anyone who can reach the panel origin through Caddy — enable deliberately or temporarily and restrict at the proxy if needed. |
| `JWT_SECRET` | — | **Required.** Min 32 chars recommended. |
| `ENCRYPTION_KEY` | — | **Required.** Exactly 64 hex characters. |
| `SETUP_TOKEN` | — | One-time first-admin bootstrap secret; configure it explicitly and send it as `X-Setup-Token`. |
| `REQUIRE_ADMIN_APPROVAL` | `true` | New users start as PENDING until an admin approves. |
| `MC_PORT_MIN` / `MC_PORT_MAX` | `25565` / `25665` | Port range for Minecraft server containers. |
| `MC_DATA_PATH_HOST` | **Required** (wizards default `$HOME/.minepanel/mc-data`) | Host data root mounted read-only into the backend at `/mc-data`; also the bind source for Minecraft containers. |
| `MC_DATA_PATH` | `/mc-data` | Base path inside the backend container; Compose fixes it to `/mc-data` (direct backend execution only). |
| `DOCKER_SOCKET` | host socket path | Host Docker socket bind source. Mounting it grants Docker authority; the backend rejects `tcp://`. |
| `DOCKER_GID` | `999` | Host GID owning `DOCKER_SOCKET` (`stat -c '%g' /var/run/docker.sock`); passed to the `nestjs` `group_add` so non-root uid/gid `10001:10001` can use the socket. Set this to the actual socket group on rootless/custom Docker hosts. |
| `DOCKER_NETWORK` | `minepanel_network` | Bridge network used for managed Minecraft containers. |
| `MIN_FREE_DISK_MB` | `2048` | Minimum free disk required to create a new server. |
| `MAX_MEMORY_RATIO` | `0.90` | Max fraction of host RAM allocatable to MC servers. |
| `MINECRAFT_IMAGE` | pinned in `.env.example` | Required image identity shared by prefetch and managed containers; use a multi-arch tag plus digest for stable releases. |
| `MC_CPU_NANO_CPUS` | `2000000000` | Global per-managed-container CPU quota in Docker NanoCPU units; bounded to 0.1-64 CPUs. |
| `MC_PIDS_LIMIT` | `512` | Finite per-managed-container process limit; bounded to 128-32768. |
| `STOP_WARN_SECONDS` | `30` | Seconds to warn players before a graceful shutdown. Integer `0`-`300`. |
| `SERVER_CONSOLE_ENABLED` | `false` | Exact `true`/`false` (anything else disables the feature with a static boot warning). Enables the console command broker (`POST /api/servers/:id/console/commands`; ADMIN, or MOD with a global/scoped `SERVER_CONSOLE_EXECUTE` grant on a visible target) and `capabilities.servers.consoleCommands=true` in `/api/info`. Propagated only to the `nestjs` service; leave off until the trusted Docker smoke gate is green (gate satisfied 2026-12-18, SPEC §17.2.1; default stays `false`). |
| `POSTGRES_VOLUME_NAME` | `minepanel-postgres-data` | Named volume for Postgres data. |
| `CADDY_DATA_VOLUME_NAME` | `minepanel-caddy-data` | Named volume for Caddy certificates. |
| `CADDY_CONFIG_VOLUME_NAME` | `minepanel-caddy-config` | Named volume for Caddy config. |

### Console command broker hardening (Slice 1)

`SERVER_CONSOLE_ENABLED` defaults to `false`; with the flag off the console route returns a uniform `404` before body parsing even for authorised ADMIN/MOD callers and `/api/info` advertises `capabilities.servers.consoleCommands=false`. The Slice 1/2 broker lets ADMIN execute without a permission query and MOD only with a DB-fresh global or scoped `SERVER_CONSOLE_EXECUTE` grant after visibility: a grant never grants visibility, so hidden `REQUEST`/`PRIVATE` targets return the same `404` as absence (no oracle); a visible target without the grant returns `403`. The broker revalidates the fresh principal, visibility, MOD grant and target state from PostgreSQL again immediately before starting the Docker exec (revocation applies to the next request and to the pre-start recheck), and accepts only exact `list` or `say <text>` commands (256 UTF-8 bytes max, no control characters or rewrites). It never reads or returns RCON credentials, opens no RCON port, adds no Compose network/volume, and runs `rcon-cli` inside the managed container via a fixed non-root `docker exec` argv (`User: 1000:1000`, `timeout -k 1s 7s`, one non-empty argument after `--`) with a 10 s monotone deadline, 16 KiB stdout retention, 1 MiB raw stream budget, one slot per server, four global slots, and 6/user + 30/global per-minute rate limits. The 10 s cooldown is a minimum, not an availability guarantee: unknown/drain holds keep the server and charged slot until verified terminal drain proof or safe disposition (no automatic retry/polling; late results discarded; see [docs/servers.md](./servers.md) console incident drill). Audit dispatch is committed before `exec.start`; terminal execute audit and `server.console.completed` commit in one transaction; best-effort failure audit stays `phase: 'unknown'` with no later success event on proof. Command text, output and credentials are never written to audit, system events or logs. `SERVER_CONSOLE_EXECUTE` authorizes no lifecycle, filesystem, plugin or access-management operation; the existing graceful-stop `executeRconCommand` path is unchanged and the console path does not reuse its `Cmd` construction. Enable only after the trusted Docker smoke passes (it validates the managed image's `rcon-cli`, watchdog and runtime user — passed on 2026-12-18 in the `trusted-lifecycle` job, SPEC §17.2.1; the default stays `false`); rollback is only safe after verified drain and exclusive ownership, and is setting the flag back to `false` and restarting only the backend, preserving audit/event rows.

### Minecraft data directory

The default host data root is `$HOME/.minepanel/mc-data`. Compose passes this host path as the daemon bind source and mounts it read-only at `/mc-data` in the backend. Rootful Docker is the shipped default; rootless Docker remains an optional socket override. Root-docker operators should pre-create and `chown` the root for the Minecraft container runtime user. On SELinux, label the directory per local policy — do NOT put `:Z` inside `MC_DATA_PATH_HOST`.

## Reverse Proxy

Caddy is included by default in `docker-compose.yml` and handles:
- Automatic HTTPS (Let's Encrypt)
- HTTP → HTTPS redirect
- Proxy to the NestJS backend, including WebSocket upgrades

No additional configuration is needed for basic HTTPS.

### Custom Caddy Configuration

Edit `Caddyfile` before starting. Example with custom headers:

```
your-domain.com {
    reverse_proxy nestjs:3000
    header X-Frame-Options DENY
}
```

Do not add `tls internal`; Caddy uses public ACME by default.

### Access logging and redaction (canonical requirement)

The stock `Caddyfile` has no `log` directive and therefore writes no HTTP access log.
Do **not** add a bare `log` block or any proxy access logging that records raw callback
traffic. The Microsoft Minecraft account-linking callback
(`/api/me/minecraft-account/callback`) carries one-time `state`/`code` (or
`error`/`error_description`) query values and redirects to the landing URI with
`#receipt=` in the response `Location` header.

**Canonical rule:** any Caddy or other reverse-proxy HTTP access logging in front of
MinePanel **must** delete or redact:

- request URI query fields `state`, `code`, `error`, `error_description`, `iss`;
- the response `Location` header (it carries `#receipt=`);
- the response `Set-Cookie` header and all raw request headers (the hardened filter
  deletes the whole `request>headers` map, covering `Cookie`, `Authorization` and
  `X-Setup-Token`);
- and must not log raw callback query strings, raw request headers or raw response headers.

The named hardened logging variant is `Caddyfile.logging` in the repository root. It is
the reference implementation of the rule: use it **instead of** `./Caddyfile` (mount it
at `/etc/caddy/Caddyfile:ro`) when access logging is required. Its logging block is:

```caddyfile
log {
    format filter {
        wrap json
        fields {
            request>uri query {
                delete state
                delete code
                delete error
                delete error_description
                delete iss
            }
            request>headers delete
            resp_headers>Location delete
            resp_headers>Set-Cookie delete
        }
    }
}
```

Caddy's default access-log encoder already redacts `Cookie`, `Authorization` and
`Set-Cookie` values, and deleting the whole `request>headers` map also removes other
sensitive request headers such as `X-Setup-Token`, keeping the requirement enforceable
when the log format or headers change. Alternative proxies (nginx, Traefik) must apply
equivalent query/header redaction before any access log is enabled.
`bun run check:deployment` enforces this document, the stock `Caddyfile` (no `log`
directive) and `Caddyfile.logging` so a regression is caught in CI.

### Using nginx or Traefik instead

Keep the backend private to the Docker app network. A containerized nginx/Traefik proxy may join that network and proxy to `nestjs:3000`; do not publish the backend port. A host-level proxy requires a deliberately designed host-to-container ingress boundary and must not expose an unauthenticated or host-wide plaintext backend port. The shipped Compose topology supports Caddy; alternative proxy wiring is outside the current release contract.

## Docker Socket

The backend requires access to a **local Unix Docker socket**. The Compose mount binds the host socket at the fixed container path `/var/run/docker.sock`:

```yaml
${DOCKER_SOCKET:-/var/run/docker.sock}:/var/run/docker.sock
```

`DOCKER_SOCKET` in `.env` names the **host** socket path (the bind source). Inside the container the socket is always at `/var/run/docker.sock` (the compose file sets the backend env accordingly). Mounting the Docker socket grants the container host-level Docker authority. The backend rejects `tcp://` or remote endpoints at startup. On rootless Docker, set `DOCKER_SOCKET` to your user socket path (usually under `$XDG_RUNTIME_DIR`), e.g. `/run/user/1000/docker.sock`.

On Windows, Docker Desktop exposes the engine socket at `/var/run/docker.sock` inside containers by default, and translates Windows host paths in bind mounts (`C:\Users\...` for `MC_DATA_PATH_HOST`) to the WSL2/VM filesystem — the shipped defaults in `setup.ps1` work without changes.

## Database roles and upgrades

The database deployment uses three PostgreSQL roles:

- `minepanel` (superuser, `POSTGRES_USER` unchanged): break-glass/administrative role and the one-time `ADMIN_DATABASE_URL` connection.
- `minepanel_owner`: migration role and schema/database owner; used only by the one-shot `migrate` service.
- `minepanel_app`: runtime application role; DML only, with SELECT/INSERT-only privileges on append-only `audit_log` and `system_events`, no DDL, no trigger-disabling privilege, no `session_replication_role`, and no `drizzle` schema access.

These are defaults derived from the usernames in `MIGRATION_DATABASE_URL` and `DATABASE_URL`; changing the names only requires updating `.env`. **`ADMIN_DATABASE_URL` must connect as the existing superuser role `minepanel`, while `MIGRATION_DATABASE_URL` must use the new owner role (not the old superuser URL).** The CLI rejects an admin URL whose role matches either the migration or runtime role before opening any connection, so it cannot demote the only superuser; passwords come from those URLs and must be non-empty, URL-safe or percent-encoded (control characters, backslashes, `<` and `>` are rejected). `migrate` creates the roles idempotently, strips role memberships, sets `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, transfers database/`public`/`drizzle` ownership and existing objects, runs migrations as the owner, then applies runtime grants (including a dynamic revoke on every table carrying `minepanel_append_only_guard` and a fail-closed self-check). Without `ADMIN_DATABASE_URL`, ownership is never changed implicitly; if it encounters objects not owned by the migration role, it fails with `Database objects are not owned by the migration role; run once with ADMIN_DATABASE_URL`.

**Existing single-role deployments (operator explicit upgrade):**

1. In `.env` set the final `DATABASE_URL` (`minepanel_app:<app password>`), `MIGRATION_DATABASE_URL` (`minepanel_owner:<owner password>`), and one-time `ADMIN_DATABASE_URL` (`minepanel:<POSTGRES_PASSWORD>`), then run `docker compose pull && docker compose up -d`.
2. `migrate` provisions/converges both roles, reassigns ownership to `minepanel_owner`, applies migrations as the owner and reapplies grants; its log reports role names and reassignment counts (never URLs or passwords). `nestjs` starts only after `migrate` exits 0.
3. Remove or empty `ADMIN_DATABASE_URL` from `.env` after the first successful run. Re-running `docker compose up -d` then skips provisioning, applies no pending migrations and reapplies grants idempotently.
4. Rollback during the migration window: `minepanel` remains a superuser, so reverting `.env` to the previous `DATABASE_URL=postgresql://minepanel:...` and the previous Compose/image restores the old behavior immediately; the new roles can stay unused. Data is not migrated. `ALTER DATABASE ... OWNER TO minepanel` is the optional full revert.

Fresh installs use the same `.env` including `ADMIN_DATABASE_URL` for the first `docker compose up -d`, then remove it. Role password rotation: update the relevant URL password in `.env` and run `migrate` once with `ADMIN_DATABASE_URL` set. Default privileges cover objects created by `minepanel_owner`; emergency DDL run as the `minepanel` superuser creates objects the app cannot use until `migrate` runs the grants step again. If PostgreSQL server logging is configured with `log_statement=ddl` or `all`, role password statements from the one-time provisioning run may appear in PostgreSQL logs (not enabled by default). `ADMIN_DATABASE_URL` is a superuser credential: do not leave it in `.env` longer than needed.

Direct non-Compose image execution: production boot runs migrations only when `MIGRATION_DATABASE_URL` is explicitly set (or run `bun dist/src/db/migrate-cli.js` with the migration/admin URLs first). When boot runs with `MIGRATION_DATABASE_URL` and the runtime `DATABASE_URL` role differs from the migration role, boot also calls `applyRuntimeGrants` (dynamic append-only revoke and self-check), so future append-only tables stay covered without a separate migrate run; initial role provisioning/ownership sweep still requires `migrate-cli` with `ADMIN_DATABASE_URL` once. Without `MIGRATION_DATABASE_URL` the app logs `Database migrations delegated to the migrate service` and expects an already-migrated database; an unreachable or unmigrated database still fails loudly at startup. `migrate-cli` logs constant configuration diagnostics (missing env, invalid URL/role/password, host/database mismatch, ownership guard) but prints only the generic `Database migration failed` for driver/database errors, so URLs and passwords never reach the logs.

## Container hardening and non-root runtime

The runtime image runs both `nestjs` and `migrate` as fixed non-root uid/gid `10001:10001` (created in the Dockerfile; no `user: root` in Compose), with `cap_drop: [ALL]`, `read_only: true`, `security_opt: no-new-privileges`, and a writable tmpfs at `/tmp` only (`HOME`/`TMPDIR` also point at `/tmp`). Application code and the migrator write no persistent files; `/app`, `/mc-data` and the database are read/network-only, logs go to stdout. The `nestjs` service adds the host Docker socket GID via `group_add: ["${DOCKER_GID:-999}"]` so the non-root process can open `/var/run/docker.sock`; `migrate` has no socket, volumes or ports.

**Requirements and upgrade:** set `DOCKER_GID` in `.env` to the GID that owns the mounted socket: `stat -c '%g' /var/run/docker.sock` (rootful Docker commonly `999`). Rootless Docker sockets are owned by the host user/GID, so set `DOCKER_GID` (and `DOCKER_SOCKET`) accordingly; on hardened hosts where the socket is `root:root`, `DOCKER_GID=0` works as a numeric supplementary gid. Changing `DOCKER_GID` requires recreating `nestjs` (`docker compose up -d`). Existing deployments upgrading to this image must add `DOCKER_GID` before the first `up`; if it is wrong, the backend reports Docker unavailable/health degraded and the container log shows a socket permission error. No database or data migration is involved, and `postgres`/volumes are unchanged. Swagger/OpenAPI at `/docs` and `/docs-json` is enabled by default outside production and disabled in production unless `SWAGGER_ENABLED=true`; disabled routes return 404. Only the literal `NODE_ENV=production` disables the default (`SWAGGER_ENABLED=false` is the explicit kill switch); enabling it in production serves `/docs` and `/docs-json` without authentication on the panel origin, so restrict it at the proxy if it stays on.

## Updating

For a stable release, download the root deployment assets from its matching
`vX.Y.Z` ref, set `MINEPANEL_IMAGE` to the matching `X.Y.Z` tag, then run:

```bash
docker compose pull && docker compose up -d
```

This refreshes the image and recreates changed services; the one-shot `migrate` service runs before the API starts. Existing deployments upgrading to the non-root hardened image must set `DOCKER_GID` for the host socket group in `.env` before the first `up` (rootful Docker commonly 999; check `stat -c '%g' /var/run/docker.sock`). An edge deployment follows `:edge` and is
development/cutting edge, not a stability promise. A semver or SHA-pinned
deployment stays pinned until `MINEPANEL_IMAGE` is changed deliberately.
Migrations are forward-only; to roll back an image, restore a database backup
taken before the migration, then deploy the previous image tag. During a role-separation upgrade rollback, `minepanel` remains a superuser so the previous `DATABASE_URL=postgresql://minepanel:...` and previous Compose/image restore the old behavior immediately; see "Database roles and upgrades" above.
The Compose service uses `pull_policy: missing`, so ordinary `up` reuses an
image already present locally; use the explicit pull command when updating.

## Pinning the image

For reproducible deploys, pin a SHA-based or semver tag:

```env
MINEPANEL_IMAGE=ghcr.io/minepanelproject/minepanel-backend:sha-<full-40>
```

Published images are multi-platform (`linux/amd64`, `linux/arm64`) and include SBOM + provenance attestations.


## Source-build override

To build the image locally instead of pulling from GHCR:

```bash
docker build -t minepanel .
MINEPANEL_IMAGE=minepanel docker compose up -d
```

The Docker build context excludes `.git`, so the build stage runs `bun run build:docker` (the explicit sealed-enrollment build-context mode: exact recorded source/dist hashes plus a fail-closed scan of the copied context for stray sealed-enrollment files). Local and CI builds from a full checkout keep the strict git working-tree gate.

## Logs

```bash
docker compose logs -f nestjs
docker compose logs -f caddy
```

## Troubleshooting

### DNS / ACME challenge fails

Ensure the DNS A/AAAA record for `DOMAIN` resolves to the host **before** starting Caddy. Caddy retries, but the initial certificate request will fail without a resolvable name.

### Private GHCR image / pull errors

If you pin a private GHCR image, log in first:

```bash
docker login ghcr.io
```

### Migration failure

If migrations fail, the one-shot `migrate` service exits non-zero and `nestjs` does not start (`depends_on: service_completed_successfully`). Inspect `docker compose logs migrate` (its error line is the generic `Database migration failed`, never a URL or password) and `docker compose logs nestjs`. For `Database objects are not owned by the migration role`, set the one-time `ADMIN_DATABASE_URL` and rerun `docker compose up -d`, then remove it. Do not edit `drizzle/` SQL or the journal by hand; fix the generation inputs and regenerate. If the app starts with an unreachable or unmigrated database it fails at database connect, not with a silent degraded state.

### Socket permission errors

If you see Docker daemon unreachable errors, verify the socket path and permissions, and set `DOCKER_GID` to the socket's owning GID (`stat -c '%g' /var/run/docker.sock`) before recreating `nestjs`. The backend runs as non-root uid/gid `10001:10001`; it can only open the socket through that supplementary group. Rootless Docker sockets live under `$XDG_RUNTIME_DIR`; set `DOCKER_SOCKET` and `DOCKER_GID` accordingly.
### Prefetch service

The `minecraft-image` service pulls the required `MINECRAFT_IMAGE` identity
and creates the managed-Minecraft bridge, then exits cleanly. If it fails, the
`nestjs` service will not start because of the successful-completion
dependency.

### CORS, secure cookies, and CSRF

Authenticated browser requests use HttpOnly cookies. In production the backend emits `Secure; SameSite=None; Partitioned; Path=/` (CHIPS) for both session cookies; development omits `Secure` and `Partitioned` and uses `SameSite=Lax`. The supported hosted-browser contract is a public HTTPS PWA used with browser environments that provide the required secure-context, partitioned-cookie, and Web Locks behavior; Web Locks coordinate refresh authority where required. PKCE is not implemented or required for Stable-v1 and remains conditional future compatibility work only if browser requirements expand. Universal, legacy-browser, arbitrary embedded-WebView, and private/LAN-origin compatibility is not claimed.

`CORS_ORIGIN` must be the one exact frontend origin (for example `https://minepanel.xyz`), must use `https://` in production, and must never be `*`. CORS permits that frontend to read credentialed API responses; it does **not** prevent a malicious site from submitting a cookie-bearing HTML form.

The API therefore rejects every HTTP `POST`, `PUT`, `PATCH`, or `DELETE` request that supplies an `Origin` header other than the canonical `CORS_ORIGIN` (or the API's own origin — same-origin callers such as the Swagger UI at `/docs`), returning `403 {"error":"CsrfOriginForbidden"}`. This protects bodyless form-targetable actions such as session invalidation and server lifecycle operations. Browser requests from the configured frontend must preserve their exact `Origin` header. Origin-less mutating requests remain supported for non-browser automation and CLI clients; do not expose a browser client through a different origin. `OPTIONS` preflights and read-only methods are not subject to this check. Socket.IO/Engine.IO enforces its own matching Origin admission.

### API errors and request IDs

Every request receives a bounded server-trusted `X-Request-Id`, echoed in
stable error responses as `requestId`. Invalid client IDs are replaced with a
UUID. Errors use `{ statusCode, error, message, details, requestId }`; clients
must switch on `error`, not human text. Login keeps coarse source throttling
and adds bounded account/source progressive penalties in process memory. This
state is intentionally local to one backend instance and expires automatically;
use a shared external limiter only if deployment topology later requires it.

### Retained Minecraft data cleanup

Deleting a server is synchronous at the API layer but deliberately retains world data at `$MC_DATA_PATH_HOST/$SERVER_UUID`. Runtime deletion does not remove files. If cleanup is required, use an exact root and UUID; display and verify the target first. This guarded command has no wildcard and warns that deletion is irreversible:

```bash
: "${MC_DATA_PATH_HOST:?Set MC_DATA_PATH_HOST to an absolute host data root}"
: "${SERVER_UUID:?Set SERVER_UUID to the exact server UUID}"
case "$MC_DATA_PATH_HOST" in /*) ;; *) echo "MC_DATA_PATH_HOST must be absolute" >&2; exit 1 ;; esac
if [[ ! "$SERVER_UUID" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-5][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$ ]]; then
  echo "SERVER_UUID must be a UUID" >&2
  exit 1
fi
target="$MC_DATA_PATH_HOST/$SERVER_UUID"
printf 'Deletion target: %s\n' "$target"
printf '%s\n' 'WARNING: this permanently deletes retained Minecraft data and cannot be undone.'
read -r -p 'Type DELETE to continue: ' confirmation
[ "$confirmation" = DELETE ] || { echo "Aborted."; exit 1; }
rm -rf -- "$target"
```

> Never share `docker compose config` output: Compose interpolation renders `DATABASE_URL`, `POSTGRES_PASSWORD`, `JWT_SECRET`, and `ENCRYPTION_KEY` values into the expanded configuration. Redact secrets before posting any config output.

### Notifications email/webhook (SMTP and HTTPS, default off)

Increment B adds an SMTP email channel behind `SERVER_NOTIFICATIONS_SMTP_ENABLED=false`;
increment C adds an HTTPS webhook channel behind `SERVER_NOTIFICATIONS_WEBHOOK_ENABLED=false`
(both require the existing `SERVER_NOTIFICATIONS_ENABLED=false`, all exact `true`/`false`,
boot-only; invalid values disable with a static warning). `capabilities.notifications.webhook`
reflects local static-config effectiveness only. Full behaviour, caps, retention, receiver
HMAC/replay contract and maintenance are in [`docs/notifications.md`](./notifications.md).

Relay configuration is static deployment config: `NOTIFICATIONS_SMTP_HOST` (canonical public DNS
name), `NOTIFICATIONS_SMTP_PORT` (`465` implicit TLS or `587` mandatory STARTTLS),
`NOTIFICATIONS_SMTP_FROM`, `NOTIFICATIONS_SMTP_ALLOWED_IPS` (public unicast relay IPs/prefixes),
optional `NOTIFICATIONS_SMTP_USERNAME` plus `NOTIFICATIONS_SMTP_PASSWORD_FILE` (0600 regular file),
optional `NOTIFICATIONS_SMTP_CA_FILE`, `NOTIFICATIONS_SMTP_CONFIG_REVISION` and
`NOTIFICATIONS_PUBLIC_URL` (bare `https://` origin). Compose passes these variables with
off/empty defaults to the backend only; secret files are not baked into Compose, flags or the DB
and must be mounted read-only for the app UID (absent/unreadable files disable email only).
Changing `NOTIFICATIONS_SMTP_CONFIG_REVISION` rotates the email activation floor and invalidates
old queued jobs; rotate it after a restore and restart with all workers quiesced. There is no
admin config/test-send UI or API.

Webhook configuration is also static deployment config only:
`NOTIFICATIONS_WEBHOOK_BINDINGS_FILE` (0600 JSON owned by the backend UID, 1–8 bindings, one per
assigned user, each `{id,userId,url,allowedIps,secretFile,keyId,caFile?}`, exact public HTTPS
origin/path, public-only IP allowlist, per-binding 0600 HMAC secret and optional 0600 CA),
`NOTIFICATIONS_WEBHOOK_CONFIG_REVISION` and `SERVER_NOTIFICATIONS_WEBHOOK_ENABLED`. Compose passes
these variables with off/empty defaults to the backend only; mount bindings and secret files
read-only for the app UID (missing/invalid files disable webhook only). The receiver owns HMAC
verification, constant-time compare, ±300 s timestamp/replay window, delivery-ID dedupe for at
least 24 h, key rotation and firewall/egress enforcement for approved public HTTPS destinations.
Changing `NOTIFICATIONS_WEBHOOK_CONFIG_REVISION` rotates the webhook activation floor and
invalidates old queued jobs; rotate it after a restore and restart with all workers quiesced.
There is no admin configuration, test-send or manual resend/requeue UI or API.

While SMTP or the whole notifications feature is off, no background worker runs; the operator
must run the bounded owner-invoked maintenance path at least daily while retained notification
data exists (including after downgrading):

```bash
DATABASE_URL=postgresql://... bun run notifications:maintenance
```

It only reaps/expires/cleans notification tables and never claims or sends. Do not enable SMTP or
webhook without the item-15 enable evidence, a real relay/receiver test and explicit owner
approval; keep all notification flags false.

### Player management flags (Slice A/B)

| Variable | Default | Values | Notes |
|---|---|---|---|
| `SERVER_PLAYER_MANAGEMENT_ENABLED` | `false` | exact `true`/`false` | Boot-only. Invalid disables and logs a static warning. Installs the dedicated `/api/servers/:id/player-management` subtree ingress: while off, every method/preflight/alias is a uniform bodyless `Cache-Control: no-store` 404 before body parsing/auth/DB/Docker. When on (B2.2) only the exact GET routes `/online` and `/whitelist` are registered behind cookie auth; whitelist remains ADMIN-only, writes/status/journal routes do not exist, and `/api/info` exposes `playerManagement` plus `playerManagementWrites: false`. Production sealed enrollment remains empty, so eligible reads return fixed `409 PlayerCapabilityUnsupported` with no live proof/Docker exec. |
| `SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED` | `false` | exact `true`/`false` | Boot-only; exact `true` logs a static warning that no writes are installed in B2.2. Writes are never enabled by this flag in B2.2; keep both off until enable gates pass. |

**B2.2 Stage 2 read budget (provisional, in-process).** When the main flag is on, both exact GET routes share monotone 60 s fixed windows anchored at a bucket's first charged attempt: **6 attempts/min per authenticated principal** (`req.user.id`) and **12 attempts/min per client host/IP** (`req.ip` from the existing `trust proxy = 1` Caddy boundary; never the target server UUID). Both maps are bounded at 1,024 buckets, idle-pruned only after clean window expiry, and fail closed with the next provable clean-window `Retry-After` when full (no active eviction or early refill). A well-formed authenticated GET is charged after ingress and the global guard order (`JwtAuthGuard` → `RolesGuard` → `PermissionsGuard` → `ThrottlerGuard`) and before the controller calls any service DB/proof lookup, so hidden/absent/visible-forbidden targets consume budget without leaking target state. Off/invalid flags, valid/invalid preflight, bad ingress shapes and missing/invalid/guard-rejected credentials do not charge. Either budget exhausted returns fixed `429 {"statusCode":429,"error":"RATE_LIMITED","message":"Too many requests"}` with `Cache-Control: no-store`, applicable route CORS headers, exposed `Retry-After` and genuine remaining seconds; no controller service DB/proof or Docker call. Provisional tunables live in `src/player-management/player-read-budget.ts` and must be re-reviewed with Pi capacity measurement; there is no durable/daily quota, polling, caching, batching, retry or second slot map. The global Nest IP throttle (10/min/IP per handler) and B1 lane/aggregate limits remain unchanged. A B1 lane/global capacity hold returns 429 without a reliable `Retry-After`; genuine management/global IP windows carry seconds. Whitelist stays ADMIN-only in this increment; legacy `WHITELIST_MANAGEMENT` grants await Aether/operator inventory and disposition and no grants are modified. Production sealed enrollment remains empty, so eligible reads return fixed 409 `PlayerCapabilityUnsupported` with zero live proof/Docker exec; keep both flags false until all enable gates pass.

### Extensions (Item 14, flag-off)

| Variable | Default | Values | Notes |
|---|---|---|---|
| `SERVER_EXTENSIONS_ENABLED` | `false` | exact `true`/`false` | Boot-only. Invalid disables and logs a static warning. Installs the exact-subtree `/api/servers/:id/extensions` pre-parser ingress, the ADMIN-only read routes, Swagger paths and `/api/info` `capabilities.servers.extensions` (`version: 1, manage: true, writes: boolean`). While off, every method/alias/encoding/preflight/HEAD under that subtree is a uniform bodyless `Cache-Control: no-store` 404 before body parsing/auth/throttle/DB/Docker/network. |
| `SERVER_EXTENSIONS_WRITES_ENABLED` | `false` | exact `true`/`false` | Boot-only; requires the master flag. `EXTENSIONS_WRITE_PATH_INSTALLED` remains `false`, so effective writes stay `false` even when requested (static warning; every mutation shape including `POST /operations` remains a bodyless 404). Gate B increment 2 ships the flag-gated admission implementation in code only; keep both flags off. |
| `SERVER_EXTENSIONS_CONTROL_DIR` | empty | canonical absolute path | Host custody mount (design `/run/minepanel/extensions-v1` from `/var/lib/minepanel/extensions-v1/control`), read-only for the backend. Empty leaves custody unconfigured (`not_enrolled`/`unavailable`); relative, `.`/`..` or trailing-slash values warn and disable custody. The base `docker-compose.yml` passes the variable through but must not mount the custody tree until Gates B–D pass (`check-deployment-contract.mjs` currently forbids `extensions-v1` there). |
| `SERVER_EXTENSIONS_STATE_DIR` | empty | canonical absolute path | Host root of the private off-tree extension store (`<root>/<serverId>/packages/<packageId>/<sha256>.jar` and `<root>/<serverId>/ops/<opId>/journal.json`, design §2.1). The backend process never opens or mounts this store; it passes host pathnames to one-shot helper containers through the Docker daemon, so a containerized backend that cannot see the store is the supported placement: the networkless inspector bind-mounts only the exact sealed slot read-only at `/inspect/artifact.jar` and rehashes it in-helper, the custody helper uses the state root as `/state:rw`, the storage probe binds the state root read-only as `/state` and measures its `statvfs(3)` counters and the per-server subtree `<state>/<serverId>`; empty refuses inspection (`INSPECTOR_UNAVAILABLE`/`INVALID_REQUEST`), intake (`CUSTODY_DIRS_UNAVAILABLE`) and the storage probe (`INVALID_REQUEST` → `503 ExtensionUnavailable` at admission, `PROBE_UNAVAILABLE` pre-effect). Base compose passes it through only; no mount is added while the flags stay off. |
| `SERVER_EXTENSIONS_INBOX_DIR` | empty | canonical absolute path | Host root of the operator-curated read-only inbox (`<root>/<releaseId>.jar`, design `/var/lib/minepanel/extensions-v1/inbox`, root:minepanel-ext-ro `0440`). The custody helper binds only the exact approved leaf read-only during intake; empty refuses intake (`CUSTODY_DIRS_UNAVAILABLE`). Base compose passes it through only; no mount is added while the flags stay off. |
| `EXTENSIONS_INSPECTOR_IMAGE` | empty | `<repo>@sha256:<64 hex>` | Digest-pinned helper image for every one-shot networkless helper container (fs-helper modes `inspect`, `custody <verb>`, `prestart`, `verify-pair`, `storage-probe`). Tags, missing digests or whitespace are refused. Empty leaves the inspector/probe/helper unavailable; nothing runs while the flags are off. |

Gate A ships migration `0037_extensions_gate_a.sql` (four tables: enrollments, sets, extensions,
operations with least-privilege runtime grants); Gate B increment 2 ships forward-only
`0038_extensions_gate_b_operations.sql` (operations `intent_hash` NOT NULL + 64-hex CHECK,
active-actor unique and terminal `(finished_at,id)` retention indexes; runtime grants unchanged)
and the flag-gated `POST /api/servers/:id/extensions/operations` admission implementation behind
the still-false boot snapshot. Admission enforces ADMIN + live refresh visibility ordering,
canonical UUID `Idempotency-Key`/strong `If-Match`, exact body shape, replay/conflict, stale
revision, fences/budgets and persists `ADMITTED` with audit/event in one transaction. Gate B
increment 3 adds `0039_even_speedball.sql` (operations `attempts` integer default 0 with `0..8`
CHECK and the partial `(deadline_at,id)` watchdog index; runtime grants unchanged) plus the
service-level worker state machine (`claim`/`advance`/`failPreEffect` strict CAS under the `7332`
lifecycle fence with audit/event per transition), the dispatch-time pre-effect recheck and
committed `FAILED` refusal recording, the host drain flag (`503` on new admission, `HOST_DRAIN`
for new claims, existing work settles), the bounded watchdog (`FAILED LEASE_EXPIRED` before
publish intent, `AMBIGUOUS LEASE_EXPIRED` after) and worker-lane/quarantine enforcement. Gate B
increment 4 adds the bounded artifact-inspection approval cross-check and the networkless
inspector execution path: `ExtensionsInspectorService` starts one
digest-pinned networkless one-shot helper container (`inspect` mode, exact slot `:ro` bind only,
`1000:1000`, caps dropped, no-new-privileges, read-only rootfs, 16 MiB /tmp, 128 MiB / 0.5 vCPU /
32 PIDs, 25 s hard deadline), lets the helper rehash and validate the sealed slot without the
backend ever opening the store path, proves image/labels/mounts and binds the bounded receipt to
server/op/slot/digest/policy. With the flags off it returns `WRITES_DISABLED` before any
filesystem, Docker or database work. Gate B increment 5 adds the host custody layout and the
networkless helper `custody <intake|verify|journal>` mode (anchored dirfds under
BENEATH/NO_SYMLINKS/NO_MAGICLINKS/NO_XDEV, exclusive `0600` staging, sealed `0400` off-tree
store copy, strict bounded v1 journal with the backend seal) plus the flag-off
`ExtensionsCustodyService` boundary, which derives the trusted request from committed DB state
(operation row, host custody record, boot catalog approval, configured roots), invokes one
networkless one-shot helper container and writes one coarse audit row (no digests/paths/bytes),
holding no SQL lock across the helper call. Gate B increment 6 wires the real prestart
verifier into enrolled start/restart/restore-owned start (helper `prestart` stopped-tree scan
plus final host/catalog/Docker/lease/authority recheck before Docker start, typed refusal
reasons, create-path gate; works with both flags off; unenrolled lifecycle unchanged). Gate B
increment 7 adds the narrow D-8 pair verification (`fs-helper` `verify-pair` mode /
`verify_pair_dirfd`, exact pair directory `:ro`, no `Store::open` or shared helper flock) and
the flag-off `ExtensionsD8Service` gating for update/remove/rollback: predecessor/checkpoint
proof, reverified sealed checkpoint bytes, verified historical-receipt rollback, predecessor
protection inheritance, dispatch-time verified receipt persistence with the 250 ms freshness
boundary, and migration `0040_whole_calypso.sql` (`d8_receipt`/`d8_receipt_sha256` and
`server_extensions.predecessor_receipt` columns with object/size/pair/64-hex CHECKs; journal
row 41, runtime grants unchanged). Admission honours drain, the
worker lane ceiling and quarantine. Gate B increment 8 delivers the real (DI-level) effect
dispatch with helper custody publish/rollback, post-effect live-tree verification, terminal
inventory projection and quotas (migration `0041_sticky_toxin.sql`, journal row 42). Gate B
increment 9 adds the host-only operator command `extensions-maintenance` (enroll, rebaseline,
retire, tombstone, drain) with its durable out-of-process drain; durability uses the existing
four relations (no new migration) and the command's own gate refuses `WRITES_DISABLED` while
the effective write path is not installed. Gate B increment 10 adds the gated host-only
long-lived `extensions-worker` process (bounded durable-drain loop with interval/jitter, PG
session advisory-lock single instance, SIGTERM/SIGINT after the in-flight pass settles,
single-JSON-line output) plus the flag-off error/timeout/leak sentinel tests; it refuses
`WRITES_DISABLED` while the write path is uninstalled. Gate B increments 11–12 add the PG17
e2e evidence, the real helper-flock coexistence drill and the independent-review fixes for the
custody intake/publish boundary (`custody intake` final-component mount exception, idempotent
content-addressed intake, non-resumable `STAGED`, boot-pinned catalog in the custody runner).
Gate C increment 1 makes the activation blockers explicit in the wired pipeline: a mandatory
networkless inspector gate before any `PUBLISH_INTENT` (refusal `ARTIFACT_REJECTED` or
`INSPECTOR_UNAVAILABLE`), rollback from the verified sealed checkpoint without the inbox
artifact, the predecessor D-8 receipt preserved across enable/disable, and the 250 ms
authorization freshness plus live refresh-session re-check immediately before the publish
helper container. Gate C increment 2 adds the measured design §4 storage floors: the
`storage-probe` helper mode measures host `statvfs(3)` free bytes/inodes and the per-server
project usage (private store plus loader tree) and the backend refuses `422 InsufficientResources`
at admission / `INSUFFICIENT_RESOURCES` or `PROBE_UNAVAILABLE` pre-effect, fail-closed when the
filesystem cannot report its counters. Gate C increment 5 closes four activation blockers:
the inspector hashes the exact `:ro` sealed leaf in the helper so the backend never opens the
store path (containerized topology supported), reduction (`disable`/`remove`) no longer
requires re-approval or inspection of outgoing bytes while boot still refuses remaining
revoked enabled items, every publish action (install/enable/disable/rollback included) proves
a fresh exact stopped target and complete anchored Rust live pre-state before mutation, and
`ExtensionsCustodyService.run()` refuses `publish` as the sole-entry boundary. Reciprocal fences still block
lifecycle/backup, restore, file and RCON work on active extension operations, plus
restore/file/delete refusal on enrolled targets. No default enrollment, no effective write
path (admission code stays flag-off) and no enablement: keep both flags `false` and leave
`SERVER_EXTENSIONS_CONTROL_DIR` empty until Gate B–D evidence and explicit owner approval.

#### Extensions operator maintenance and worker (proposed, flag-off)

A version-matched, host-only command for design §2.1/§5/§6 (no HTTP route, no daemon, not in
the runtime image — run from the repository checkout at the database migration version):

```
EXTENSIONS_MAINTENANCE_DATABASE_URL=postgresql://<owner-role>:<password>@host:5432/<db> \
FS_DEPLOYMENT_ID=<installation-id> \
SERVER_EXTENSIONS_CONTROL_DIR=/var/lib/minepanel/extensions-v1/control \
SERVER_EXTENSIONS_STATE_DIR=/var/lib/minepanel/extensions-v1/state \
MC_DATA_BIND_SOURCE=/srv/mc-data \
bun run extensions:maintenance enroll|rebaseline|retire|tombstone --server <uuid> --ticket <id>
bun run extensions:maintenance retire ... --backup-id <uuid> --custody-dir <dir>
bun run extensions:maintenance drain [--limit <1..16>]
```

Use root for custody and the owner/break-glass database URL, never the runtime role. Fence
ingress, supervised/direct starts and stale workers first, verify the exact stopped binding and
files, preserve evidence; the command fsyncs host changes. `enroll` and `rebaseline` write a
host hold first, then the DB enrollment/baseline `server_extension_sets` revision and
`server.extension.resolve` audit rows, clear the DB hold and release the host hold.
`retire` (de-enrollment for deletion only) requires a final same-server `SUCCEEDED` backup for
the bound container, no active/unresolved operation, an empty loader directory and a private
custody directory; it writes the `retiring` hold, moves the retained state tree to
`<custody-dir>/<serverId>/<retireId>/state` with `evidence.json`, then deletes the extension
projection/set/enrollment rows and audits the retirement in one owner transaction under the
`7332` fence (operation history/audit stay). `tombstone` publishes the `retired` host record
only after committed readback matches the retirement audit; the tombstone blocks start, restore,
re-enrollment and recreation for that ID and outlives server deletion. `drain` is a bounded
one-shot pass: it claims pending `ADMITTED` operations through the existing worker/effect path,
then runs the bounded watchdog; it refuses `WRITES_DISABLED` while the write path is
uninstalled, never re-executes `PUBLISH_INTENT`/`RUNNING`, never overwrites terminal rows and
writes no SQL of its own. Exit codes: `0` ok, `2` usage, `3` policy/precondition refusal,
`4` flag/write-path gate, `5` environment/database/custody unavailable; output is one JSON line
with bounded codes only (no paths, digests, bytes or credentials). Disagreement, interruption
or a refused preflight stays fenced; no silent repair. The offline rollback tree is preserved
evidence, not an automatic restore; to roll back the code, close write intake, drain/seal with
this command, restart with writes off (or both flags off) and keep the fences/schema/recovery
tools until safe disposition. Both flags stay `false`, `EXTENSIONS_WRITE_PATH_INSTALLED` stays
`false` and the custody mount stays unprovisioned in this file and `.env.example`. Full verb,
precondition, refusal and rollback runbook: [docs/extensions.md](./extensions.md) ("Operator
maintenance"). Full Gate A contract, custody layout, pinned Paper/Fabric readiness proof and
remaining gates: [docs/extensions.md](./extensions.md).

**`extensions-worker` (long-lived worker process, proposed and gated).** The same
version-matched, host-only checkout also exposes `bun run extensions:worker`: a bounded loop
over the same durable drain + watchdog pass as `drain` (`--interval-ms <100..3600000>`,
`--jitter-ms <0..600000>` at most the interval, `--limit <1..16>`, optional
`--passes <0..9999>` with `0` = until signal). A dedicated PostgreSQL session advisory lock
(key `7333`) enforces a single instance: a second worker exits
`{"ok":false,"verb":"worker","refusal":"WORKER_ALREADY_RUNNING"}` with code `3`. `SIGTERM`
and `SIGINT` stop the loop between passes so the in-flight pass settles its operation; one
JSON line with bounded counters is printed on exit, never a path, digest, byte count, URL or
credential. Exit codes match `extensions-maintenance` (`0`/`2`/`3`/`4`/`5`); it refuses
`WRITES_DISABLED` (exit `4`) while `EXTENSIONS_WRITE_PATH_INSTALLED=false`, so the unit stays
inert until enablement. Example unit for a future enablement (keep disabled and both
extension flags `false` now):

```ini
[Unit]
Description=MinePanel extensions worker (Item 14, flag-off)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/minepanel-backend
EnvironmentFile=/etc/minepanel/extensions-worker.env
ExecStart=/usr/local/bin/bun run extensions:worker --interval-ms 5000 --jitter-ms 1000 --limit 4
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=120
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target
```

The environment file uses the same operator variables as the maintenance command
(`EXTENSIONS_MAINTENANCE_DATABASE_URL` owner/break-glass URL, `FS_DEPLOYMENT_ID`,
`SERVER_EXTENSIONS_CONTROL_DIR`, `SERVER_EXTENSIONS_STATE_DIR`,
`MC_DATA_BIND_SOURCE`/`MC_DATA_PATH`) plus `SERVER_EXTENSIONS_ENABLED=false` and
`SERVER_EXTENSIONS_WRITES_ENABLED=false` until Gates B–D and explicit owner approval exist.
Full runbook and sentinel coverage: [docs/extensions.md](./extensions.md) ("Extensions
worker").
