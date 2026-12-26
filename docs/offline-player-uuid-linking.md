# Offline player UUID linking (Item 13) — flag-off backend slice

Status: **IMPLEMENTED and merged flag-off** at `4b62c7e` (branch `feat/item13-offline-uuid-linking`
HEAD `71069e7`, base `4826a99`; Argus review
`workspaces/argus/minepanel-item13-offline-uuid-linking-review-20261226.md` **PASS / READY TO
MERGE flag-off**, 0 P0/0 P1/4 P2; Heph report
`workspaces/hephaestus/minepanel-item13-offline-uuid-linking-20261226.md`). Design adopted
2026-12-26 (`plans/minepanel-phase3-item13-offline-player-uuid-linking-design-20261226.md`;
Argus re-review ADOPT 0 P0/0 P1). This slice is backend only, default-false flags, no
PWA/mobile/mod client and no production exposure. Not `VERIFIED`/`OPERATIONAL`/`CLOSED`;
`SPEC.md` remains the contract authority. Argus P2s: Swagger GET 403/401 doc mismatch; source
budget consumed before Origin check; 503 mapping breadth; TOTP-supplied-after-disable 400.
Remaining gates: independent full run/PG17, real Vanilla fixture, Caddy rehearsal, break-glass/
erasure/rollback/quarantine drills, Pi metrics, CI-on-merge, explicit owner enable approval.

## Trust boundary

The record says “this authenticated panel user chose this exact offline name for this server at
this time”. It is a **self-asserted, server-local claim**:

- never Microsoft/Java profile proof, never MinePanel identity, never a permission grant;
- does not touch native rosters, whitelists, bans, ops, worlds, player data or telemetry, and does
  not drive moderation, recovery, de-duplication, login or telemetry attribution;
- Item 12 `microsoft_java` evidence and Item 13 `offline_self_asserted` claims live in separate
  tables, DTOs, audit vocabulary, intents and flags. Equal name or UUID across namespaces is
  allowed and triggers no merge, conflict, disclosure or fallback;
- `users.minecraftUUID/minecraftName/minecraftVerified` keep their shipped shapes and are never
  read, written, backfilled, normalized or used as proof or reservation by this item;
- an offline client able to join a cracked server can impersonate any name; a join, roster entry,
  log line, RCON response or whitelist entry cannot fix that.

## Flags and boot snapshot

| Variable | Default | Notes |
|---|---|---|
| `MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED` | `false` | Exact `true`/`false` master flag for the whole subtree and controller/Swagger/capability. Invalid value disables it with a static boot warning. |
| `MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED` | `false` | Exact `true`/`false` intake for new links and renames. Requires the master flag; read/unlink stay available when intake is off. |
| `MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS` | empty | Comma-delimited, up to 32 canonical lowercase server IDs (hyphenated UUID). Invalid tokens, duplicates, surrounding whitespace or more than 32 entries fail intake off with a static warning. |

Effective `claims` intake requires master on, claims flag on, a valid allowlist and at least one
entry. The resolved snapshot is immutable for the process and shared by bootstrap, the feature
module, Swagger and `/api/info`; invalid flags never rewrite `process.env`. All three variables are
passed to `nestjs` in `docker-compose.yml` with `:-false`/empty defaults and declared in
`.env.example` and the env schema (`CONSUMED_ENV_KEYS`).

## Server qualification

A target is eligible only when all hold on the DB-current row:

- its canonical ID is in the boot allowlist;
- `provider = VANILLA`, `version = 1.21.1` (managed initial profile), `online_mode = false`;
- `status IN ('RUNNING','STOPPED')` (creating, stopping, starting, error are not admitted).

`servers.online_mode` is configured intent, not runtime attestation; the operator must verify the
effective `server.properties`, pinned image and conventional offline behavior before enrollment,
fence admission before topology/provider/mode/world changes, remove enrollment and revalidate the
namespace (audited claim purge) before re-enrolling a replaced namespace. The backend rechecks DB
eligibility at prepare and confirm and cannot detect out-of-band proxy drift.

