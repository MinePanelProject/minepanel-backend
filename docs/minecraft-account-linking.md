# Minecraft account linking (Item 12) — Gate B

Status: **Gate B IMPLEMENTED and merged flag-off** at `d8b5344` (branch `feat/item12-linking-b`
HEAD `40ac5a8`; code `3395dc5`; Argus PASS/READY TO MERGE 0 P0/0 P1/6 P2,
`workspaces/argus/minepanel-item12-linking-B-review-20261226.md`). Gate C controlled evidence
package passed as controlled-only; **Gate C follow-up merged at `64915eb`** (branch
`fix/item12-gate-c-followup` HEAD `a464832`, Argus PASS/READY TO MERGE):
canonical Caddy log-redaction (`Caddyfile.logging`, docs rule/runbook, contract check/tests),
controlled expiry/slot drill 86/0, audited `scripts/minecraft-linking-rebaseline.mjs` with
audit/events/runbook/e2e, P2 evidence corrections/redactions. Item 12 is `IMPLEMENTED`
flag-off, not VERIFIED/OPERATIONAL/CLOSED; **Gate C closure/`VERIFIED` remains blocked** on
P1-3 owner/pre-release gates (browser CHIPS harness, approved Microsoft app/account/App-ID/
real opt-in end-to-end, production Compose/TLS/egress/header audit, live Google verifier, CI
green, explicit owner enable approval). Gate A merged flag-off at `a8b7de9` (branch
`feat/item12-linking-a` HEAD `561f30b`, Argus PASS 0 P0/0 P1/5 P2). Flags
`MINECRAFT_ACCOUNT_LINKING_ENABLED=false`, `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false`
remain default false. Gate B adds the Microsoft proof flow, public callback, return receipt,
authenticated preview/confirm and provider conformance behind Gate A persistence and local
self-service. No real Microsoft/Xbox/Minecraft/Google call, credentials or enablement is claimed;
provider calls are mocked only at the external boundary in tests. `SPEC.md` remains the contract
authority; no PWA/mobile/mod client is shipped.

## Flags and provider configuration

| Variable | Default | Notes |
|---|---|---|
| `MINECRAFT_ACCOUNT_LINKING_ENABLED` | `false` | Exact `true`/`false` boot flag for the whole self-service subtree. Invalid values disable with a static warning. |
| `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED` | `false` | Exact `true`/`false` boot flag for Microsoft provider intake. Effective provider intake is accepted only when both flags are exactly `true` and provider-local config validates; otherwise it stays off. |
| `MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID` | unset | Deployment-owned confidential Web application (client) GUID. |
| `MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE` | unset | Regular file owned by the backend UID, owner-only permissions (`0600`), bounded single-line secret. Never logged. |
| `MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI` | unset | Exact HTTPS callback URI for `/api/me/minecraft-account/callback`, no query/fragment/credentials/non-443 port. |
| `MINECRAFT_ACCOUNT_LINKING_LANDING_URI` | unset | Exact HTTPS landing URI on the configured trusted client origin (`CORS_ORIGIN`) with a bounded path and no query/fragment. |

All flags are propagated to the `nestjs` Compose service with `:-false` defaults; provider-local
variables are optional pass-through. With the master flag off, every request under
`/api/me/minecraft-account` (all methods, aliases, encoded/case/dot variants and malformed input)
returns a uniform bodyless `Cache-Control: no-store` 404 before body parsing, auth, CSRF,
throttling, DB or provider work. Invalid/missing provider-local config disables provider intake
only with static warnings (no secret values or paths): local status/unlink remain available with
the master flag on. Pinned endpoints are fixed in code: Microsoft `/consumers/oauth2/v2.0/authorize`
and `/token`, Xbox user auth, XSTS, Minecraft `login_with_xbox` and `/minecraft/profile`; there are
no custom endpoint settings, proxies or live enablement. No maintenance timer runs when master is
off.

## HTTP surface

