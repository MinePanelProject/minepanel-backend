# Notifications — in-app (A) and SMTP email (B)

Status: **IMPLEMENTED, flag-off** (`SERVER_NOTIFICATIONS_ENABLED=false`,
`SERVER_NOTIFICATIONS_SMTP_ENABLED=false`); A in-app and B SMTP email are merged at
`ab0d60e255ec1b7d0572084947750cb2e204efb7` on master and B is Argus `VERIFIED` flag-off
(`workspaces/argus/minepanel-item15-notifications-B-rereview-20261225.md`). Design adopted 2026-12-24 with owner decisions in
`plans/minepanel-phase3-notifications-design-20261221.md` §9.1. Increments delivered: **A** in-app
inbox, **B** SMTP email. **C** (HTTPS webhook) and **D** (enable evidence) are not implemented and
remain pending; `capabilities.notifications.webhook` is always `false`. No admin config/test-send
UI, PWA, mobile or scheduler item-9 dispatch exists. No external channel may be enabled without
the item-15 enable evidence and explicit owner approval.

## Flags and static deployment configuration

| Variable | Default | Notes |
|---|---|---|
| `SERVER_NOTIFICATIONS_ENABLED` | `false` | Boot-only in-app feature flag; exact `true`/`false`, invalid disables with a static warning. |
| `SERVER_NOTIFICATIONS_SMTP_ENABLED` | `false` | Boot-only email channel flag; effective only with the main flag and complete static SMTP config; invalid disables with a static warning. |
| `NOTIFICATIONS_SMTP_HOST` | unset | Canonical public DNS relay name (no IP literals, no `localhost`). |
| `NOTIFICATIONS_SMTP_PORT` | `465` | Only `465` (implicit TLS) or `587` (mandatory STARTTLS). |
| `NOTIFICATIONS_SMTP_FROM` | unset | One plain mailbox; also the envelope sender. |
| `NOTIFICATIONS_SMTP_ALLOWED_IPS` | unset | Comma list of public unicast IPs/prefixes (max 16; IPv4 `/24`–`/32`, IPv6 `/64`–`/128` only); the resolved relay must match. |
| `NOTIFICATIONS_SMTP_USERNAME` / `NOTIFICATIONS_SMTP_PASSWORD_FILE` | unset | Optional AUTH PLAIN/LOGIN credentials; password read from a regular file owned by the backend UID with mode 0600. |
| `NOTIFICATIONS_SMTP_CA_FILE` | unset | Optional trusted CA PEM for the relay certificate; same regular-file, owner-UID and mode-0600 checks. |
| `NOTIFICATIONS_SMTP_CONFIG_REVISION` | unset | Nonsecret operator revision (1–64 chars); changing it rotates the activation floor and invalidates old queued jobs. |
| `NOTIFICATIONS_PUBLIC_URL` | unset | Bare `https://` panel origin used for the fixed authenticated-preferences link in mail. |

Provider-agnostic, per-installation files/secrets only: no central MinePanel SMTP service and no
private relay in the pilot. Configuration is validated at boot; unusable SMTP config disables only
the email channel (never core boot/health or in-app) with fixed warnings that never contain secret
values. `GET /api/info` exposes `capabilities.notifications: {inApp, email, webhook}` reflecting
the locally effective config. Pass only the needed variables (and read-only secret-file mounts) to
the backend container, never to Caddy, game or migrate services. No secret value is logged, stored,
audited or returned by the API.

## Increment A — schema, intake, API (unchanged behaviour, flag-off)

- Forward migration `0023` adds `notification_control` (singleton epoch/xid8 cursor/leader lease),
  `notification_preferences`, `notification_rules`, `notification_inbox`, `notification_dedupe`
  and a default-stamped `system_events.notification_xid`. `0033` (B) adds the SMTP columns and
  tables described below.
- Intake is one leased PG leader (30 s DB-clock lease) polling committed `system_events` below
  `pg_snapshot_xmin` in `(notification_xid, seq)` order, 16 source rows/64 recipient pairs per
  tick, at most 1 h old. Cursor advances only after the whole batch.
