# Notifications — in-app increment A
Status: implemented behind `SERVER_NOTIFICATIONS_ENABLED=false`; design adopted
2026-12-24 with owner decisions in `plans/minepanel-phase3-notifications-design-20261221.md`
§9.1. In-app inbox only; no SMTP, webhook, transport/contact/egress code, delivery
worker, PWA or scheduler item-9 dispatch exists. Proceed sequentially B (SMTP) → C
(HTTPS webhook) → D (enable evidence) with independent reviews, all off until their
own enable gates and explicit owner approval; no admin config/test-send UI. No
external channel is enabled.

## Scope

- Forward migration `0023` adds `notification_control` (singleton epoch/xid8
  cursor/leader lease), `notification_preferences`, `notification_rules`,
  `notification_inbox` (source-event uniqueness, immutable coalesce bucket,
  30-day expiry), `notification_dedupe` (1 h) and a default-stamped
  `system_events.notification_xid`.
- Intake is one leased PG leader (30 s DB-clock lease) polling committed
  `system_events` below `pg_snapshot_xmin` in `(notification_xid, seq)` order,
  16 source rows/64 recipient pairs per tick, at most 1 h old. Cursor advances
  only after the whole batch. Late/rollback/duplicate rows are safe; the
  `(user_id, source_event_id)` and `(user_id, coalesce_key)` uniques are the
  final defense.
- `mapSystemEvent` is a strict allowlist mapper: lifecycle terminal states,
  backup/restore terminal outcomes, scheduler terminal events with explicit
  `to`, and self-only security events. Extra producer payload is never copied.
  Scheduler producers now carry an additive `to` discriminator; retry is
  `RETRY_WAIT`, not a terminal outcome.
- Fan-out requires an explicit per-server (or self security) rule, a fresh
  ACTIVE non-recovery user, server visibility (OPEN/approved; hidden/creating
  suppressed), and ADMIN-only backup/restore/scheduler topic checks at
  preference write time. Defaults are off.
- API: `GET /api/notifications` (25/50, HMAC cursor, unread filter), unread
  count, `PATCH /:id` first-read, `PATCH /read-all`, preferences GET/PUT with
  strong ETag (`428`/`412`), and idempotent `POST /unsubscribe`. Reads and marks
  re-check fresh authority and visibility; no admin read-on-behalf and no
  per-read audit.
- Ingress runs before the body parser and returns a uniform bodyless no-store
  404 for the complete `/api/notifications` subtree while disabled; enabled
  responses also carry no-store. Capability is `capabilities.notifications.inApp`.

## Retention and safety

Inbox rows expire after 30 days and are cleaned in bounded 200-row slices;
dedupe rows expire after 1 h. No source event or audit row is purged. No
external I/O or network call exists in this increment, and no notification path
gates lifecycle, auth, backup, restore or scheduler.

## Pending before SMTP/webhook
Owner decisions adopted 2026-12-24: sequential B (SMTP) → C (HTTPS webhook) → D (enable
evidence), independent reviews, per-channel enable gates, no admin config/test-send UI.
Verified email/contact revisions, SMTP/HTTPS transport and fake-peer evidence, egress
pinning/firewall ownership, delivery queue/reaper, authenticated-preferences opt-out
(no public RFC 8058 in this phase), capacity/Pi measurements and real relay/receiver
enable evidence remain pending. No external channel may be enabled without verifiable
evidence, real relay/receiver tests and explicit owner approval.