Base path: `/api/me/minecraft-account`. All responses carry `Cache-Control: no-store`,
`Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, including rejections
(ingress errors on admitted CORS routes also carry the exact canonical CORS headers).
Self-service requests require both the ordinary `access_token` cookie JWT and the unexpired
matching `refresh_token` cookie session (verified without rotation). A missing access cookie yields
the guard's generic `401 Unauthorized`; a missing, rotated, foreign or temporary refresh session
yields `401 MinecraftSessionInvalid`. Only `req.user.id` is authorized; no target user/server input.
An `Origin` on mutations must equal the exact canonical `CORS_ORIGIN` (never `null`, a foreign value
or a duplicate header); browser requests without `Origin` but with Fetch Metadata headers are
rejected `403 CsrfOriginForbidden`; Origin-less JSON CLI/test calls remain accepted. Preflight is
permitted only for the exact canonical origin, admitted self-service method and `Content-Type`
header, and provider-only routes (`start`, `preview`, `confirm`) require effective provider intake;
the callback route never has CORS, never sets or reads MinePanel cookies and has no `HEAD`. POST
bodies must be JSON capped at 16 KiB; credentials are capped at 12 KiB; callback raw query is capped
at 8 KiB and code at 4 KiB.

| Method / path | Behavior |
|---|---|
| `GET /api/me/minecraft-account` | Requires both cookies. No query or body framing. `200 {link:null|Link, stepUp:'password'|'google'|'unavailable', totpRequired:boolean}`. `Link` is exact `{linkId,provider:'microsoft_java',uuid,name,linkedAt,verifiedAt}` with UTC RFC 3339 times. |
| `POST /api/me/minecraft-account/start` | `{}` → `201 {attemptId,authorizationUrl,expiresAt}`. Requires provider intake and both cookies. Creates/supersedes the single attempt with captured refresh row, boot epoch, link incarnation and expiry, sealed PKCE verifier and state digest. |
| `GET /api/me/minecraft-account/callback` | Public provider navigation; no cookies, no CORS, no link changes. Accepts exactly one canonical state and one `code` or provider `error` query value; duplicates, unknown fields, malformed encodings, oversize fields and a mismatched `iss` are `400 MinecraftCallbackInvalid` with no redirect. Accepted outcomes return `303` to the exact configured landing URI with `#receipt=<opaque>` and nothing else; no unauthenticated receipt retrieval exists. HEAD is rejected. |
| `POST /api/me/minecraft-account/preview` | `{receipt}` → `200 {attemptId,profile:{uuid,name},verifiedAt,expiresAt}` for a proved attempt bound to the caller, exact refresh row, boot epoch and unexpired attempt. Unknown/wrong-user/wrong-session/expired/used receipt → uniform `404 MinecraftLinkAttemptNotFound`. Bound provider refusal → fixed `422 MinecraftConsentNotGranted` / `422 MinecraftProfileUnavailable`; transient provider failure → `503 MinecraftLinkUnavailable`; changed link incarnation → `409 MinecraftLinkChanged`. |
| `POST /api/me/minecraft-account/step-up/google/challenge` | `{action:'confirm',attemptId,receipt}` or `{action:'unlink',expectedLinkId}` → `201 {nonce,expiresAt}` for eligible passwordless accounts with a configured linked Google identity (confirm arm requires provider intake and live proved receipt). One challenge replaces older nonce; two-minute TTL. With provider off the confirm arm fails closed `503` before step-up/DB/transport. |
| `POST /api/me/minecraft-account/confirm` | `{attemptId,receipt,proof}` → `200 {link:Link}` only after atomic commit of the stored staged server-verified profile, audit and system event. Consumes the proved attempt by deletion. Wrong/unknown/expired/used proof → `404 MinecraftLinkAttemptNotFound`; bad step-up → `403 MinecraftStepUpRequired`; foreign/legacy UUID → generic `409 MinecraftLinkConflict`; stale/different own link → `409 MinecraftLinkChanged`; uncertain transaction/ack → `503 MinecraftLinkUnavailable`. |
| `POST /api/me/minecraft-account/unlink` | `{expectedLinkId, proof}` → `204` after exact-incarnation removal; also `204` when no current link (no credential verification or mutation beyond two-cookie auth). Stale incarnation → `409 MinecraftLinkChanged`. Success retires pending proof material. |

`GET /api/info` advertises `capabilities.identity.minecraftAccountLinking` only when the master flag
is on: `{version:1, manage:true, microsoftProof:boolean}` where `microsoftProof` reflects effective
provider intake. Absence means unavailable, never authorization.
`capabilities.auth.pkceAuthorizationCode` stays `false`. Swagger (`/docs-json`, when enabled)
documents only enabled routes with cookie auth (`access_token`), hides provider routes when
provider intake is off, never includes the callback path (no Try-it-out; the callback is described
here without live credential examples) and never uses the legacy Bearer scheme as the
self-service credential.

### Provider chain