- `mapSystemEvent` is a strict allowlist mapper; fan-out requires explicit rules, fresh ACTIVE
  non-recovery users, server visibility, and ADMIN-only backup/restore/scheduler checks.
- API: `GET /api/notifications` (25/50, HMAC cursor, unread filter), unread count, first-read
  `PATCH /:id`, `PATCH /read-all`, preferences GET/PUT with strong ETag (`428`/`412`), and
  idempotent `POST /unsubscribe`. Reads/marks re-check fresh authority; no admin read-on-behalf.

## Increment B — SMTP email

### Schema and grants (`drizzle/0033_notifications_smtp.sql`)

- `users.email_revision` (integer, default 1) with a narrow BEFORE UPDATE trigger
  `minepanel_users_email_revision_bump()` that increments only when `email` actually changes
  (prevents A→B→A consent reuse without touching other profile updates).
- `notification_preferences.email_enabled` + `email_start_xid`; `notification_rules.email` +
  `email_start_xid` with `CHECK (NOT email OR in_app)`; `notification_control` gains
  `email_activation_xid`/`email_activation_revision` and the single-slot delivery owner/lease/
  generation/starts columns.
- `notification_email_contacts` (per-user verified revision, 180-day expiry),
  `notification_email_challenges` (one live challenge per user, digest only, failures ≤ 5, 15 min),
  `notification_deliveries` (common leased queue: NOTIFICATION/VERIFICATION, INTENT/UNKNOWN
  evidence, unique per inbox/channel and per challenge/channel, ready/lease/expiry indexes) and
  `notification_rate_buckets` (persistent clock-derived caps).
- `applyRuntimeGrants` grants only app DML on the new tables, keeps `notification_control`
  SELECT/INSERT/UPDATE (no DELETE), forbids TRUNCATE/REFERENCES/TRIGGER, grants EXECUTE on the
  email-revision trigger function, and leaves append-only `audit_log`/`system_events` unchanged.
  Migrations/roles suites cover fresh and pre-SMTP (0032) old-image upgrades.

### API and consent

All routes live under `/api/notifications` with the existing ingress precedence: while the main
flag is off the whole subtree is a uniform bodyless no-store 404; while SMTP is effective-off,
`/api/notifications/email/*` returns the same no-store 404 without affecting preference/opt-out
routes. Enabled responses carry `Cache-Control: no-store`.

- `GET /api/notifications/preferences` adds `emailEnabled`, own `emailReadiness`
  (`unverified|verified|unavailable`) and per-rule `email`.
- `PUT /api/notifications/preferences` accepts `emailEnabled` and per-rule `email`; email opt-in
  requires in-app (`inAppEnabled` and per-rule `inApp`); email writes while the channel is off are
  rejected with 400. Full replacement semantics and strong ETag are unchanged.
- `POST /api/notifications/unsubscribe` accepts `inApp|email|all`, clears the corresponding
  channel bits/generations and closes any live verification challenge.
- `POST /api/notifications/email/verification` (202, no destination data) creates at most one live
  challenge for the current stored email revision and enqueues a fixed verification mail.
  Caps: 15 min expiry, 5 confirmation failures, 1 fresh send/15 min/user, 3/day/user and 100/day
  deployment-wide (all in persistent `notification_rate_buckets`); 401/404/429/400 use sanitized
  shapes. Admission also refuses before 202 when the shared queue is full (128 outstanding or
  5,600 tracked rows).
- `POST /api/notifications/email/verification/confirm` (204 on success, uniform 400 for
  invalid/expired/closed) verifies a constant-time digest, binds the contact to the current
  `email_revision` for 180 days and records `notification.email.verified`. Verification never
  subscribes the user. Authenticated preferences opt-out only; there is no public RFC 8058
  endpoint.

### Delivery worker, TLS and caps

- One global outbound slot (DB-clock 30 s lease, generation fencing, one start per 4 includes at
  most one verification start while ordinary work is ready). Claims use ordered
  `FOR UPDATE SKIP LOCKED` semantics on the shared control row, never holding a connection over
  network I/O.