Visibility (DB-fresh, same rule as the console): `ADMIN` sees every non-`CREATING` server; `MOD`
and `USER` need `OPEN` or their own `APPROVED` `server_access` row on `REQUEST`/`PRIVATE`. MOD
grants and server ownership are not admission shortcuts. Status, enrollment and profile checks are
additional. Own claims stay listed and unlinkable after visibility loss, enrollment change or mode
change; the server ID is then redacted to `null`.

## Name and UUID derivation

- Name grammar is the whole ASCII Java name `^[A-Za-z0-9_]{3,16}$` (exact full match; no trim, no
  Unicode, no case normalization of the stored name).
- `offline_uuid` is Java's conventional `UUID.nameUUIDFromBytes(UTF-8("OfflinePlayer:" + name))`
  (MD5, UUID v3, RFC 4122 variant), returned lowercase hyphenated. `Alice` and `alice` derive
  different UUIDs but share one reservation because of the ASCII-folded guard key.
- The ASCII fold (`ascii_fold_name`, DB-generated column, `C` collation) exists only to prevent
  two accounts holding case-equivalent names on the same server. It never resolves to historic
  variants or rosters.
- Uniqueness is per server: one row per `(server_id, user_id)`, unique `(server_id, offline_uuid)`
  and unique `(server_id, ascii_fold_name)`. A foreign reservation produces one generic
  `409 OfflinePlayerLinkConflict` with no owner, name, subtype or contact.

## HTTP surface

Base path `P = /api/me/offline-player-links`. All routes require the `access_token` and a live
same-subject `refresh_token` cookie, an ACTIVE account and no forced recovery. Strict JSON bodies
(no extra fields), no query parameters, no target user, no UUID override, no HEAD, no public
directory or availability endpoint.

| Method | Contract |
|---|---|
| `GET P` | `200 {links: Claim[], claimableServerIds: string[], stepUp: 'password'\|'google'\|'unavailable', totpRequired: boolean}`. Own claims ordered by `linkId`, at most 32; `claimableServerIds` holds visible eligible enrolled IDs and is empty when intake is off. |
| `POST P/prepare` | Exact `{action:'link',serverId,name}`, `{action:'rename',linkId,name}` or `{action:'unlink',linkId}`. `201 {intentId,action,current,proposed,expiresAt,stepUp:{kind,totpRequired,nonce?}}`. No foreign uniqueness query and no reservation at prepare; a deliberate prepare supersedes the user's earlier intent. |
| `POST P/confirm` | Exact `{intentId,proof}`. Link/rename `200 {link: Claim}`; unlink `204`. Commits only staged action/name/UUID and current binding. Unknown, foreign, expired or consumed intents are a uniform `404`. |

`Claim = {linkId, serverId: null|string, kind: 'offline_self_asserted', name, offlineUuid,
recordedAt}`; `serverId: null` appears only for an invisible server in own read/unlink preview.

`proof` is `{kind:'password',password,totp?}` (bcrypt, 72 UTF-8 bytes max, no Google fallback
when a password exists) or `{kind:'google',credential,totp?}` (passwordless accounts with a
configured Google client; fresh ID token verified by `GoogleTokenService`, `sub` must equal the
live `google_id` and the token `nonce` must hash to the intent digest). TOTP is required exactly
when the live account has TOTP enabled (six ASCII digits, existing window/replay semantics) and
must be omitted when disabled. Google verification is bounded to 3 s and holds a two-slot,
no-queue panel capacity; a stalled fetch fails Google proofs closed without blocking password
proofs. Never match by email; Item 12, login and relink nonces are not accepted.

## Consent, intents and live binding

A prepare is not consent: the client renders the exact prepared values, the
`offline_self_asserted` warning and asks for explicit confirmation before collecting the proof.
Intents are bound to the user, the exact live refresh row, the staged action/target/expected
incarnation, the proof kind and the boot epoch; expiry is the earliest of DB `now() + 2 minutes`
and the captured access/refresh cutoffs. Restart, logout, rotation (including another tab), a new
prepare, deletion or expiry invalidate a prior intent; cancel writes nothing beyond the expiring
intent. Stale, failed or rolled-back validation changes no claim.

