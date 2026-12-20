# Player telemetry (Slice 1 increment A)

Status: storage, flag/capability and read API foundation only. The flag is
default-off and there is **no collector, scheduler, RCON sampler, Docker log
follower, session projection, retention job, WebSocket or frontend in this
increment**. Empty responses do not mean that no player was active.

## Scope and source

The adopted design is
`plans/minepanel-phase3-player-stats-events-design-20261220.md`. Slice 1 will
use a sampled vanilla RCON `list` for a best-effort observed count and a live
managed Docker log follower for observed `join`/`leave` events. Neither source
may repair or invent the other. The target is a managed VANILLA Java profile;
Paper, Fabric, Forge, Bedrock, custom logs and localization are not enabled by
guesswork. Incumbent raw Docker/console logs are unaffected.

## Flag and capability

`SERVER_PLAYER_TELEMETRY_ENABLED` is boot-only, accepts exactly `true` or
`false`, defaults to `false`, and an invalid value is off plus a static startup
warning. When off, the module does not register the feature controller: the
routes do not exist, return the uniform 404 with `Cache-Control: no-store`,
and perform no telemetry DB/collector/exec work. `GET /api/info` exposes
`capabilities.servers.playerTelemetry`; protocol remains 1. `playerStatsHistory`
is not exposed until Slice 2 exists. Enabling is an operator change record and
requires the pin/real-fixture enable gate; do not enable on the basis of these
API tests.

## Read API

Both routes are under `/api/servers/:serverId`:

- `GET /players/summary` returns
  `online: {count, observedAt, state}` and
  `events: {state, coverageSince, lastVerifiedAt}`.
  `online.state` is exactly
  `fresh|stale|starting|unavailable|unsupported|notRunning|capacityLimited`;
  `events.state` is exactly
  `observing|starting|unavailable|unsupported|notRunning|capacityLimited`.
  Count and times are nullable. A fresh count is only served from a sample less
  than 75 seconds old; stale returns `count: null`, never the old value as
  current. A stale response may still expose the timestamp of the last
  observation, so clients must use `state`, not a non-null `observedAt`, to
  decide freshness.
- `GET /players/events` returns
  `{items: [{id, kind, playerName, observedAt}], nextCursor, coverage}`.
  `id` is a random UUID, never the per-server sequence. `kind` is optional
  join/leave; `from` is inclusive and `to` exclusive; the default window is 24
  hours, the maximum 7 days; `limit` is 25 by default and 100 maximum. Ordering
  is descending `(observedAt, seq)`. The opaque cursor is HMAC-authenticated,
  bound to server, filters, window, sequence ceiling and limit, expires in ten
  minutes, and rejects tampering, wrong-server use and expiry.
- `GET /players/statistics` is not implemented in increment A and has no stub.

The API never invents observations. With the flag on but no collector, both
routes report explicit `starting` coverage and empty event history.

## Auth and rate limits

Requests require the existing access cookie and DB-fresh active
ADMIN/MOD principal. Visibility is resolved first; hidden/missing/CREATING is
the same 404. USER is 403. MOD requires `SERVER_PLAYER_TELEMETRY_READ`
(global or exact-server) checked in the service after visibility, never via
`@RequiresPermission` on these routes. Existing ADMIN grant/revoke endpoints
accept the new enum value through `modPermissionEnum.enumValues`.

The global 10 requests/60 s per-IP default remains intact for other routes.
This controller overrides `summary` to 12/min/IP and `events` to 30/min/IP and
applies an in-process per-principal limit of 60 reads/min with a 10/s burst and
stable 429 + `Retry-After`. The in-memory limiter is acceptable only for the
single-instance pilot; it is not shared across replicas. All feature responses
and errors set `Cache-Control: no-store`.

## Storage and privileges

Migration `0013_sticky_whizzer.sql` adds the `SERVER_PLAYER_TELEMETRY_READ`
enum value and the `player_collection_state`, `player_observation_segments`
and `player_events` tables. Rows are server-owned and cascade on server
deletion. Events have no FK to segments (retention may delete events first) and
store only a validated 1–16 Java-character display name, lowercase key, kind,
UUID, sequence, ordinal and UTC observation time; no IP, Minecraft UUID, chat,
raw line, path or panel-account linkage is stored. `player_events` grants are
narrowed inside `applyRuntimeGrants` after the ALL TABLES/default-privilege
sweep: runtime gets SELECT/INSERT/DELETE but not UPDATE/TRUNCATE, and repeated
migrate/startup runs re-apply the exception.

## Retention, auditing and rollback

The owner 30-day/server-local retention and read-audit decisions remain open;
increment A does not delete rows or write per-read audit. Permission grants and
revocations continue through the existing audited path. Rollback is
flag-off/restart: do not remove enum values; keep the schema and grants unless
Cristian requests a separate purge, and arrange a bounded operator purge before
the retention deadline if rolling back to a binary without cleanup. Increment B
owns the collector lease/reconciliation/retention and the full real-client
enable gate; this increment claims neither.
