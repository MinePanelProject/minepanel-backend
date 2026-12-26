# Minecraft account linking (Item 12) — Gate A

Status: **Gate A IMPLEMENTED and merged flag-off** at `a8b7de9` (branch
`feat/item12-linking-a` HEAD `561f30b`; Argus PASS/READY TO MERGE 0 P0/0 P1/5 P2,
`workspaces/argus/minepanel-item12-linking-A-review-20261226.md`; base master `703491d`).
Flags `MINECRAFT_ACCOUNT_LINKING_ENABLED=false`, `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false`
remain default false; Gate B Microsoft provider flow is pending (isolated implementation in
progress), no provider calls or enablement claimed. Not verified, operational or enabled.
Gate A delivers persistence and local self-service only: status, unlink and local step-up. It ships
no Microsoft provider adapter, callback, authorization URL, preview, receipt or confirm flow, no
provider proof and no PWA/mobile/mod client. `SPEC.md` remains the contract authority; this document
records the Gate A surface and the deferred Gate B seams.

## Flags

| Variable | Default | Notes |
|---|---|---|
| `MINECRAFT_ACCOUNT_LINKING_ENABLED` | `false` | Exact `true`/`false` boot flag for the whole self-service subtree. Invalid values disable with a static warning. |
| `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED` | `false` | Exact `true`/`false` boot flag for the Microsoft provider intake. Parsed and recorded, but Gate A has no provider flow, so effective provider intake is always `false` and `true` logs a static warning. |

Both flags are propagated to the `nestjs` Compose service with `:-false` defaults. With the master flag
off, every request under `/api/me/minecraft-account` (all methods, aliases, encoded/case/dot variants
and malformed input) returns a uniform bodyless `Cache-Control: no-store` 404 before body parsing,
auth, CSRF throttling, DB or provider work. No maintenance timer runs when off.

## HTTP surface (Gate A)