Confirm binds to **live** auth state and stores no credential snapshot, password, token or state
digest:

- the password bcrypt result is accepted only if the hash used matches the locked live hash;
- the Google `sub` must match the locked live `google_id` and the intent's proof kind must still
  match the live password-first policy;
- TOTP is rechecked under the lock against the live enabled flag and secret;
- password change cascades revoked refresh intents (recovery deletes all rows; an ordinary change
  may retain the requesting row, and that retained session still needs the current password);
- ban, pending and forced recovery are denied by the shared guard and rechecked under the lock.

Error mapping for a pinned-kind mismatch (P2-R1): a request presenting a different factor than the
intent's pinned kind is `403 OfflinePlayerStepUpRequired`; a live password-first policy flip since
prepare is `409 OfflinePlayerLinkChanged`. Tested in the e2e suite.

### Errors

`400 ValidationError`; `401 OfflinePlayerSessionInvalid`; `403 OfflinePlayerStepUpRequired` (wrong
or unavailable factor, no factor-specific detail); `404 OfflinePlayerLinkNotFound` (missing or
hidden server, unknown/foreign link, unbound intent); `409 OfflinePlayerLinkUnavailable` (visible
but ineligible target or closed intake); `409 OfflinePlayerLinkChanged` (own stale incarnation,
already linked, no-op rename, policy flip); `409 OfflinePlayerLinkConflict` (foreign reservation);
`409 OfflinePlayerLinkLimit` (own 32-claim cap); `429 RATE_LIMITED` with a true `Retry-After` when
known; `503 OfflinePlayerLinkStateUnavailable` (DB failure, lock/statement timeout, lost commit
ack, uncertain verifier result).

## Ingress, CORS and budgets

- Installed in `main.ts` before the body parser. Master off returns a uniform bodyless
  `Cache-Control: no-store` 404 for the whole `/api/me/offline-player-links` subtree across verbs,
  preflights, case/percent/dot/duplicate-slash aliases and malformed input, before parsing, auth,
  CSRF, throttling, DB or network work. No feature jobs run.
- Master on: exact routes and methods only, one canonical `CORS_ORIGIN`, feature `Origin` gate
  (foreign, null, duplicate or comma-joined `Origin` rejected; browser-marked mutating requests
  without `Origin` rejected; Origin-less JSON CLI allowed), no `X-HTTP-Method-Override`, no
  `Content-Encoding` other than identity, `application/json` only, 16 KiB JSON cap (12 KiB Google
  credential cap at parse), no query string, no body framing on GET, preflight for exact
  route/method/content-type only. All responses carry `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`; credentialed CORS is granted
  only to the exact canonical origin on admitted routes.
- Budgets stack with the accepted Nest default of 10 requests/60 s/IP per route (no `@Throttle`
  override): a combined POST source budget of 10/min/source at the ingress using the same trusted
  Express `req.ip` (IPv6 grouped by `/64`), then 5/min/user across prepare+confirm and 10/min/user
  for GET after authentication, before feature data or factor work. Bounded 1,024-key maps with
  no active eviction and fail-closed saturation. Failed requests are charged at the layers they
  reach.
- `/api/info` merges one additive `capabilities.identity` object: `minecraftAccountLinking` when
  Item 12 is on, `offlinePlayerUuidLinking: {version: 1, manage: true, claims}` when Item 13
  master is on; `identity` is omitted only when both are off. `claims` is the effective instance
  intake. Swagger lists the three exact cookie routes with machine-readable errors and no
  credential examples only with master on.

## Persistence (migration `0036_cuddly_red_shift`)

