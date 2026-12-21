# Player telemetry (Slice 1 + Slice 2 statistics)

Status: **Done — flag-gated; not enabled.** Storage/flag/read API, the flag-gated
collector, bounded retention and partial-aware sessions plus windowed statistics;
the nine-item real Vanilla/Pi enable gate passed. The flag remains default-off and
owner retention/read-audit/online-mode decisions plus P2 residuals must be closed
before enabling. There is **no WebSocket or PWA claim**. Statistics cover only the
period from the first Slice-2 segment; Slice-1 events are never projected into
sessions or durations. Empty responses do not mean that no player was active.

## Scope and source

The adopted design is
`plans/minepanel-phase3-player-stats-events-design-20261220.md`. Slice 1 will
use a sampled vanilla RCON `list` for a best-effort observed count and a live
managed Docker log follower for observed `join`/`leave` events. Neither source
may repair or invent the other. The target is a managed VANILLA Java 1.21.1 profile;
Paper, Fabric, Forge, Bedrock, custom logs and localization are not enabled by
guesswork. Incumbent raw Docker/console logs are unaffected.

## Collector

When the boot flag is exactly `true`, `PlayerTelemetryCollectorService` runs a
single background scheduler after application bootstrap. It acquires the one
row in `player_collector_lease` (`singleton`) with a 15 s expiry, renews every
5 s and never writes under a stale owner/generation. A second process may serve
reads but cannot collect; takeover is allowed only after expiry. Timers are
unref'd and are stopped through the Nest shutdown hook, and the lease is
released on shutdown. Flag-off does not register the collector and does not
touch the lease.

The count source is the private `DockerService.samplePlayerList`: the literal
`list` through the existing non-root `rcon-cli` transport (fixed uid 1000:1000,
no shell/stdin/TTY/privilege, 7 s watchdog plus 1 s kill grace, bounded output).
Only the strict whole reply `There are <n> of a max of <m> players online:` with
an optional comma-separated roster whose cardinality equals `n` is accepted;
names are validated and discarded before returning `{count, observedAt}`.
The scheduler scans at most four DB `RUNNING` VANILLA 1.21.1 candidates, executes
one sample at a time, uses a 30 s jittered cadence with a maximum of eight starts
per rolling minute and no catch-up queue. A failed sample records a typed gap
and never becomes zero.

The event source opens one live-only managed log follower per admitted server
(`tail=0`, no `since`/replay), decodes bounded Docker multiplex frames and parses
only whole vanilla lines `[HH:MM:SS] [Server thread/INFO]: <name> joined the game`
and `... left the game`. Chat, login-address, disconnect, malformed, control or
forged lines are ignored or rejected; no raw line or roster is retained. A
follower opens a new observation segment; EOF, errors, stop/restart and lease
loss close it with an explicit reason. A segment carries the collector session
identity (`owner:boot:generation`) and container ID; a new session or takeover
never reuses an open segment, closing it as `collector_restart` first. RCON failure does not stop the log
follower. Segment rows store an internal `run_identity`/`StartedAt` marker for
fenced restart detection; container-only identity is not treated as proof of a
continuous JVM across a JVM restart.

Every sample/event/segment write checks the server row under `FOR UPDATE`, the
current `RUNNING`/container state and the lease owner/generation before commit;
Docker I/O is outside those short transactions. Event sequences and segment
ordinals are allocated by the server row lock; `(server_id,seq)` and
`(server_id,segment_id,input_ordinal)` make a retry idempotent. Duplicate source
batches do not advance the sequence or create rows. The read API contract and
states are unchanged; collected fresh samples/events are served by the existing
summary/events routes. No collector is enabled by the read e2e alone.

## Flag and capability

`SERVER_PLAYER_TELEMETRY_ENABLED` is boot-only, accepts exactly `true` or
`false`, defaults to `false`, and an invalid value is off plus a static startup
warning. When off, the module does not register the feature controller: the
routes do not exist, return the uniform 404 with `Cache-Control: no-store`,
and perform no telemetry DB/collector/exec work. `GET /api/info` exposes
`capabilities.servers.playerTelemetry` and `capabilities.servers.playerStatsHistory`
when the code is shipped and the same boot flag is exactly true; protocol remains 1. Enabling is an operator change record and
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
  is descending `(observedAt, seq)`. The opaque cursor is encrypted and authenticated (AES-256-GCM),
  bound to server, filters, window, sequence ceiling and limit, expires in ten
  minutes, and rejects tampering, wrong-server use and expiry.
