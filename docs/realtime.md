# Real-Time WebSocket API

## Endpoint

- **URL:** `/socket.io` (Socket.IO v4)
- **Transport:** WebSocket with Engine.IO polling fallback
- **Credentials:** required (`withCredentials: true`)
- **Origin:** exactly one configured browser Origin (`CORS_ORIGIN`); foreign, null, malformed, or missing-Origin-with-cookie requests are rejected

## Phase 1 scope

The only real-time event in Phase 1 is `system.stats`, a host-metrics broadcast sent to authenticated ADMIN sockets.

## Authentication

Two paths are accepted:

1. **Cookie-first:** connect with a valid `access_token` HttpOnly cookie from the allowed Origin.
2. **Fallback:** if no cookie is present, the socket may emit exactly one `auth` event within 5 seconds with `{ accessToken: string }`.

- Invalid/expired/wrong-purpose/malformed cookie → immediate silent disconnect, no fallback.
- Second `auth` event, timeout, malformed payload, or verification failure → silent disconnect.
- No `auth.success`, `auth.error`, status, or token-bearing response is ever emitted.

## Authorization

Only ACTIVE ADMIN principals with an ordinary (non-temporary) access token and no pending forced password change receive `system.stats`. USER, MOD, PENDING, BANNED, temporary-recovery, and must-change-password sessions are disconnected silently after verification.

Tokens are revalidated before every collection and again immediately before each volatile room emission. Demotion, ban, or expiry disconnects the socket before the next broadcast.

## Event: `system.stats`

```json
{
  "totalRamMb": 32768,
  "usedRamMb": 8192,
  "freeDiskMb": 512000,
  "cpuCount": 8
}
```

- `totalRamMb` — host total RAM from Docker `info.MemTotal`.
- `usedRamMb` — `totalRamMb - freeRamMb`, where `freeRamMb` is `node:os.freemem()` (host free memory
  as the backend process sees it). The two values come from different sources, so treat the result as
  display telemetry: it is never used for admission or authorization.
- `freeDiskMb` — free space on the data root, measured with `fs.statfs(MC_DATA_PATH)` (fixed to
  `/mc-data` in Compose).
- `cpuCount` — host CPU count from Docker `info.NCPU`.

No timestamp, user, token, Docker ID, path, total disk, free RAM, or server data is included.

## Cadence

- First authenticated ADMIN triggers an immediate collection.
- One shared 10-second interval broadcasts while at least one eligible ADMIN is connected.
- All ADMIN sockets share the same poll; adding sockets adds no extra Docker calls.
- A cached snapshot (< 10 seconds old) is sent directly to a newly authenticated ADMIN.
- The immediate post-auth delivery is non-volatile (guaranteed first packet — a volatile event is dropped while a fresh polling transport is still establishing). Periodic ticks use volatile emission so stale snapshots are dropped rather than queued for disconnected clients.

## Degradation

If Docker or the host filesystem returns malformed/unavailable data, that tick is suppressed (no fabricated/partial/stale payload). Collection resumes automatically on the next valid tick.

## Local-host invariant

`totalRamMb`, `usedRamMb`, and `freeDiskMb` are valid only because the backend and Docker daemon run on the same host while the backend's `/mc-data` mount and the daemon's `MC_DATA_BIND_SOURCE` expose two views of the same physical data root. Compose enforces that relationship through a read-only backend mount and a host-side bind source; the runtime does not independently prove path identity.


## Read-only console/log streaming (`/console-stream`, D-6, Slice 1)

Normative contract: `SPEC.md` §17.2.2. The feature is behind `SERVER_CONSOLE_STREAM_ENABLED=false`
(default, exact `true`/`false`; invalid disables with a static boot warning). With the flag off the
namespace is unavailable, `POST /api/realtime/ticket` returns 404, and `/api/info` advertises
`capabilities.realtime.consoleStream=false`. `/api/info` advertises `true` only when the flag is on;
`websocketTicket` stays `false` and `/` (`system.stats`) keeps its cookie-first handshake unchanged.

- **Ticket:** authenticated `ADMIN`/`MOD` `POST /api/realtime/ticket` with `Content-Type:
  application/json` and body exactly `{ "serverId": "<uuid>" }` (extra fields rejected without
  reflection). Requires both ordinary session cookies: access via the JWT guard and refresh verified
  without rotation (signature, expiry, purpose, `jti`, `sub`, unexpired refresh row). MOD needs
  `SERVER_CONSOLE_READ` (global or scoped); the grant never grants visibility (hidden/absent/`CREATING`
  -> 404, visible without grant -> 403; `SERVER_CONSOLE_EXECUTE` does not substitute). Response
  `200 { ticket, expiresAt }`; `Cache-Control: no-store` on success and errors; source throttle
  5/min plus per-principal 3/min and global 30/min. Tickets are opaque 43-char base64url (32 CSPRNG
  bytes), stored only as SHA-256 digest, single-use, server-bound, one pending per principal, at most
  128 pending globally. Failures: `400 ValidationError`, `401 ConsoleSessionInvalid`, `403`, `404`,
  `409 ConsoleTargetUnavailable`, `429 RATE_LIMITED`, `503 ConsoleStateUnavailable`.