- `offline_player_links`: `link_id uuid PK` (default `gen_random_uuid()`), text FKs `user_id` and
  `server_id` with `ON DELETE CASCADE`, fixed `kind = 'offline_self_asserted'`, exact-case
  `name varchar(16)`, generated `ascii_fold_name` (`C` collation) with unique
  `(server_id, ascii_fold_name)`, `offline_uuid uuid` with a v3/variant check, unique
  `(server_id, user_id)` and `(server_id, offline_uuid)`, `user_id, link_id` ownership index and
  `server_id` index, `recorded_at timestamptz`. No status or history table.
- `offline_player_link_intents`: one row per `user_id` (PK/FK cascade), unique `intent_id`, exact
  live `refresh_row_id` and **non-null** `server_id` FKs with `ON DELETE CASCADE` for every action
  (derived from the owned row for rename/unlink, never exposed when redacted), `boot_epoch`,
  checked `action`, nullable expected `link_id` incarnation value (not a FK), staged case-preserved
  name+UUID only for link/rename, checked `step_up_kind`, Google-only nonce digest with a shape
  check, DB expiry with expiry/boot-epoch/server/refresh indexes. No credential state, passwords,
  tokens, TOTP, email or game credentials are stored.
- Runtime role grants: `applyRuntimeGrants` re-applies `SELECT, INSERT, DELETE` only on both
  tables after the blanket sweeps and revokes `UPDATE, TRUNCATE, REFERENCES, TRIGGER` (no UPDATE,
  DDL, ownership). Rename and supersede are transactional delete/insert; `database-roles` e2e
  asserts the privilege matrix and idempotent re-application.

## Transactions and evidence

Lock order: `users FOR UPDATE` → exact live `refresh_tokens FOR SHARE` → `servers FOR SHARE`
(including unlink, to serialize with parent deletion) → own `APPROVED server_access FOR SHARE`
(non-admin, non-OPEN link/rename). No explicit locks on the new tables (`FOR UPDATE` would need
UPDATE privilege); user serialization, conditional `DELETE … RETURNING` and constraints suffice.
Rechecks run under the lock: live authority, owner/epoch/session, target visibility/eligibility,
expected incarnation and DB-clock expiry. Initial bounds are `lock_timeout = 250ms` and
`statement_timeout = 1s`; no bcrypt or external work runs under locks; no automatic retry.

Rename replaces the row atomically (delete old, insert new `link_id`/timestamp). A known
reservation unique violation aborts and rolls back the **entire** transaction before mapping to
`409 OfflinePlayerLinkConflict`: no `SAVEPOINT`, no continued SQL, the old row and intent are
restored and no evidence is written. Clients discard that `intentId` and re-prepare. A lost commit
ack is `503`. A committed server deletion cascades links and intents; an otherwise valid caller
then gets `404`.

Success writes append-only evidence in the same mutation transaction: audit actions
`user.offline_player_link.link`, `.rename`, `.unlink` (and `.ops_remove` reserved for the SQL
runbook) plus event `user.offline_player_link.changed`, with the session-derived user actor, the
internal user target, and metadata limited to `action`, `kind`, internal `serverId`, `from`/`to`.
Player names, offline UUIDs, credentials, nonces, sessions, emails, IPs and raw errors never
appear. Failed step-up and reservation-conflict probes deliberately write **no** audit/event row:
only coarse in-memory counters (`step_up_denied`, `reservation_conflict`) without identity,
target, factor or subtype labels, reported in cleanup log lines.

Caps and maintenance: 128 panel-wide intents (including expired rows). Prepare prunes bounded
expired/wrong-epoch rows in a separate transaction before the user lock, then supersedes the
user's own intent and enforces the cap under user serialization; replacement at the cap is
allowed, a new user at 128 gets `429`. When master is on, the same conditional delete runs at
boot and every minute (128/pass, advisory lock, lock timeout aborts a busy pass). Off means no
timer and no feature queries. Own claims are capped at 32 per user (`409 OfflinePlayerLinkLimit`).

## Rollout, rollback and restore quarantine

- Turn intake off and restart to keep own read/unlink; turn master off and restart to close the
  route surface (verify capability/Swagger disappearance and no request-attributable SQL/egress).
  Keep schema and evidence; old intents never resume. A claim made before the fence remains
  metadata. Migrate/regrant first, then start the new image; do not run a down migration. If
  older blanket-grant bootstrap cannot be ruled out, roll back with the newer image and flags off
  rather than the old image.