- `GET /players/statistics` returns observed `joins`, `leaves`, distinct joining
  names, complete/partial sessions ending in the window and the sum of complete
  observed durations. It uses the same window/auth/throttle rules, exposes the
effective window, `clamped`, `incomplete` and coverage including
  `statisticsSince` (the first Slice-2 segment), and returns zeros with
  `incomplete: true` before that floor. No grouping, total, export or session
  detail.

Both reads enforce the 30-day observation horizon even when cleanup has not
run: an explicit `from` before the horizon is clamped and the response exposes
`coverage.retainedFrom`; empty results do not certify inactivity. Events responses
also expose the effective `window` and `clamped`; cursors carry that clamped
bound and never extend retention.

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
This controller overrides `summary` to 12/min/IP and `events`/`statistics` to 30/min/IP and
applies an in-process per-principal limit of 60 reads/min with a 10/s burst and
stable 429 + `Retry-After`. The in-memory limiter is acceptable only for the
single-instance pilot; it is not shared across replicas. All feature responses
and errors set `Cache-Control: no-store`.

## Storage and privileges

Migrations `0015_player_telemetry_session_fence.sql` add the collector session
identity/container fence columns additively; `0014_player_telemetry_collector.sql` adds the singleton lease and
internal run-identity columns additively. Migration `0013_sticky_whizzer.sql` adds the `SERVER_PLAYER_TELEMETRY_READ`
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
the retention deadline if rolling back to a binary without cleanup. Increment B implements the collector lease, segment/event writer and bounded
sources behind the off flag; retention cleanup, statistics, WS/PWA and the real
client/Pi enable gate remain open.

## Collector runbook (pilot)

- Keep `SERVER_PLAYER_TELEMETRY_ENABLED=false` until the pinned vanilla
  real-client/RCON/daemon and Pi budget gate is independently executed. These
  merge tests use fake sources and are not enablement evidence.
- To inspect health while off: the collector is not registered and the lease is
  not touched. To disable an enabled pilot: set the flag to `false`, restart the
  backend, verify the feature routes are uniform 404/no-store and
  `capabilities.servers.playerTelemetry` is false; no game restart or migration
  rollback is needed.
- While enabled, one row in `player_collector_lease` should have a non-expired
  `expires_at` and heartbeat near now. Repeated lease takeover, `events_state =
  unavailable`, stale summaries only while eligible, or segment churn are
  operational gaps; they are not fabricated zero counts. Do not increase caps
  or relax the parser to mask them.
- The collector does not write audit/system-event rows per sample, event or gap
  and does not write raw lines, names, Docker IDs or player addresses to logs.


## Retention and cleanup

Event and closed-segment rows are retained for 30 days from observation/closure.
`PlayerTelemetryCleanupService` uses the singleton `player_telemetry_cleanup`
lease and runs hourly, or at startup when collection is enabled or historical
rows exist. It deletes at most 500 rows per batch and 20 batches per pass with
500 ms statement and 250 ms lock budgets on deletion, close and
retained-from advancement, with events deleted before segments; closes stale open segments as
`retention`, removes expired closed segments/events in FK-safe order, and
advances `player_collection_state.retained_from` only after event rows were
actually deleted; a failed or cutoff-limited event delete leaves it unchanged. It writes no audit/system-event per batch and no player names
to logs. `oldest_expired_at` and cleanup lag are stored on the singleton row;
lag over 24 h emits a warning. The runbook is: keep the flag off, inspect the
singleton row and application logs, restore DB budget if cleanup is lagging,
then use the bounded operator purge/rollback procedure if the binary is rolled
back; no partition DDL is issued.


## Sessions and statistics (Slice 2)