- **Namespace:** static Socket.IO namespace `/console-stream`, WebSocket transport only (polling/SSE
  or muxing rejected fail-closed), `CONNECT` auth exactly `{ ticket }` (ticket in query or extra auth
  keys rejected). Raw `Origin` identity must equal the minted origin (native clients may use no
  Origin); the ticket is consumed atomically before any DB check, and one socket binds automatically
  to its ticket server (`subscribe`/re-target not supported). One reader per server, one per user,
  eight globally; a second observer receives `STREAM_BUSY` without queueing. Connection admission
  shares `SocketReservationService` (one claim per raw Engine.IO connection, 5 s auth budget, no
  namespace hopping).
- **Events (server -> client):** `server.console.stream.started { streamId, serverId, expiresAt }`
  (only after the reader opened, start audit committed and final policy revalidated),
  `server.console.stream.chunk { streamId, seq, lines: [{ channel: 'stdout'|'stderr', text }],
  omittedLines }` with mandatory client ACK (at most one batch in flight, <= 1 batch/s, <= 8 KiB
  JSON after escaping, ring <= 32 KiB / 64 lines, 3 s ACK/writable timeout -> `SLOW_CONSUMER`; no
  silent drop/replay), and at most one best-effort `server.console.stream.stopped { streamId, code }`.
  No client command/input/subscribe events. Stop codes: `STREAM_ENDED`, `STREAM_EXPIRED`,
  `STREAM_IDLE`, `STREAM_REVOKED`, `TARGET_UNAVAILABLE`, `STREAM_BUSY`, `RATE_LIMITED`,
  `SOURCE_UNAVAILABLE`, `SOURCE_LIMIT`, `STREAM_OPEN_TIMEOUT`, `SLOW_CONSUMER`, `STATE_UNAVAILABLE`,
  `AUDIT_UNAVAILABLE`.
- **Source/revocation/audit:** Docker Engine managed-container logs (`follow=true, tail=0`,
  stdout+stderr, no `since`/stdin/attach), inspect exact container/labels/`Running`/`Tty=false`,
  framed multiplex parser, per-line raw limit 1 KiB, UTF-8 replacement, ANSI/CSI/C0/C1 and
  bidi/line-separator sanitization (not redaction), 64 KiB/s + 128 KiB burst raw budget. Policy is
  rechecked DB-fresh before every batch and every 2 s on quiet streams (1 s timeout); role change,
  refresh rotation/revocation, ban, forced recovery, grant/access loss, target change or DB
  uncertainty aborts the reader and drops pending lines, closing a quiet stream within 3 s plus
  scheduling. `server.console.stream.started` (SUCCESS `{ streamId, source: 'docker_logs' }`) is
  committed before `started`/any chunk; `server.console.stream.stopped` is best-effort metadata only
  (`streamId`, `durationMs`, `reason`, `sentBytes`, `omittedLines`). Log content, tickets, digests,
  Docker IDs and raw errors are never in audit, events or logs; no `system_events` row is emitted.
- **Enable gate:** flag stays `false` by default; unit + PostgreSQL e2e (mocked Docker log seam) are
  green. The trusted smoke harness (`scripts/docker-lifecycle-smoke.mjs`) spawns the backend with
  `SERVER_CONSOLE_STREAM_ENABLED=true` in its harness child environment only (defaults stay `false`)
  and exercises ticket/namespace/started/chunks/ACK/revocation/slot-release/invariants in the CI
  `trusted-lifecycle` job. **Evidence (2026-12-19):** run `50415735885` at `b9ab5fb` logged
  `trusted console stream Slice 1 smoke checks passed`, so the enable gate is **satisfied**; the flag
  still defaults to `false`.
  Recommended before enabling in production: isolating ban/forced-recovery from the refresh-row
  branch remains open. Covered by PG e2e/unit: rotation, demotion, logout, target-change,
  expiry-cap and idle close, source throttle bucket, 8-global slot cap, open-timeout/`SLOW_CONSUMER`/
  ACK-stall timing (injected timings through `.overrideProvider(CONSOLE_STREAM_TIMINGS)`; the idle
  close also needs the one-line timer-arming fix in `stream-gateway.service.ts`).

## Deferred to later phases

- Server status/stats, console commands, player join/leave events (read-only log streaming Slice 1 is described above behind its default-off flag).
- `subscribe.server`, notifications, Redis/multi-instance fan-out, history.
- `GET /system/stats` REST endpoint.