Base path: `/api/me/minecraft-account`. All responses carry `Cache-Control: no-store`,
`Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, including rejections.
Self-service requests require both the ordinary `access_token` cookie JWT and the unexpired matching
`refresh_token` cookie session (verified without rotation). Missing, rotated or foreign sessions
return `401 MinecraftSessionInvalid`. Only `req.user.id` is authorized; no target user/server input.
An `Origin` on mutations must equal the exact canonical `CORS_ORIGIN` (never `null`, a foreign value
or a duplicate header); browser requests without `Origin` but with Fetch Metadata headers are
rejected `403 CsrfOriginForbidden`; Origin-less JSON CLI/test calls remain accepted. Preflight is
permitted only for the exact canonical origin, admitted self-service method and `Content-Type`
header; the callback route never has CORS and has no `HEAD`. POST bodies must be JSON capped at
16 KiB; credentials are capped at 12 KiB.

| Method / path | Gate A behavior |
|---|---|
| `GET /api/me/minecraft-account` | Requires both cookies. No query or body framing. `200 {link:null|Link, stepUp:'password'|'google'|'unavailable', totpRequired:boolean}`. `Link` is exact `{linkId,provider:'microsoft_java',uuid,name,linkedAt,verifiedAt}` with UTC RFC 3339 times. |
| `POST /api/me/minecraft-account/unlink` | `{expectedLinkId, proof}` → `204` after exact-incarnation removal; also `204` when no current link (no credential verification or mutation beyond two-cookie auth). Stale incarnation → `409 MinecraftLinkChanged`. |
| `POST /api/me/minecraft-account/step-up/google/challenge` | `{action:'unlink',expectedLinkId}` → `201 {nonce,expiresAt}` for eligible passwordless accounts with a configured linked Google identity. `{action:'confirm',attemptId,receipt}` is rejected fail-closed (`503 MinecraftLinkUnavailable`) in Gate A after bounded shape validation. |
| `POST /api/me/minecraft-account/start`, `GET .../callback`, `POST .../preview`, `POST .../confirm` | Provider Gate B seams; in Gate A they are fail-closed `503 MinecraftLinkUnavailable` without parsing, auth, DB or network work when the master flag is on, and uniform 404 when off. Not present in Swagger. |

`GET /api/info` advertises `capabilities.identity.minecraftAccountLinking` only when the master flag
is on: `{version:1, manage:true, microsoftProof:false}`. Absence means unavailable, never
authorization. `capabilities.auth.pkceAuthorizationCode` stays `false`. Swagger (`/docs-json`, when
enabled) documents only the enabled Gate A routes with cookie auth (`access_token`), never the
callback or provider routes and never the legacy Bearer scheme as the self-service credential.

### Step-up and unlink

The unlink `proof` is a discriminated object: `{kind:'password', password, totp?}` or
`{kind:'google', credential, totp?}` with no extra fields. `totp` must be exactly six ASCII digits
when the account has TOTP enabled and absent otherwise; wrong presence/shape is `400
ValidationError`. Password-backed users must use their current local password (existing 72 UTF-8
byte bound, bcrypt outside locks); backup codes, temporary passwords and raw Microsoft credentials
are rejected. The local TOTP check reuses the existing login TOTP window policy
(`epochTolerance=30`): **step-up inherits the existing TOTP replay semantics and does not add a new
one-time gate**. Passwordless users with a linked, configured Google identity use a fresh two-minute
nonce created by the challenge endpoint, bound to the user, exact refresh row, action and link
incarnation; the Google ID token must carry the exact current Google subject and nonce digest, and
the step-up row is consumed inside the mutation transaction. The existing Google login/relink
nonce, email matching and login issuance are never used. The Google verifier wait is bounded (3 s);
the underlying library certificate fetch is not cancellable and a late result is discarded.

The final unlink transaction locks `users` (`FOR UPDATE`), the exact live `refresh_tokens` row
(`FOR SHARE`), then the attempt/step-up row (when Google) and the caller's link (`FOR UPDATE`) with
`lock_timeout=250ms` and `statement_timeout=1s`, compares the verified credential snapshot
(password hash / Google subject / TOTP settings) and deletes the exact incarnation. An audit entry
`user.minecraft_link.unlink` and system event `user.minecraft_link.changed` (fixed `provider`,
`from:'LINKED'`, `to:'UNLINKED'`, `changeKind:'unlink'`) commit in the same transaction; a no-op
unlink writes neither. Gate A emits no best-effort `user.minecraft_link.attempt` failure audit:
there is no response coupling, no audit on rolled-back mutations and no failed-proof audit
amplification. No per-read audit or event rows exist. Audit/event metadata never contains the
external UUID/name, receipt, token, state/hash, email, session ID or IP.

### Throttling and capacity

Global Nest throttling stays at 10/min per source IP; Gate A adds explicit per-route `@Throttle`
overrides so the global budget does not undercut the design: status `20/min`, challenge and unlink
`10/min`. Early in-memory lane budgets are charged before session/proof verification and include
failed proofs: reads `20/min/user`; step-up/challenge/unlink `5/min/user` and `10/min/source`
(trusted `req.ip`, IPv6 grouped by `/64`). Each lane map is capped at 1,024 entries with no active
eviction and fails closed (`429 RATE_LIMITED` with `Retry-After`). The two transient tables cap at
128 rows each; step-up admission replaces the user's older nonce, expires a bounded batch first and
fails closed with `429` when the cap is reached. Cleanup runs at boot and every minute when on
(at most 128 expired or wrong-epoch rows per table per pass, advisory-lock skip), and expiry is
enforced even if cleanup lags. Deleting a user cascades links, attempts and step-ups; deleting a
refresh row cascades attempts and step-ups; a rotation or another-tab refresh invalidates pending
flows (default access 15 min, refresh 7 d) and clients restart the flow rather than pausing session
security.

## Persistence, grants and legacy fields (migration 0035)

- `minecraft_account_links`: one row per user and one owner per canonical `java_uuid` (PG `uuid`),
  bounded `java_name` (`[A-Za-z0-9_]{3,16}`), fixed `provider='microsoft_java'`, timestamps. No
  tokens, email, XUID or Microsoft subject.
- `minecraft_link_attempts`: one row per user, unique opaque attempt ID, state digest, refresh-row
  FK with cascade, boot epoch, captured link incarnation, captured access/refresh expiry, state,
  failure code, transient sealed verifier (only `AWAITING_PROVIDER`) and staged profile (only
  `PROVED`), receipt digest (only `PROVED`/`FAILED`). Gate A never creates attempts; the schema and
  checks are in place for Gate B.
- `minecraft_link_stepups`: one row per user, unique nonce digest, refresh-row FK cascade, boot
  epoch, checked action `confirm`/`unlink` with exact attempt/link target, expiry index.
- A partial non-unique index `users_minecraft_uuid_normalized_idx` supports exact normalized
  legacy UUID-shaped string lookups (`minecraft_uuid`) without backfill or rewriting. Legacy
  `users.minecraftUUID`, `minecraftName` and `minecraftVerified` remain in the public projection and
  are **not Item 12 authority**; Gate A never writes or reads them as proof, and a future confirm
  must block claims on a foreign legacy match with the same generic conflict.
- Runtime grants: links `SELECT/INSERT/DELETE` plus column `UPDATE (java_name, verified_at)` only;
  attempts `SELECT/INSERT/DELETE` plus `UPDATE` of the mutable state/proof columns only; step-ups
  `SELECT/INSERT/DELETE` only (delete/insert replacement). No DDL, ownership, `TRUNCATE`,
  `REFERENCES` or `TRIGGER`; `audit_log`/`system_events` remain runtime `SELECT/INSERT` only with
  append-only triggers.

Gate B confirm must commit the stored staged server-verified profile (`staged_java_uuid`/
`staged_java_name`) and never a client-supplied UUID/name; this is enforced in Gate A only at the
database state-presence constraint level because confirm is not implemented yet.

## Residual gaps and deployment constraints

- Gate B: Microsoft authorization-code + PKCE flow, callback/receipt/preview, provider exchange
  chain, server-validated profile staging, confirm, provider/config defaults, provider error
  mapping, provider concurrency slots, real Microsoft endpoints and client flow.
- Gate C: controlled HTTPS/Caddy/browser CHIPS evidence and separate operational evidence with
  approved Microsoft app registration, Java API allowlist and opt-in real account; provider
  credentials and public enablement remain operator-owned and off.
- `OPERATIONAL` cannot be reached until a trusted client origin implements this contract; Gate A
  ships no PWA/mobile/mod client and browser fixtures are tests only.
- The exact Origin allowlist currently uses the canonical `CORS_ORIGIN` only; a separate configured
  API origin for same-origin browser callers is not introduced in Gate A.
- Point-in-time restore: restore under quarantine with both flags off; old process boot keys never
  return. Before reopening, run an audited offline rebaseline to remove restored Item 12 links and
  intents and require fresh proof; never run a destructive down migration.