- Panel DB restore quarantine: start with both flags off and an empty allowlist on the fenced
  target; never replay restored claims, audit or intents. Before reopening, explicitly authorize
  an audited version-matched purge of restored `offline_player_links` and
  `offline_player_link_intents` (bounded, resumable, reconcile zero), retain historical audit and
  record actual counts; require fresh consent afterwards. Test on a clone only.

## Operator SQL runbooks (no API)

Both runbooks run against the matching `0036` schema through the break-glass PostgreSQL role
(`docs/deployment.md`, “Database roles and upgrades”), fence and drain Item 13 first, and are not
exposed through any API or runner.

Break-glass removal of one claim (support ticket / erroneous namespace enrollment), in one
transaction:

```sql
BEGIN;
SET LOCAL statement_timeout = '2s';
-- Fence: stop the backend or ensure master/intake off for this window.
SELECT link_id, server_id FROM offline_player_links
 WHERE user_id = :user_id AND server_id = :server_id AND link_id = :link_id FOR UPDATE;
INSERT INTO audit_log (id, actor_type, actor_id, action, target_type, target_id, outcome, metadata)
VALUES (gen_random_uuid(), 'USER', :operator_id, 'user.offline_player_link.ops_remove', 'user',
        :user_id, 'SUCCESS',
        jsonb_build_object('action','ops_remove','kind','offline_self_asserted',
                           'serverId', :server_id, 'from','LINKED','to','UNLINKED',
                           'reference', :ticket_reference));
DELETE FROM offline_player_links
 WHERE user_id = :user_id AND server_id = :server_id AND link_id = :link_id;
DELETE FROM offline_player_link_intents
 WHERE user_id = :user_id AND server_id = :server_id;
COMMIT;
```

User erasure (no user-delete endpoint exists): in one transaction remove and audit the user's
claims, remove their intents, then delete the parent; abort if evidence fails.

```sql
BEGIN;
INSERT INTO audit_log (id, actor_type, actor_id, action, target_type, target_id, outcome, metadata)
SELECT gen_random_uuid(), 'USER', :operator_id, 'user.offline_player_link.ops_remove', 'user',
       :user_id, 'SUCCESS',
       jsonb_build_object('action','erasure','kind','offline_self_asserted','reference', :ticket_reference)
  FROM offline_player_links WHERE user_id = :user_id;
DELETE FROM offline_player_links WHERE user_id = :user_id;
DELETE FROM offline_player_link_intents WHERE user_id = :user_id;
DELETE FROM users WHERE id = :user_id; -- existing dependent FKs cascade as shipped
COMMIT;
```

Use two-person review where available; never reassign, disclose the other claimant, or treat a
join/name as proof of ownership.

## Verification and remaining enable gates

Automated evidence in this slice: unit specs (`offline-player-linking.*.spec.ts`), the disposable
PG16 e2e `test/offline-player-linking.e2e-spec.ts` (capability/Swagger four flag combinations,
master-off zero DB/network, lifecycle, conflict/rollback, rename rollback, unlink, visibility and
role separation, eligibility matrix, intake off, live password/TOTP/Google binding, proof-kind and
policy-flip mapping, banned/pending/recovery/expired/foreign/rotated intents, access-expiry clamp,
caps 32/128 with 127+2 race and cleanup, server-delete cascade, Item 12/legacy coexistence, user
budgets), plus migration/roles e2e assertions.

Remaining gates before any enablement (design §5, none executed here): independent review;
controlled pinned-image + Caddy/HTTPS rehearsal on an isolated PG16 with a real supported Vanilla
fixture showing offline name-to-UUID behavior and no game/panel side effects; break-glass and user
erasure rehearsal on a clone; restart/drain, intake-off/master-off, rollback/regrant and
quarantine drills; Pi resource and core p95 measurement; separate owner authorization for
production exposure. Flags remain `false`.