- States `QUEUED|RETRY_WAIT -> CLAIMED -> INTENT -> DELIVERED|FAILED|UNKNOWN`; terminal
  `SUPPRESSED|EXPIRED` before effect. Every claim and the final intent check re-verify
  config revision, current email revision, verified unexpired contact, preference/rule
  generation floors, fresh ACTIVE/non-recovery user and server visibility/role rules. The exact
  recipient/message/digest snapshot is fixed before the `INTENT` commit and never re-resolved.
- A committed `INTENT` is never retried: after lease expiry the reaper marks it `UNKNOWN`. Retries
  (max 3 attempts, 30 s and 5 min + 0–20% jitter) only occur on provably pre-effect failures or a
  definitive SMTP transient negative reply (e.g. 4xx before/during DATA). A disconnect or timeout
  after message bytes were admitted is `UNKNOWN`.
- Verification codes are 12-char base32 generated after claim, hashed with
  HMAC-SHA-256(`JWT_SECRET` pepper, challenge ID, normalized code) and committed before send;
  plaintext is never stored or reused across ambiguous dispatch. Pre-effect retries generate a
  fresh code.
- SMTP transport (`src/notifications/smtp-transport.ts`): DNS answers resolved fresh and checked
  against `NOTIFICATIONS_SMTP_ALLOWED_IPS` (all answers must be public unicast and allowlisted,
  fail closed on mixed/unresolved); TLS 1.2+ with implicit TLS (465) or mandatory STARTTLS (587,
  no downgrade); certificate/hostname verification before AUTH; one RCPT, fixed plain-text body
  (4 KiB bound), dot-stuffing, no CC/BCC/header injection, 10 s end-to-end deadline, bounded
  shutdown abort. Fake-peer TLS proof under the production Bun runtime:
  `bun run check:smtp-bun` (real loopback sockets, no external network). No secret value or
  message body is stored in delivery rows.
- Delivery caps (pilot baseline): 20 notification jobs/user/day, 400/day deployment-wide,
  128 outstanding, 5,600 tracked rows, 1,200 attempts/day, 12 dispatch starts/min globally and
  3/min/user (verification included). Full queue drops/suppresses external work independently of
  the in-app inbox; no catch-up.
- Config revision change rotates `notification_control.email_activation_xid` and suppresses
  pre-rotation queued work (`config_changed`). Restore/backup safety: stop workers, restore,
  rotate `NOTIFICATIONS_SMTP_CONFIG_REVISION`, restart; pre-restore intents become `UNKNOWN` and
  queued old-revision jobs are suppressed/expired, never replayed.

### Retention and operator maintenance

- Delivery evidence is purged 14 days after creation once terminal; challenges are closed at
  15 min and purged 24 h after expiry; rate buckets 1 h after expiry; contacts after expiry plus
  24 h; inbox/dedupe cleanup remains from increment A. All cleanup is bounded (200-row slices,
  at most 1,000 rows per pass) and automatic reaper/cleanup runs only under the singleton
  delivery lease; automatic windows are anchored at first admission in DB time, not calendar
  boundaries, so 15-minute, minute and daily caps cannot double on boundary ticks. While SMTP
  or the whole feature is off there is **no background work**. The operator runs the
  version-matched maintenance path (reap/expire/cleanup only, never claim or send):
  `bun run notifications:maintenance` with `DATABASE_URL` set (or the same SQL in
  `scripts/notifications-maintenance.mjs`). It is required at least daily while retained
  notification data exists, including after downgrading the image. Schema, grants and evidence
  are preserved; there is no destructive down migration or manual resend/requeue.

## Pending

- **C**: HTTPS webhook transport, restricted bindings/pinning/egress, HMAC signing, receiver
  runbook — not implemented in B.
- **D**: enable evidence (real relay/receiver tests, firewall/egress proof, Pi capacity,
  kill-switch and 24 h measurements) and explicit owner approval — required before any flag is
  enabled.