Join/leave events are projected atomically with the event, segment and
checkpoint. A join opens one `(server_id, name_key)` session; a matching leave
closes it as `complete` with observed duration; a repeated join supersedes the
old session; an unmatched leave is `left_censored` with no start/duration. EOF,
stop, restart, lease loss, segment replacement and cleanup close open sessions
as `right_censored` at the last verified coverage, never at an invented leave.
At most 200 sessions per server are open; excess oldest sessions are censored as
`capacity`. Sessions store normalized/display name, segments and sequence refs
(no FK to events/segments) and no IP/UUID/chat/raw lines.

Statistics aggregate only sessions/events at or after the first Slice-2
`statsCoverageSince` segment; windows before it report `incomplete`. The
statistics `incomplete` flag currently reflects only the retention cutoff and
this floor, not individual in-window segment gaps; a gap-free window is not
claimed. A bounded
250 ms statement/lock transaction refuses with the normal telemetry error rather
than returning partial counts labelled exact. Completed/closed sessions are
deleted with the 30-day cleanup; stale open sessions are censored while a live
current segment with an unexpired collector lease is preserved.

## Real Debian/Pi final enable gate (2026-12-21)

Status: **all nine evidence items exercised; no enablement decision**. Pinned
`itzg/minecraft-server:2026.8.2@sha256:efa878dd...1d2ce4`, VANILLA 1.21.1,
`ONLINE_MODE=false`, EULA/RCON, `mineflayer`/`minecraft-protocol` 1.68.0, four
512 MiB JVMs on a 4-core/7.8 GiB Pi.

1. Quiet start: collector restarted with zero players; `summary` returned
   `count=0,state=fresh`, `events=[]`, and no event/session rows were created.
2. Pre-open player: a player joined before the collector was enabled; after
   enable, RCON reported `count=1` while `player_events` stayed empty. No backfill
   join was fabricated. Pausing the container made summary `notRunning`; after
   resume it settled to `unavailable` with `count=null`, then fresh, with no
   invented count.
3. Controlled disconnect/interruption: a held player was killed while the backend
   was down; on re-enable the open session became `right_censored`, no duplicate
   or corrupt session was inserted. A later same-name reconnect produced exactly
   2 complete sessions (4.9 s, 4.3 s) and 4 ordered events. Restart kept counts
   stable. Recreate is destructive: deleting a server cascaded its telemetry rows
   (8 events/6 sessions -> 6/5), a product finding for owner retention policy.
4. RCON grammar on the real server: `list` returned
   `There are 0 of a max of 20 players online:`; `whitelist list` returned
   `There are no whitelisted players`; `bogus_command` returned
   `Unknown or incomplete command`, classified as an error reply.
5. No-writes/network/leak checks: console/stream false, no `SERVER_RESTORE`
   override; container not privileged, bridge network `minepanel_network`, only
   data bind and host port 25581; no external bun/node sockets. A 35 s idle
   `pg_stat_user_tables` delta showed only `player_collection_state` and
   `player_collector_lease` updates, no non-telemetry writes.
6. Four-server capped run: NanoCpus=1e9, PidsLimit=512 per server; four VANILLA
   servers/players; summary sampled every 30 s (<=45 s); join log-to-DB visibility
   under 1 s (<=5 s); backend 28.3% CPU/181,732 KiB busy vs 23.3%/170,948 KiB with
   telemetry off (<=10 pp core, <=64 MiB RSS); restart 191 s enabled vs 187 s
   baseline (2.1%, <=10%).
7. Disable/expiry drill: telemetry-off backend returned 404 for `/players/*`;
   expiring the lease then re-enabling incremented generation 4->5, kept
   events/sessions unchanged, and returned fresh summary with no skeleton rows.
8. DI regression test: `docker-player-telemetry-source.di.spec.ts` compiles the
   provider with the real `DockerService` token; it fails if `@Inject` regresses.
9. Harness: `scripts/telemetry-final-gate-observe.sh` replays the sanitized
   API/DB/RCON/network/image reads. Client emitted the known `PartialReadError`
   slot-decode noise while still spawning; this is recorded as harness noise.

No push, flag remains default-off; item 3 recreate retention and owner enable
decisions remain open.