Start builds the pinned Microsoft authorization URL with mandatory S256 PKCE, `response_type=code`,
query response mode, `XboxLive.signin` scope only, `prompt=select_account` and no nonce or
`offline_access`. The public callback never depends on cookies. For a valid state it rechecks the
ACTIVE non-recovery user and exact live refresh row, atomically claims `AWAITING_PROVIDER →
EXCHANGING`, consumes the sealed verifier, and runs exactly one outbound chain without holding PG
locks: Microsoft token → Xbox user auth → XSTS (`RETAIL`, Minecraft relying party) with matching
single user hash → Minecraft `login_with_xbox` → authenticated Java profile. Endpoints are pinned,
TLS 1.2+ with hostname/SNI/CA verification, public-unicast DNS pinning, no redirects, ambient
proxies or request-controlled URLs/headers, per-hop ≤3 s, whole chain ≤10 s, fresh abort/sockets,
response bodies ≤64 KiB with identity encoding only, and no retries after code dispatch. Only the
canonical Java UUID and name are persisted; tokens, code, verifier, receipt plaintext, Microsoft
subject, email and XUID are never persisted, logged or placed in audit/events. Two concurrent
provider exchanges are allowed globally and per user (no queue); saturation returns
`429 RATE_LIMITED` before claim or exchange.

Provider failures map to fixed failure codes: provider consent denial/`access_denied` →
`422 MinecraftConsentNotGranted`; recognized no-account/no-Java-profile eligibility and profile 404
→ `422 MinecraftProfileUnavailable`; timeouts, 429/5xx, redirects, shape/content-type/encoding
errors and ambiguous 403 → `503 MinecraftLinkUnavailable`. After a code dispatch a timeout/crash
requires a new interactive attempt; the old state is never replayed. Accepted callback failures
issue a fresh receipt only when the final bound `FAILED` write commits; DB/authority failure before
that point never redirects. Failed attempts may append one bounded best-effort
`user.minecraft_link.attempt` FAILURE audit with coarse reason outside the mutation transaction.

### Step-up, unlink and confirm

The `proof` is a discriminated object: `{kind:'password', password, totp?}` or
`{kind:'google', credential, totp?}` with no extra fields. `totp` must be exactly six ASCII digits
when the account has TOTP enabled and absent otherwise; wrong presence/shape is `400
ValidationError`. Password-backed users must use their current local password (72 UTF-8 byte bound,
bcrypt outside locks); backup codes, temporary passwords and raw Microsoft credentials are rejected.
The local TOTP check reuses the existing login TOTP window policy (`epochTolerance=30`): **step-up
inherits the existing TOTP replay semantics and does not add a new one-time gate**. Passwordless
users with a linked, configured Google identity use a fresh two-minute nonce created by the
challenge endpoint, bound to the user, exact refresh row, action and attempt/link target; the Google
ID token must carry the exact current Google subject and nonce digest, and the step-up row is
consumed inside the mutation transaction. The existing Google login/relink nonce, email matching
and login issuance are never used. The Google verifier wait is bounded (3 s); the underlying library
certificate fetch is not cancellable and a late result is discarded.

The final confirm/unlink transactions lock `users` (`FOR UPDATE`), the exact live `refresh_tokens`
row (`FOR SHARE`), then attempt/step-up and the caller's link (`FOR UPDATE`) with
`lock_timeout=250ms` and `statement_timeout=1s`, compare the verified credential snapshot (password
hash / Google subject / TOTP settings), recheck expiry, boot epoch and link incarnation, and commit
the mutation with audit and system event atomically. Confirm commits only the stored staged
server-verified profile, never a client UUID/name; same user + same UUID + fresh proof updates
displayed name and `verifiedAt` under the same `linkId` (audit `user.minecraft_link.reverify`), a
different UUID requires explicit unlink first (`409 MinecraftLinkChanged`), and a foreign legacy
`users.minecraft_uuid` match blocks with the same generic `409 MinecraftLinkConflict` as a current
foreign owner. Own/malformed/unrelated legacy data never grants authority and is never rewritten.
Audit entries `user.minecraft_link.link`, `.reverify`, `.unlink` and system event
`user.minecraft_link.changed` carry fixed `provider`, `from`/`to` (`UNLINKED`/`LINKED`) and
`changeKind`, never external UUID/name, receipt, token, state/hash, email, session ID or IP. On an
uncertain DB commit the response is `503 MinecraftLinkUnavailable` and the owner reads current state;
no automatic re-exchange/replay occurs. Expiry is enforced even if cleanup lags.

### Throttling and capacity

Global Nest throttling stays at 10/min per source IP; per-route overrides and early bounded lane
budgets are charged before verification/outbound work and include failures: reads/preview
`20/min/user`; start `3/min/user` and `20/min/panel`; callback `12/min/source` and `60/min/panel`;
step-up/challenge/confirm/unlink `5/min/user` and `10/min/source` (trusted `req.ip`, IPv6 grouped
by `/64`). Each lane map is capped at 1,024 entries with no active eviction and fails closed
(`429 RATE_LIMITED` with `Retry-After`). Both transient tables (`minecraft_link_attempts` and
`minecraft_link_stepups`) cap at 128 rows each: start supersedes the user's prior attempt, step-up
replaces the user's older nonce, a bounded expired/wrong-epoch batch is removed first under the
one-process admission lock and the call fails closed with `429` at saturation. Cleanup runs at boot
and every minute when master is on (at most 128 expired or wrong-epoch rows per table per pass,
advisory-lock skip). Deleting a user cascades links, attempts and step-ups; deleting a refresh row
cascades attempts and step-ups; a rotation or another-tab refresh invalidates pending flows (default
access 15 min, refresh 7 d) and clients restart the flow rather than pausing session security.

## Persistence, grants and legacy fields (migration 0035)

- `minecraft_account_links`: one row per user and one owner per canonical `java_uuid` (PG `uuid`),
  bounded `java_name` (`[A-Za-z0-9_]{3,16}`), fixed `provider='microsoft_java'`, timestamps. No
  tokens, email, XUID or Microsoft subject.
- `minecraft_link_attempts`: one row per user, unique opaque attempt ID, state digest, refresh-row
  FK with cascade, boot epoch, captured link incarnation, captured access/refresh expiry, state,
  failure code, transient sealed verifier (only `AWAITING_PROVIDER`) and staged profile (only
  `PROVED`), receipt digest (only `PROVED`/`FAILED`). Start creates attempts; confirm consumes
  `PROVED` by deletion; unlink/deletion retire pending material.
- `minecraft_link_stepups`: one row per user, unique nonce digest, refresh-row FK cascade, boot
  epoch, checked action `confirm`/`unlink` with exact attempt/link target, expiry index.
- A partial non-unique index `users_minecraft_uuid_normalized_idx` supports exact normalized
  legacy UUID-shaped string lookups (`minecraft_uuid`) without backfill or rewriting. Legacy
  `users.minecraftUUID`, `minecraftName` and `minecraftVerified` remain in the public projection and
  are **not Item 12 authority**; confirm never writes them and blocks claims on a foreign legacy
  match with the generic conflict.
- Runtime grants: links `SELECT/INSERT/DELETE` plus column `UPDATE (java_name, verified_at)` only;
  attempts `SELECT/INSERT/DELETE` plus `UPDATE` of the mutable state/proof columns only; step-ups
  `SELECT/INSERT/DELETE` only (delete/insert replacement). No DDL, ownership, `TRUNCATE`,
  `REFERENCES` or `TRIGGER`; `audit_log`/`system_events` remain runtime `SELECT/INSERT` only with
  append-only triggers.

## Residual gaps and deployment constraints

- Gate C: controlled HTTPS/Caddy/browser CHIPS evidence and separate operational evidence with an
  approved Microsoft app registration, Java API allowlist and opt-in real account; provider
  credentials and public enablement remain operator-owned and off. The callback/receipt return flow
  is cookie-independent and tested with controlled fixtures; real cross-site CHIPS partition
  behavior in an isolated browser harness remains Gate C evidence. No live Microsoft app approval
  is claimed.
- `OPERATIONAL` cannot be reached until a trusted client origin implements this contract (clears
  the receipt fragment before navigation/scripts, keeps the receipt only in memory and uses POST
  bodies); no PWA/mobile/mod client or browser fixture is shipped.
- The exact Origin allowlist uses the canonical `CORS_ORIGIN` only; a separate configured API origin
  for same-origin browser callers is not introduced.
- Flow is bound to one backend boot epoch and process-local verifier key: a restart invalidates all
  pending attempts/step-ups and requires new interactive starts; no multi-replica enablement claim.
- **Caddy/proxy log redaction (canonical rule, enforced by `bun run check:deployment`).**
  The stock `Caddyfile` writes no HTTP access log and must not add a bare `log` block. Any
  Caddy/proxy access logging in front of MinePanel MUST delete or redact the callback query
  fields `state`, `code`, `error`, `error_description`, `iss`; the response `Location`
  header (it carries `#receipt=`); `Set-Cookie`; and all raw request headers
  (`request>headers delete`, covering `Cookie`, `Authorization`, `X-Setup-Token`); and MUST
  NOT log raw callback query strings or raw request/response headers. The named hardened
  variant is `Caddyfile.logging` (mount it at
  `/etc/caddy/Caddyfile:ro` instead of `./Caddyfile` when logging is required); see
  [docs/deployment.md](./deployment.md#access-logging-and-redaction-canonical-requirement).
  Runbook before any pilot enablement: (1) confirm `bun run check:deployment` passes;
  (2) deploy `Caddyfile.logging` and validate it with
  `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`; (3) exercise one
  start → authorize → callback → preview cycle and inspect the proxy access log: no
  `state`/`code`/`error`/`error_description`/`iss` query values, no `Location` value, no
  `Set-Cookie` value and no raw request headers (`Cookie`, `Authorization`,
  `X-Setup-Token`) and no `#receipt=` may appear; (4) a foreign proxy must be configured
  with equivalent redaction and re-checked the same way.
- Rollout order for an upgrade from a pre-0035 image: run the new `migrate` service (additive
  migration and grants) first, then start the new backend image. Do not boot an old image after
  migration while provider intake is on: an old image never references the new tables but its
  startup blanket `applyRuntimeGrants` would temporarily widen grants on them until the new image
  boots and reapplies explicit restrictions. Reapplying grants keeps the same restrictions.
- Point-in-time restore: restore under quarantine with both flags off; old process boot keys never
  return. Before reopening, run the audited offline rebaseline
  (`scripts/minecraft-linking-rebaseline.mjs`) to remove restored Item 12 links and intents and
  require fresh proof; never run a destructive down migration. The rebaseline command is the only
  supported path; it refuses unsafe contexts and never rewrites legacy fields or existing
  audit/event rows. See the runbook below.

## Restore quarantine and audited rebaseline runbook

Conditions required before running the command (all are enforced by the script):

1. The restored database is still quarantined with `MINECRAFT_ACCOUNT_LINKING_ENABLED=false` and
   `MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false` (unset or exact `false`); any other value is
   refused.
2. Migration `0035` (and therefore the three Item 12 tables plus `audit_log`/`system_events`) is
   present in the restored database; a missing schema is refused.
3. No other client session is connected to the target database (stop the `nestjs` and `migrate`
   services and any `psql` session first). The script also takes a transaction advisory lock and
   `ACCESS EXCLUSIVE` locks on the three Item 12 tables with bounded `lock_timeout`/`statement_timeout`.
4. The connection URL comes from `MINECRAFT_LINKING_REBASELINE_DATABASE_URL` and uses the database
   owner or admin role (for example the one-time `ADMIN_DATABASE_URL` role); the runtime application
   role is refused because it lacks the required elevated `audit_log` privilege.
5. The operator passes the explicit `--confirm-rebaseline` flag.

```bash
MINECRAFT_LINKING_REBASELINE_DATABASE_URL="$ADMIN_DATABASE_URL" \
MINECRAFT_ACCOUNT_LINKING_ENABLED=false \
MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false \
bun scripts/minecraft-linking-rebaseline.mjs --confirm-rebaseline
```

In one transaction the script counts and deletes all rows from `minecraft_link_stepups`,
`minecraft_link_attempts` and `minecraft_account_links`, then appends one
`audit_log` row (`action=user.minecraft_link.rebaseline`, `actor_type=SYSTEM`,
`outcome=SUCCESS`, metadata: `provider`, `changeKind=rebaseline`, `reason=restore_quarantine`,
deleted/before counts, `legacyUsersWithUuid`) and one `system_events` row
(`type=user.minecraft_link.rebaselined`, same payload). It prints one JSON summary with the
deleted counts, audit/event ids and remaining (zero) counts; secrets and the database URL are
never printed. It does not touch `users.minecraft_uuid`, `minecraft_name`, `minecraft_verified`,
existing audit/system-event rows, sessions or any other table. Running it again is a safe no-op
that records another audited zero-count run. After it exits 0, restart the backend with the desired
flags; every affected user must re-link with fresh Microsoft proof (old receipts, states and
step-up nonces are gone). This command does not replace backups, session/user restore policy or
erase older backups, and it does not by itself verify a production restore.
