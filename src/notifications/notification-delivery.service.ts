import crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { notificationControl } from 'src/db/schema';
import { normalizeMailbox } from './email-address';
import { sendWebhook, type WebhookOutcome, type WebhookSendRequest } from './https-transport';
import {
  type NotificationsConfig,
  readNotificationsConfig,
  type SmtpRelayConfig,
  type WebhookBindingConfig,
  type WebhookSettings,
  webhookBindingFor,
} from './notification-config';
import { buildNotificationMessage, buildVerificationMessage } from './smtp-message';
import { type SmtpOutcome, type SmtpSendRequest, sendSmtp } from './smtp-transport';
import { buildWebhookBody, buildWebhookHeaders } from './webhook-message';

export const NOTIFICATIONS_SMTP_SEND = 'NOTIFICATIONS_SMTP_SEND';
export const NOTIFICATIONS_WEBHOOK_SEND = 'NOTIFICATIONS_WEBHOOK_SEND';
export type SmtpSender = (request: SmtpSendRequest) => Promise<SmtpOutcome>;
export type WebhookSender = (request: WebhookSendRequest) => Promise<WebhookOutcome>;
export type DeliveryOutcome = SmtpOutcome | WebhookOutcome;

const CLAIM_LEASE_SECONDS = 30;
const DEADLINE_MS = 10_000;
const ACTIVE_MS = 1_000;
const IDLE_MS = 5_000;
const VERIFICATION_TTL_MS = 15 * 60_000;
const CONTACT_TTL_MS = 180 * 24 * 60 * 60_000;
const PENDING_LIFETIME_MS = 60 * 60_000;
const RETRY_DELAYS_MS = [30_000, 300_000];
const MAX_ATTEMPTS = 3;
const EVIDENCE_TTL_MS = 14 * 24 * 60 * 60_000;
const CHALLENGE_RETENTION_MS = 24 * 60 * 60_000;
const BUCKET_RETENTION_MS = 60 * 60_000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
export type NotificationTx = Tx;

interface OptInRow extends Record<string, unknown> {
  prefs_version: number;
  email_enabled: boolean;
  webhook_enabled: boolean;
  in_app_enabled: boolean;
  prefs_start_before: boolean;
  prefs_email_before: boolean;
  prefs_webhook_before: boolean;
  rule_email: boolean | null;
  rule_webhook: boolean | null;
  rule_in_app: boolean | null;
  rule_start_before: boolean | null;
  rule_email_before: boolean | null;
  rule_webhook_before: boolean | null;
  user_email: string;
  email_revision: number;
  status: string;
  must_change_password: boolean;
  contact_revision: number | null;
  contact_live: boolean | null;
  email_after_floor: boolean;
  webhook_after_floor: boolean;
}

export interface ClaimedDelivery {
  id: string;
  channel: 'email' | 'webhook';
  targetKind: 'NOTIFICATION' | 'VERIFICATION';
  inboxId: string | null;
  challengeId: string | null;
  configRevision: string;
  preferenceVersion: number;
  contactRevision: number;
  attemptCount: number;
  claimGeneration: number;
  slotGeneration: number;
  expiresAt: Date;
}

interface AssessmentRow extends Record<string, unknown> {
  id: string;
  channel: string;
  target_kind: string;
  inbox_id: string | null;
  challenge_id: string | null;
  factory_state: string;
  factory_owner: string | null;
  claim_generation: string;
  attempt_count: number;
  config_revision: string;
  preference_version: number;
  contact_revision: number;
  lease_live: boolean;
  expires_live: boolean;
  inbox_live: boolean;
  topic: string | null;
  kind: string | null;
  outcome: string | null;
  occurred_at: string | null;
  inbox_server_id: string | null;
  event_xid: string | null;
  email_event_after_floor: boolean | null;
  webhook_event_after_floor: boolean | null;
  user_id: string | null;
  user_email: string | null;
  user_email_revision: number | null;
  user_status: string | null;
  must_change_password: boolean | null;
  user_role: string | null;
  prefs_version: number | null;
  prefs_in_app: boolean | null;
  prefs_email: boolean | null;
  prefs_webhook: boolean | null;
  prefs_start_before: boolean | null;
  prefs_email_before: boolean | null;
  prefs_webhook_before: boolean | null;
  contact_email_revision: number | null;
  contact_live: boolean | null;
  rule_email: boolean | null;
  rule_webhook: boolean | null;
  rule_in_app: boolean | null;
  rule_start_before: boolean | null;
  rule_email_before: boolean | null;
  rule_webhook_before: boolean | null;
  challenge_user_id: string | null;
  challenge_revision: number | null;
  challenge_live: boolean | null;
  challenge_digest_present: boolean | null;
  challenge_expires_live: boolean | null;
}

type Verdict =
  | { ok: true; snapshot: PreparedDelivery }
  | { ok: false; state: 'SUPPRESSED' | 'EXPIRED'; reason: string };

interface PreparedEmailDelivery {
  channel: 'email';
  delivery: ClaimedDelivery;
  to: string;
  relay: SmtpRelayConfig;
  message: Buffer;
  verification: { challengeId: string; digest: string } | null;
}

interface PreparedWebhookDelivery {
  channel: 'webhook';
  delivery: ClaimedDelivery;
  binding: WebhookBindingConfig;
  body: Buffer;
  headers: Record<string, string>;
}

type PreparedDelivery = PreparedEmailDelivery | PreparedWebhookDelivery;

@Injectable()
export class NotificationDeliveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NotificationDeliveryService.name);
  private readonly owner = crypto.randomUUID();
  private config: NotificationsConfig | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private running = false;
  private abort: AbortController | null = null;
  private reaperNext = 0;
  private cleanupNext = 0;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    @Optional()
    @Inject(NOTIFICATIONS_SMTP_SEND)
    private readonly transport: SmtpSender = sendSmtp,
    @Optional()
    @Inject(NOTIFICATIONS_WEBHOOK_SEND)
    private readonly webhookTransport: WebhookSender = sendWebhook,
  ) {}

  private loadConfig(): NotificationsConfig {
    this.config ??= readNotificationsConfig(this.configService);
    return this.config;
  }

  private emailEffective(): { relay: SmtpRelayConfig } | null {
    const config = this.loadConfig();
    if (!config.email || config.smtp === null) return null;
    return { relay: config.smtp };
  }

  private webhookEffective(): { settings: WebhookSettings } | null {
    const config = this.loadConfig();
    if (!config.webhook || config.webhookConfig === null) return null;
    return { settings: config.webhookConfig };
  }

  private anyEffective(): boolean {
    return this.emailEffective() !== null || this.webhookEffective() !== null;
  }

  onApplicationBootstrap(): void {
    if (!this.anyEffective()) return;
    this.startLoop();
  }

  private startLoop(): void {
    if (this.timer !== null) return;
    this.schedule(0);
  }

  onModuleDestroy(): void {
    this.stopping = true;
    this.abort?.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.stopping || this.running) return;
    this.running = true;
    let delay = IDLE_MS;
    try {
      const worked = await this.runOnce();
      if (Date.now() >= this.reaperNext) {
        this.reaperNext = Date.now() + 30_000;
        await this.reaperPass();
      }
      if (Date.now() >= this.cleanupNext) {
        this.cleanupNext = Date.now() + 3_600_000;
        await this.cleanupPass();
      }
      delay = worked ? ACTIVE_MS : IDLE_MS;
    } catch {
      this.logger.warn('notification delivery cycle failed; will retry');
    } finally {
      this.running = false;
      this.schedule(delay);
    }
  }

  /** Claims, prepares, commits INTENT, sends and finalizes at most one delivery. */
  async runOnce(): Promise<boolean> {
    if (!this.anyEffective()) return false;
    const claimed = await this.claimNext();
    if (claimed === null) return false;
    try {
      const prepared = await this.prepare(claimed);
      if (!prepared.ok) {
        await this.settleWithoutSend(claimed, prepared.state, prepared.reason);
        return true;
      }
      const intent = await this.commitIntent(prepared.snapshot);
      if (!intent) {
        await this.settleWithoutSend(claimed, 'SUPPRESSED', 'intent_not_committed');
        return true;
      }
      const outcome = await this.deliver(prepared.snapshot);
      await this.finalize(claimed, prepared.snapshot, outcome);
      return true;
    } catch {
      this.logger.warn('notification delivery attempt failed; deferred to reaper');
      return true;
    }
  }

  private async claimNext(): Promise<ClaimedDelivery | null> {
    const emailInfo = this.emailEffective();
    const webhookInfo = this.webhookEffective();
    if (emailInfo === null && webhookInfo === null) return null;
    return this.db.transaction(async (tx) => {
      const [control] = await tx
        .select()
        .from(notificationControl)
        .where(eq(notificationControl.id, 'singleton'))
        .for('update');
      if (control === undefined) return null;
      const [clock] = await tx.execute<{ now: string; xid: string }>(sql`
        SELECT clock_timestamp()::text AS now, pg_current_xact_id()::text AS xid
      `);
      const now = new Date(clock?.now ?? 0);
      const slotLive =
        control.deliveryOwner !== null &&
        control.deliveryOwner !== this.owner &&
        control.deliveryLeaseExpiresAt !== null &&
        control.deliveryLeaseExpiresAt.getTime() > now.getTime();
      if (slotLive) return null;
      const emailFloorStale =
        emailInfo !== null &&
        (control.emailActivationXid === null ||
          control.emailActivationRevision !== emailInfo.relay.revision);
      const emailFloor =
        emailInfo === null
          ? null
          : emailFloorStale
            ? (clock?.xid ?? null)
            : control.emailActivationXid;
      if (emailInfo !== null && emailFloor === null) return null;
      const webhookFloorStale =
        webhookInfo !== null &&
        (control.webhookActivationXid === null ||
          control.webhookActivationRevision !== webhookInfo.settings.revision);
      const webhookFloor =
        webhookInfo === null
          ? null
          : webhookFloorStale
            ? (clock?.xid ?? null)
            : control.webhookActivationXid;
      if (webhookInfo !== null && webhookFloor === null) return null;
      if (emailInfo !== null && emailFloorStale) {
        // A restored/rotated database must not dispatch pre-rotation intents or queued mail.
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'UNKNOWN', safe_reason = 'config_revision_changed',
              finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
              updated_at = clock_timestamp()
          WHERE id IN (
            SELECT id FROM notification_deliveries
            WHERE channel = 'email' AND state = 'INTENT'
              AND config_revision <> ${emailInfo.relay.revision}
            LIMIT 200
          )
        `);
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'SUPPRESSED', safe_reason = 'config_changed',
              finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
              updated_at = clock_timestamp()
          WHERE id IN (
            SELECT id FROM notification_deliveries
            WHERE channel = 'email' AND state IN ('QUEUED','RETRY_WAIT','CLAIMED')
              AND config_revision <> ${emailInfo.relay.revision}
            LIMIT 200
          )
        `);
      }
      if (webhookInfo !== null && webhookFloorStale) {
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'UNKNOWN', safe_reason = 'config_revision_changed',
              finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
              updated_at = clock_timestamp()
          WHERE id IN (
            SELECT id FROM notification_deliveries
            WHERE channel = 'webhook' AND state = 'INTENT'
              AND config_revision <> ${webhookInfo.settings.revision}
            LIMIT 200
          )
        `);
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'SUPPRESSED', safe_reason = 'config_changed',
              finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
              updated_at = clock_timestamp()
          WHERE id IN (
            SELECT id FROM notification_deliveries
            WHERE channel = 'webhook' AND state IN ('QUEUED','RETRY_WAIT','CLAIMED')
              AND config_revision <> ${webhookInfo.settings.revision}
            LIMIT 200
          )
        `);
      }
      const slotGeneration = control.deliveryGeneration + 1;
      await tx
        .update(notificationControl)
        .set({
          emailActivationXid:
            emailInfo === null ? control.emailActivationXid : sql`${emailFloor ?? '0'}::xid8`,
          emailActivationRevision:
            emailInfo === null ? control.emailActivationRevision : emailInfo.relay.revision,
          webhookActivationXid:
            webhookInfo === null ? control.webhookActivationXid : sql`${webhookFloor ?? '0'}::xid8`,
          webhookActivationRevision:
            webhookInfo === null
              ? control.webhookActivationRevision
              : webhookInfo.settings.revision,
          deliveryOwner: this.owner,
          deliveryGeneration: slotGeneration,
          deliveryLeaseExpiresAt: sql`clock_timestamp() + interval '${sql.raw(String(CLAIM_LEASE_SECONDS))} seconds'`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(notificationControl.id, 'singleton'));

      const ordinaryEmail =
        emailInfo === null || emailFloor === null
          ? []
          : await tx.execute<{ id: string; user_id: string | null }>(sql`
              SELECT d.id, i.user_id FROM notification_deliveries d
              JOIN notification_inbox i ON i.id = d.inbox_id
              JOIN system_events se ON se.id = i.source_event_id::text
              WHERE d.channel = 'email'
                AND d.state IN ('QUEUED','RETRY_WAIT')
                AND d.target_kind = 'NOTIFICATION'
                AND d.ready_at <= clock_timestamp()
                AND d.expires_at > clock_timestamp()
                AND se.notification_xid IS NOT NULL
                AND se.notification_xid >= ${emailFloor}::xid8
              ORDER BY d.ready_at, d.id
              LIMIT 1
            `);
      const webhookUserIds = webhookInfo?.settings.bindings.map((binding) => binding.userId) ?? [];
      const ordinaryWebhook =
        webhookInfo === null || webhookFloor === null || webhookUserIds.length === 0
          ? []
          : await tx.execute<{ id: string; user_id: string | null }>(sql`
              SELECT d.id, i.user_id FROM notification_deliveries d
              JOIN notification_inbox i ON i.id = d.inbox_id
              JOIN system_events se ON se.id = i.source_event_id::text
              WHERE d.channel = 'webhook'
                AND d.state IN ('QUEUED','RETRY_WAIT')
                AND d.target_kind = 'NOTIFICATION'
                AND d.ready_at <= clock_timestamp()
                AND d.expires_at > clock_timestamp()
                AND se.notification_xid IS NOT NULL
                AND se.notification_xid >= ${webhookFloor}::xid8
                AND i.user_id IN (${sql.join(
                  webhookUserIds.map((id) => sql`${id}`),
                  sql`, `,
                )})
              ORDER BY d.ready_at, d.id
              LIMIT 1
            `);
      const verification =
        emailInfo === null
          ? []
          : await tx.execute<{ id: string; user_id: string | null }>(sql`
              SELECT d.id, ch.user_id FROM notification_deliveries d
              JOIN notification_email_challenges ch ON ch.id = d.challenge_id
              WHERE d.channel = 'email'
                AND d.state IN ('QUEUED','RETRY_WAIT')
                AND d.target_kind = 'VERIFICATION'
                AND d.challenge_id IS NOT NULL
                AND d.ready_at <= clock_timestamp()
                AND d.expires_at > clock_timestamp()
              ORDER BY d.ready_at, d.id
              LIMIT 1
            `);
      let candidate: string | null = null;
      let candidateUser: string | null = null;
      let candidateChannel: 'email' | 'webhook' = 'email';
      let ordinaryId: string | null = null;
      let ordinaryUser: string | null = null;
      const emailOrdId = ordinaryEmail[0]?.id ?? null;
      const webhookOrdId = ordinaryWebhook[0]?.id ?? null;
      if (emailOrdId !== null && webhookOrdId !== null) {
        const useWebhook = control.deliveryStarts % 2 === 1;
        ordinaryId = useWebhook ? webhookOrdId : emailOrdId;
        ordinaryUser = useWebhook
          ? (ordinaryWebhook[0]?.user_id ?? null)
          : (ordinaryEmail[0]?.user_id ?? null);
        candidateChannel = useWebhook ? 'webhook' : 'email';
      } else if (emailOrdId !== null) {
        ordinaryId = emailOrdId;
        ordinaryUser = ordinaryEmail[0]?.user_id ?? null;
        candidateChannel = 'email';
      } else if (webhookOrdId !== null) {
        ordinaryId = webhookOrdId;
        ordinaryUser = ordinaryWebhook[0]?.user_id ?? null;
        candidateChannel = 'webhook';
      }
      const verificationId = verification[0]?.id ?? null;
      if (verificationId !== null && (ordinaryId === null || control.deliveryStarts % 4 === 3)) {
        candidate = verificationId;
        candidateUser = verification[0]?.user_id ?? null;
        candidateChannel = 'email';
      } else if (ordinaryId !== null) {
        candidate = ordinaryId;
        candidateUser = ordinaryUser;
      }
      if (candidate === null || candidateUser === null) {
        await this.releaseSlot(tx, slotGeneration);
        return null;
      }
      const bindingId =
        candidateChannel === 'webhook' && webhookInfo !== null
          ? (webhookBindingFor(webhookInfo.settings, candidateUser)?.id ?? null)
          : null;
      if (candidateChannel === 'webhook' && bindingId === null) {
        await this.releaseSlot(tx, slotGeneration);
        return null;
      }
      if (!(await this.admitDispatch(tx, candidateUser, bindingId))) {
        await this.releaseSlot(tx, slotGeneration);
        return null;
      }
      const claimed = await tx.execute<{
        id: string;
        channel: string;
        target_kind: 'NOTIFICATION' | 'VERIFICATION';
        inbox_id: string | null;
        challenge_id: string | null;
        config_revision: string;
        preference_version: number;
        contact_revision: number;
        attempt_count: number;
        claim_generation: string;
        expires_at: string;
      }>(sql`
        UPDATE notification_deliveries
        SET state = 'CLAIMED',
            owner = ${this.owner},
            claim_generation = claim_generation + 1,
            attempt_count = attempt_count + 1,
            lease_expires_at = clock_timestamp() + interval '${sql.raw(String(CLAIM_LEASE_SECONDS))} seconds',
            updated_at = clock_timestamp()
        WHERE id = ${candidate}
          AND channel = ${candidateChannel}
          AND state IN ('QUEUED','RETRY_WAIT')
          AND expires_at > clock_timestamp()
        RETURNING id, channel, target_kind, inbox_id, challenge_id, config_revision, preference_version,
                  contact_revision, attempt_count, claim_generation, expires_at::text AS expires_at
      `);
      const row = claimed[0];
      if (row === undefined) {
        await this.releaseSlot(tx, slotGeneration);
        return null;
      }
      await tx
        .update(notificationControl)
        .set({ deliveryStarts: sql`${notificationControl.deliveryStarts} + 1` })
        .where(eq(notificationControl.id, 'singleton'));
      return {
        id: row.id,
        channel: row.channel === 'webhook' ? 'webhook' : 'email',
        targetKind: row.target_kind,
        inboxId: row.inbox_id,
        challengeId: row.challenge_id,
        configRevision: row.config_revision,
        preferenceVersion: row.preference_version,
        contactRevision: row.contact_revision,
        attemptCount: row.attempt_count,
        claimGeneration: Number(row.claim_generation),
        slotGeneration,
        expiresAt: new Date(row.expires_at),
      };
    });
  }

  /** Operator maintenance while SMTP is disabled: reap and expire only, never claim, prepare, intent or send. */
  async maintenancePass(): Promise<void> {
    await this.reaperPass(true);
    await this.cleanupPass(true);
  }

  /** Enqueues (or records suppression for) email/webhook deliveries inside the intake transaction. */
  async enqueueForInbox(
    tx: Tx,
    input: {
      inboxId: string;
      userId: string;
      topic: string;
      serverId: string | null;
      occurredAt: Date;
      eventXid: string;
    },
  ): Promise<void> {
    const emailInfo = this.emailEffective();
    const webhookInfo = this.webhookEffective();
    if (emailInfo === null && webhookInfo === null) return;
    const floorRows = await tx.execute<{
      email_floor: string | null;
      webhook_floor: string | null;
    }>(sql`
      SELECT email_activation_xid::text AS email_floor,
             webhook_activation_xid::text AS webhook_floor
      FROM notification_control WHERE id = 'singleton'
    `);
    const emailFloor = floorRows[0]?.email_floor ?? null;
    const webhookFloor = floorRows[0]?.webhook_floor ?? null;
    const rows = await tx.execute<OptInRow>(sql`
      SELECT
        p.version AS prefs_version, p.email_enabled, p.webhook_enabled, p.in_app_enabled,
        (p.start_xid < ${input.eventXid}::xid8) AS prefs_start_before,
        (p.email_start_xid < ${input.eventXid}::xid8) AS prefs_email_before,
        (p.webhook_start_xid < ${input.eventXid}::xid8) AS prefs_webhook_before,
        r.email AS rule_email, r.webhook AS rule_webhook, r.in_app AS rule_in_app,
        (r.id IS NOT NULL AND r.start_xid < ${input.eventXid}::xid8) AS rule_start_before,
        (r.id IS NOT NULL AND r.email_start_xid < ${input.eventXid}::xid8) AS rule_email_before,
        (r.id IS NOT NULL AND r.webhook_start_xid < ${input.eventXid}::xid8) AS rule_webhook_before,
        u.email AS user_email, u.email_revision, u.status, u.must_change_password,
        ct.email_revision AS contact_revision,
        (ct.user_id IS NOT NULL AND ct.expires_at > clock_timestamp()) AS contact_live,
        (${input.eventXid}::xid8 >= COALESCE(${emailFloor}::xid8, '0'::xid8)) AS email_after_floor,
        (${input.eventXid}::xid8 >= COALESCE(${webhookFloor}::xid8, '0'::xid8)) AS webhook_after_floor
      FROM notification_preferences p
      JOIN users u ON u.id = p.user_id
      LEFT JOIN notification_email_contacts ct ON ct.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT r.id, r.email, r.webhook, r.in_app, r.start_xid, r.email_start_xid, r.webhook_start_xid
        FROM notification_rules r
        WHERE r.user_id = p.user_id AND r.topic = ${input.topic}
          AND ((${input.topic} = 'ACCOUNT_SECURITY' AND r.scope_key = 'self')
            OR (${input.topic} <> 'ACCOUNT_SECURITY' AND r.server_id = ${input.serverId}))
        LIMIT 1
      ) r ON TRUE
      WHERE p.user_id = ${input.userId}
      LIMIT 1
    `);
    const row = rows[0];
    if (row === undefined) return;
    const expiresAt = new Date(input.occurredAt.getTime() + PENDING_LIFETIME_MS);
    if (expiresAt.getTime() <= Date.now()) return;

    const persist = async (
      channel: 'email' | 'webhook',
      initial: { state: 'QUEUED' | 'SUPPRESSED'; reason: string | null },
      revision: string,
    ): Promise<void> => {
      let state = initial.state;
      let reason = initial.reason;
      if (state === 'QUEUED') {
        const [outstanding] = await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM notification_deliveries
          WHERE state IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT')
        `);
        const [tracked] = await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM notification_deliveries
        `);
        if ((outstanding?.count ?? 0) >= 128 || (tracked?.count ?? 0) >= 5600) return;
        const userOk = await this.admitBucket(tx, `deliver:user:${input.userId}:day`, 20, 86_400);
        const deployOk = userOk && (await this.admitBucket(tx, 'deliver:deploy:day', 400, 86_400));
        if (!deployOk) {
          state = 'SUPPRESSED';
          reason = 'capacity_suppressed';
        }
      }
      const finishedAt = state === 'SUPPRESSED' ? new Date().toISOString() : null;
      await tx.execute(sql`
        INSERT INTO notification_deliveries (
          channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
          state, safe_reason, ready_at, expires_at, finished_at
        ) VALUES (
          ${channel}, 'NOTIFICATION', ${input.inboxId}, ${revision}, ${row.prefs_version},
          ${row.email_revision}, ${state}, ${reason}, clock_timestamp(),
          ${expiresAt.toISOString()}::timestamptz, ${finishedAt}::timestamptz
        )
        ON CONFLICT DO NOTHING
      `);
    };

    if (emailInfo !== null && emailFloor !== null && row.rule_email === true) {
      let state: 'QUEUED' | 'SUPPRESSED' = 'QUEUED';
      let reason: string | null = null;
      if (row.email_after_floor !== true) {
        state = 'SUPPRESSED';
        reason = 'floor';
      } else if (
        row.status !== 'ACTIVE' ||
        row.must_change_password === true ||
        normalizeMailbox(row.user_email) === null
      ) {
        state = 'SUPPRESSED';
        reason = 'user_ineligible';
      } else if (
        row.email_enabled !== true ||
        row.in_app_enabled !== true ||
        row.rule_in_app !== true ||
        row.prefs_start_before !== true ||
        row.prefs_email_before !== true ||
        row.rule_start_before !== true ||
        row.rule_email_before !== true
      ) {
        state = 'SUPPRESSED';
        reason = 'consent_stale';
      } else if (row.contact_revision === null) {
        state = 'SUPPRESSED';
        reason = 'contact_unverified';
      } else if (row.contact_revision !== row.email_revision) {
        state = 'SUPPRESSED';
        reason = 'contact_revision_mismatch';
      } else if (row.contact_live !== true) {
        state = 'SUPPRESSED';
        reason = 'contact_expired';
      }
      await persist('email', { state, reason }, emailInfo.relay.revision);
    }

    if (
      webhookInfo !== null &&
      webhookFloor !== null &&
      row.rule_webhook === true &&
      input.topic !== 'ACCOUNT_SECURITY'
    ) {
      let state: 'QUEUED' | 'SUPPRESSED' = 'QUEUED';
      let reason: string | null = null;
      if (row.webhook_after_floor !== true) {
        state = 'SUPPRESSED';
        reason = 'floor';
      } else if (row.status !== 'ACTIVE' || row.must_change_password === true) {
        state = 'SUPPRESSED';
        reason = 'user_ineligible';
      } else if (
        row.webhook_enabled !== true ||
        row.in_app_enabled !== true ||
        row.rule_in_app !== true ||
        row.prefs_start_before !== true ||
        row.prefs_webhook_before !== true ||
        row.rule_start_before !== true ||
        row.rule_webhook_before !== true
      ) {
        state = 'SUPPRESSED';
        reason = 'consent_stale';
      } else if (webhookBindingFor(webhookInfo.settings, input.userId) === null) {
        state = 'SUPPRESSED';
        reason = 'binding_missing';
      }
      await persist('webhook', { state, reason }, webhookInfo.settings.revision);
    }
  }

  /** Enqueues a verification delivery for a freshly created challenge (same transaction as the request). */
  async enqueueVerification(
    tx: Tx,
    input: {
      challengeId: string;
      preferenceVersion: number;
      emailRevision: number;
      expiresAt: Date;
    },
  ): Promise<void> {
    const emailInfo = this.emailEffective();
    if (emailInfo === null) return;
    await tx.execute(sql`
      INSERT INTO notification_deliveries (
        channel, target_kind, challenge_id, config_revision, preference_version, contact_revision,
        state, ready_at, expires_at
      ) VALUES (
        'email', 'VERIFICATION', ${input.challengeId}, ${emailInfo.relay.revision}, ${input.preferenceVersion},
        ${input.emailRevision}, 'QUEUED', clock_timestamp(), ${input.expiresAt.toISOString()}::timestamptz
      )
      ON CONFLICT DO NOTHING
    `);
  }

  private async admitBucket(
    tx: Tx,
    key: string,
    limit: number,
    ttlSeconds: number,
  ): Promise<boolean> {
    // Anchored window: the expiry is fixed at first admission, never a calendar boundary.
    const ttl = sql.raw(String(ttlSeconds));
    const rows = await tx.execute<{ count: number }>(sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES (${key}, 1, clock_timestamp() + interval '${ttl} seconds', clock_timestamp())
      ON CONFLICT (bucket_key) DO UPDATE SET
        count = CASE WHEN notification_rate_buckets.expires_at <= clock_timestamp() THEN 1
                     ELSE notification_rate_buckets.count + 1 END,
        expires_at = CASE WHEN notification_rate_buckets.expires_at <= clock_timestamp()
                          THEN clock_timestamp() + interval '${ttl} seconds'
                          ELSE notification_rate_buckets.expires_at END,
        updated_at = clock_timestamp()
      WHERE notification_rate_buckets.expires_at <= clock_timestamp()
         OR notification_rate_buckets.count < ${limit}
      RETURNING count
    `);
    return rows.length > 0;
  }

  private async admitDispatch(tx: Tx, userId: string, bindingId: string | null): Promise<boolean> {
    const checks = [
      { key: 'dispatch:deploy:min', limit: 12, ttlSeconds: 60 },
      { key: `dispatch:user:${userId}:min`, limit: 3, ttlSeconds: 60 },
      { key: 'attempts:day', limit: 1200, ttlSeconds: 86_400 },
    ];
    if (bindingId !== null) {
      checks.push({ key: `dispatch:binding:${bindingId}:min`, limit: 3, ttlSeconds: 60 });
    }
    for (const check of checks) {
      if (!(await this.admitBucket(tx, check.key, check.limit, check.ttlSeconds))) return false;
    }
    return true;
  }

  private async releaseSlot(tx: Tx, generation: number): Promise<void> {
    await tx.execute(sql`
      UPDATE notification_control
      SET delivery_owner = NULL, delivery_lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE id = 'singleton' AND delivery_owner = ${this.owner} AND delivery_generation = ${generation}
    `);
  }

  private async assess(
    tx: Tx,
    deliveryId: string,
    mode: 'prepare' | 'intent' = 'prepare',
  ): Promise<Verdict> {
    const rows = await tx.execute<AssessmentRow>(sql`
      SELECT
        d.id, d.channel, d.target_kind, d.inbox_id, d.challenge_id, d.state AS factory_state,
        d.owner AS factory_owner, d.claim_generation, d.attempt_count, d.config_revision,
        d.preference_version, d.contact_revision,
        (d.lease_expires_at > clock_timestamp()) AS lease_live,
        (d.expires_at > clock_timestamp()) AS expires_live,
        (i.id IS NOT NULL AND i.expires_at > clock_timestamp()) AS inbox_live,
        i.topic, i.kind, i.outcome, i.occurred_at::text AS occurred_at,
        i.server_id AS inbox_server_id,
        se.notification_xid::text AS event_xid,
        (se.notification_xid IS NOT NULL AND c.email_activation_xid IS NOT NULL
          AND se.notification_xid >= c.email_activation_xid) AS email_event_after_floor,
        (se.notification_xid IS NOT NULL AND c.webhook_activation_xid IS NOT NULL
          AND se.notification_xid >= c.webhook_activation_xid) AS webhook_event_after_floor,
        u.id AS user_id, u.email AS user_email, u.email_revision AS user_email_revision,
        u.status AS user_status, u.must_change_password, u.role AS user_role,
        p.version AS prefs_version, p.in_app_enabled AS prefs_in_app,
        p.email_enabled AS prefs_email, p.webhook_enabled AS prefs_webhook,
        (se.notification_xid IS NOT NULL AND p.start_xid < se.notification_xid) AS prefs_start_before,
        (se.notification_xid IS NOT NULL AND p.email_start_xid < se.notification_xid) AS prefs_email_before,
        (se.notification_xid IS NOT NULL AND p.webhook_start_xid < se.notification_xid) AS prefs_webhook_before,
        ct.email_revision AS contact_email_revision,
        (ct.user_id IS NOT NULL AND ct.expires_at > clock_timestamp()) AS contact_live,
        r.email AS rule_email, r.webhook AS rule_webhook, r.in_app AS rule_in_app,
        (r.id IS NOT NULL AND se.notification_xid IS NOT NULL AND r.start_xid < se.notification_xid) AS rule_start_before,
        (r.id IS NOT NULL AND se.notification_xid IS NOT NULL AND r.email_start_xid < se.notification_xid) AS rule_email_before,
        (r.id IS NOT NULL AND se.notification_xid IS NOT NULL AND r.webhook_start_xid < se.notification_xid) AS rule_webhook_before,
        ch.user_id AS challenge_user_id, ch.email_revision AS challenge_revision,
        (ch.id IS NOT NULL AND ch.closed_at IS NULL) AS challenge_live,
        (ch.code_digest IS NOT NULL) AS challenge_digest_present,
        (ch.id IS NOT NULL AND ch.expires_at > clock_timestamp()) AS challenge_expires_live
      FROM notification_deliveries d
      CROSS JOIN notification_control c
      LEFT JOIN notification_inbox i ON i.id = d.inbox_id
      LEFT JOIN system_events se ON se.id = i.source_event_id::text
      LEFT JOIN notification_email_challenges ch ON ch.id = d.challenge_id
      LEFT JOIN LATERAL (
        SELECT CASE WHEN d.target_kind = 'VERIFICATION' THEN ch.user_id ELSE i.user_id END AS id
      ) target ON TRUE
      LEFT JOIN users u ON u.id = target.id
      LEFT JOIN notification_preferences p ON p.user_id = u.id
      LEFT JOIN notification_email_contacts ct ON ct.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT r.id, r.email, r.webhook, r.in_app, r.start_xid, r.email_start_xid, r.webhook_start_xid
        FROM notification_rules r
        WHERE i.id IS NOT NULL AND r.user_id = i.user_id AND r.topic = i.topic
          AND ((i.topic = 'ACCOUNT_SECURITY' AND r.scope_key = 'self')
            OR (i.topic <> 'ACCOUNT_SECURITY' AND r.server_id = i.server_id))
        LIMIT 1
      ) r ON TRUE
      WHERE d.id = ${deliveryId} AND c.id = 'singleton'
      LIMIT 1
    `);
    const row = rows[0];
    if (row === undefined) return { ok: false, state: 'SUPPRESSED', reason: 'missing' };
    if (!row.expires_live) return { ok: false, state: 'EXPIRED', reason: 'expired' };
    if (row.factory_state !== 'CLAIMED' || row.factory_owner !== this.owner) {
      return { ok: false, state: 'SUPPRESSED', reason: 'stale_generation' };
    }
    if (!row.lease_live) return { ok: false, state: 'SUPPRESSED', reason: 'lease_expired' };
    const channel: 'email' | 'webhook' = row.channel === 'webhook' ? 'webhook' : 'email';
    const emailInfo = this.emailEffective();
    const webhookInfo = this.webhookEffective();
    if (channel === 'email') {
      if (emailInfo === null || emailInfo.relay.revision !== row.config_revision) {
        return { ok: false, state: 'SUPPRESSED', reason: 'config_changed' };
      }
    } else if (webhookInfo === null || webhookInfo.settings.revision !== row.config_revision) {
      return { ok: false, state: 'SUPPRESSED', reason: 'config_changed' };
    }
    if (row.user_id === null || row.user_status !== 'ACTIVE' || row.must_change_password === true) {
      return { ok: false, state: 'SUPPRESSED', reason: 'user_ineligible' };
    }
    const userRevision = row.user_email_revision ?? 0;
    const delivery: ClaimedDelivery = {
      id: row.id,
      channel,
      targetKind: row.target_kind === 'VERIFICATION' ? 'VERIFICATION' : 'NOTIFICATION',
      inboxId: row.inbox_id,
      challengeId: row.challenge_id,
      configRevision: row.config_revision,
      preferenceVersion: row.preference_version,
      contactRevision: row.contact_revision,
      attemptCount: row.attempt_count,
      claimGeneration: Number(row.claim_generation),
      slotGeneration: 0,
      expiresAt: new Date(),
    };

    if (channel === 'webhook') {
      if (delivery.targetKind !== 'NOTIFICATION' || delivery.inboxId === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'detached' };
      }
      if (row.inbox_live !== true) {
        return { ok: false, state: 'EXPIRED', reason: 'detached' };
      }
      if (row.event_xid === null || row.webhook_event_after_floor !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'floor' };
      }
      if (row.topic === 'ACCOUNT_SECURITY' || row.topic === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'webhook_topic' };
      }
      if (
        row.prefs_webhook !== true ||
        row.prefs_in_app !== true ||
        row.prefs_version !== delivery.preferenceVersion ||
        row.prefs_start_before !== true ||
        row.prefs_webhook_before !== true
      ) {
        return { ok: false, state: 'SUPPRESSED', reason: 'preferences_changed' };
      }
      if (row.rule_webhook !== true || row.rule_in_app !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'rule_missing' };
      }
      if (row.rule_start_before !== true || row.rule_webhook_before !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'rule_generation' };
      }
      const visible = await this.visibleFor(tx, row);
      if (!visible) return { ok: false, state: 'SUPPRESSED', reason: 'visibility_lost' };
      const settings = webhookInfo?.settings ?? null;
      if (settings === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'config_changed' };
      }
      const binding = webhookBindingFor(settings, row.user_id);
      if (binding === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'binding_missing' };
      }
      if (mode === 'intent') {
        return {
          ok: true,
          snapshot: {
            channel: 'webhook',
            delivery,
            binding,
            body: Buffer.alloc(0),
            headers: {},
          },
        };
      }
      const body = buildWebhookBody({
        deliveryId: delivery.id,
        topic: row.topic,
        kind: row.kind ?? '',
        outcome: row.outcome ?? '',
        occurredAt: new Date(row.occurred_at ?? ''),
        serverId: row.inbox_server_id,
      });
      if (body === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'payload_invalid' };
      }
      const timestamp = Math.floor(Date.now() / 1_000);
      const headers = buildWebhookHeaders({
        secret: binding.secret,
        timestamp,
        deliveryId: delivery.id,
        keyId: binding.keyId,
        body,
      });
      return {
        ok: true,
        snapshot: { channel: 'webhook', delivery, binding, body, headers },
      };
    }

    const relay = emailInfo?.relay ?? null;
    if (relay === null) return { ok: false, state: 'SUPPRESSED', reason: 'config_changed' };
    const to = normalizeMailbox(row.user_email);
    if (to === null) return { ok: false, state: 'SUPPRESSED', reason: 'address_invalid' };

    if (delivery.targetKind === 'NOTIFICATION') {
      if (row.inbox_id === null || row.inbox_live !== true) {
        return {
          ok: false,
          state: row.inbox_id === null ? 'SUPPRESSED' : 'EXPIRED',
          reason: 'detached',
        };
      }
      if (row.event_xid === null || row.email_event_after_floor !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'floor' };
      }
      if (
        row.prefs_email !== true ||
        row.prefs_in_app !== true ||
        row.prefs_version !== delivery.preferenceVersion ||
        row.prefs_start_before !== true ||
        row.prefs_email_before !== true
      ) {
        return { ok: false, state: 'SUPPRESSED', reason: 'preferences_changed' };
      }
      if (row.rule_email !== true || row.rule_in_app !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'rule_missing' };
      }
      if (row.rule_start_before !== true || row.rule_email_before !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'rule_generation' };
      }
      if (row.contact_email_revision === null) {
        return { ok: false, state: 'SUPPRESSED', reason: 'contact_unverified' };
      }
      if (row.contact_email_revision !== userRevision) {
        return { ok: false, state: 'SUPPRESSED', reason: 'contact_revision_mismatch' };
      }
      if (row.contact_live !== true) {
        return { ok: false, state: 'SUPPRESSED', reason: 'contact_expired' };
      }
      if (userRevision !== delivery.contactRevision) {
        return { ok: false, state: 'SUPPRESSED', reason: 'contact_revision_mismatch' };
      }
      if (row.topic !== 'ACCOUNT_SECURITY') {
        const visible = await this.visibleFor(tx, row);
        if (!visible) return { ok: false, state: 'SUPPRESSED', reason: 'visibility_lost' };
      }
      if (mode === 'intent') {
        return {
          ok: true,
          snapshot: {
            channel: 'email',
            delivery,
            to,
            relay,
            message: Buffer.alloc(0),
            verification: null,
          },
        };
      }
      const message = buildNotificationMessage({
        deliveryId: delivery.id,
        from: relay.from,
        to,
        topic: row.topic ?? '',
        outcome: row.outcome ?? '',
        occurredAt: new Date(row.occurred_at ?? Date.now()),
        preferencesUrl: relay.preferencesUrl,
      });
      return {
        ok: true,
        snapshot: { channel: 'email', delivery, to, relay, message, verification: null },
      };
    }

    if (row.challenge_id === null || row.challenge_live !== true) {
      return { ok: false, state: 'SUPPRESSED', reason: 'challenge_closed' };
    }
    if (row.inbox_id !== null) {
      return { ok: false, state: 'SUPPRESSED', reason: 'detached' };
    }
    if (row.challenge_user_id === null || row.challenge_user_id !== row.user_id) {
      return { ok: false, state: 'SUPPRESSED', reason: 'challenge_mismatch' };
    }
    if (row.challenge_expires_live !== true) {
      return { ok: false, state: 'EXPIRED', reason: 'challenge_expired' };
    }
    if (row.challenge_revision !== userRevision || userRevision !== delivery.contactRevision) {
      return { ok: false, state: 'SUPPRESSED', reason: 'contact_revision_mismatch' };
    }
    if (row.challenge_digest_present === true) {
      // A previous attempt already committed a digest; never regenerate or reuse it here.
      return { ok: false, state: 'SUPPRESSED', reason: 'digest_committed' };
    }
    if (mode === 'intent') {
      return {
        ok: true,
        snapshot: {
          channel: 'email',
          delivery,
          to,
          relay,
          message: Buffer.alloc(0),
          // The committed digest and message come from the prepare snapshot, never regenerated here.
          verification: { challengeId: row.challenge_id, digest: '' },
        },
      };
    }
    const code = generateCode();
    const digest = digestCode(this.secret(), row.challenge_id, code);
    const message = buildVerificationMessage({
      deliveryId: delivery.id,
      from: relay.from,
      to,
      code: formatCode(code),
      expiresMinutes: 15,
      preferencesUrl: relay.preferencesUrl,
      now: new Date(),
    });
    return {
      ok: true,
      snapshot: {
        channel: 'email',
        delivery,
        to,
        relay,
        message,
        verification: { challengeId: row.challenge_id, digest },
      },
    };
  }

  private async visibleFor(tx: Tx, row: AssessmentRow): Promise<boolean> {
    if (row.inbox_server_id === null) return false;
    const rows = await tx.execute<{ ok: boolean }>(sql`
      SELECT (
        s.id IS NOT NULL
        AND s.status <> 'CREATING'
        AND (
          ${row.user_role} = 'ADMIN'
          OR s.access_type = 'OPEN'
          OR EXISTS (
            SELECT 1 FROM server_access sa
            WHERE sa.server_id = s.id AND sa.user_id = ${row.user_id} AND sa.status = 'APPROVED'
          )
        )
        AND (
          ${row.topic} NOT IN ('BACKUP_RESTORE','SCHEDULER_OUTCOMES')
          OR ${row.user_role} = 'ADMIN'
        )
      ) AS ok
      FROM servers s WHERE s.id = ${row.inbox_server_id}
    `);
    return rows[0]?.ok === true;
  }

  private secret(): Buffer {
    return verificationPepper(this.configService.get<string>('JWT_SECRET') ?? '');
  }

  private async prepare(claimed: ClaimedDelivery): Promise<Verdict> {
    return this.db.transaction(async (tx) => this.assess(tx, claimed.id));
  }

  private async commitIntent(snapshot: PreparedDelivery): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const verdict = await this.assess(tx, snapshot.delivery.id, 'intent');
      if (!verdict.ok) return false;
      if (verdict.snapshot.channel !== snapshot.channel) return false;
      if (verdict.snapshot.delivery.configRevision !== snapshot.delivery.configRevision)
        return false;
      if (verdict.snapshot.delivery.preferenceVersion !== snapshot.delivery.preferenceVersion) {
        return false;
      }
      if (verdict.snapshot.delivery.contactRevision !== snapshot.delivery.contactRevision) {
        return false;
      }
      if (snapshot.channel === 'webhook') {
        if (verdict.snapshot.channel !== 'webhook') return false;
        const current = verdict.snapshot.binding;
        const expected = snapshot.binding;
        if (
          current.id !== expected.id ||
          current.host !== expected.host ||
          current.path !== expected.path ||
          current.keyId !== expected.keyId
        ) {
          return false;
        }
      } else {
        if (verdict.snapshot.channel !== 'email') return false;
        if (verdict.snapshot.to !== snapshot.to) return false;
        if ((verdict.snapshot.verification === null) !== (snapshot.verification === null))
          return false;
        if (
          verdict.snapshot.verification !== null &&
          snapshot.verification !== null &&
          verdict.snapshot.verification.challengeId !== snapshot.verification.challengeId
        ) {
          return false;
        }
        if (snapshot.verification !== null) {
          const updated = await tx.execute<{ id: string }>(sql`
            UPDATE notification_email_challenges
            SET code_digest = ${snapshot.verification.digest}, digest_committed_at = clock_timestamp()
            WHERE id = ${snapshot.verification.challengeId}
              AND closed_at IS NULL
              AND code_digest IS NULL
              AND expires_at > clock_timestamp()
            RETURNING id
          `);
          if (updated.length === 0) return false;
        }
      }
      const intent = await tx.execute<{ id: string }>(sql`
        UPDATE notification_deliveries
        SET state = 'INTENT', intent_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${snapshot.delivery.id}
          AND owner = ${this.owner}
          AND claim_generation = ${snapshot.delivery.claimGeneration}
          AND state = 'CLAIMED'
          AND lease_expires_at > clock_timestamp()
          AND expires_at > clock_timestamp()
        RETURNING id
      `);
      if (intent.length !== 1) {
        // Roll back the committed challenge digest instead of leaving it live without an INTENT row.
        throw new Error('intent_commit_not_claimed');
      }
      return true;
    });
  }

  private async deliver(snapshot: PreparedDelivery): Promise<DeliveryOutcome> {
    const controller = new AbortController();
    this.abort = controller;
    try {
      if (snapshot.channel === 'webhook') {
        return await this.webhookTransport({
          host: snapshot.binding.host,
          path: snapshot.binding.path,
          allowedIps: snapshot.binding.allowedIps,
          caPem: snapshot.binding.caPem,
          body: snapshot.body,
          headers: snapshot.headers,
          deadlineMs: DEADLINE_MS,
          signal: controller.signal,
        });
      }
      return await this.transport({
        host: snapshot.relay.host,
        port: snapshot.relay.port,
        implicitTls: snapshot.relay.implicitTls,
        allowedIps: snapshot.relay.allowedIps,
        from: snapshot.relay.from,
        to: snapshot.to,
        username: snapshot.relay.username,
        password: snapshot.relay.password,
        caPem: snapshot.relay.caPem,
        message: snapshot.message,
        deadlineMs: DEADLINE_MS,
        signal: controller.signal,
      });
    } finally {
      if (this.abort === controller) this.abort = null;
    }
  }

  private async finalize(
    claimed: ClaimedDelivery,
    snapshot: PreparedDelivery,
    outcome: DeliveryOutcome,
  ): Promise<void> {
    const verification = snapshot.channel === 'email' ? snapshot.verification : null;
    await this.db.transaction(async (tx) => {
      const [clock] = await tx.execute<{ now: string }>(sql`
        SELECT clock_timestamp()::text AS now
      `);
      const nowMs = new Date(clock?.now ?? 0).getTime();
      const retryEligible =
        outcome.status === 'RETRY' &&
        claimed.attemptCount < MAX_ATTEMPTS &&
        nowMs + (RETRY_DELAYS_MS[claimed.attemptCount - 1] ?? RETRY_DELAYS_MS[1] ?? 300_000) <
          claimed.expiresAt.getTime();
      if (outcome.status === 'DELIVERED') {
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'DELIVERED', safe_reason = NULL, finished_at = clock_timestamp(),
              owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
          WHERE id = ${claimed.id} AND owner = ${this.owner}
            AND claim_generation = ${claimed.claimGeneration} AND state = 'INTENT'
        `);
        return;
      }
      if (retryEligible) {
        const delay =
          (RETRY_DELAYS_MS[claimed.attemptCount - 1] ?? 300_000) * (1 + Math.random() * 0.2);
        await tx.execute(sql`
          UPDATE notification_deliveries
          SET state = 'RETRY_WAIT', safe_reason = ${outcome.reason}, intent_at = NULL,
              ready_at = clock_timestamp() + interval '${sql.raw(String(Math.ceil(delay / 1000)))} seconds',
              owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
          WHERE id = ${claimed.id} AND owner = ${this.owner}
            AND claim_generation = ${claimed.claimGeneration} AND state = 'INTENT'
        `);
        if (verification !== null) {
          // Provably not accepted: the next attempt generates a fresh code instead of reusing this one.
          await tx.execute(sql`
            UPDATE notification_email_challenges
            SET code_digest = NULL, digest_committed_at = NULL
            WHERE id = ${verification.challengeId} AND closed_at IS NULL
          `);
        }
        return;
      }
      const state = outcome.status === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED';
      const reason: string = outcome.reason;
      await tx.execute(sql`
        UPDATE notification_deliveries
        SET state = ${state}, safe_reason = ${reason}, finished_at = clock_timestamp(),
            owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
        WHERE id = ${claimed.id} AND owner = ${this.owner}
          AND claim_generation = ${claimed.claimGeneration} AND state = 'INTENT'
      `);
      if (state === 'FAILED' && verification !== null) {
        await tx.execute(sql`
          UPDATE notification_email_challenges
          SET closed_at = clock_timestamp()
          WHERE id = ${verification.challengeId} AND closed_at IS NULL
        `);
      }
    });
  }

  private async settleWithoutSend(
    claimed: ClaimedDelivery,
    state: 'SUPPRESSED' | 'EXPIRED',
    reason: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE notification_deliveries
        SET state = ${state}, safe_reason = ${reason}, finished_at = clock_timestamp(),
            owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
        WHERE id = ${claimed.id} AND owner = ${this.owner}
          AND claim_generation = ${claimed.claimGeneration} AND state = 'CLAIMED'
      `);
      await this.releaseSlot(tx, claimed.slotGeneration);
    });
  }

  private async acquireMaintenanceLease(tx: Tx, force: boolean): Promise<number | null> {
    if (force) return 0;
    const [control] = await tx
      .select()
      .from(notificationControl)
      .where(eq(notificationControl.id, 'singleton'))
      .for('update');
    if (control === undefined) return null;
    const [clock] = await tx.execute<{ now: string }>(sql`
      SELECT clock_timestamp()::text AS now
    `);
    const now = new Date(clock?.now ?? 0).getTime();
    const otherLive =
      control.deliveryOwner !== null &&
      control.deliveryOwner !== this.owner &&
      control.deliveryLeaseExpiresAt !== null &&
      control.deliveryLeaseExpiresAt.getTime() > now;
    if (otherLive) return null;
    const generation =
      control.deliveryOwner === this.owner
        ? control.deliveryGeneration
        : control.deliveryGeneration + 1;
    await tx
      .update(notificationControl)
      .set({
        deliveryOwner: this.owner,
        deliveryGeneration: generation,
        deliveryLeaseExpiresAt: sql`clock_timestamp() + interval '${sql.raw(String(CLAIM_LEASE_SECONDS))} seconds'`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(notificationControl.id, 'singleton'));
    return generation;
  }

  /** Bounded reaper: expired claims, ambiguous intents, expired queues and detached work. */
  async reaperPass(force = false): Promise<void> {
    if (!force && !this.anyEffective()) return;
    const emailRevision = this.emailEffective()?.relay.revision ?? null;
    const webhookRevision = this.webhookEffective()?.settings.revision ?? null;
    await this.db.transaction(async (tx) => {
      const leaseGeneration = await this.acquireMaintenanceLease(tx, force);
      if (leaseGeneration === null) return;
      let remaining = 1000;
      const consume = (result: { count?: number }): void => {
        remaining -= result.count ?? 0;
      };
      const limit = (): number => Math.min(200, remaining);
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'QUEUED', owner = NULL, lease_expires_at = NULL, ready_at = clock_timestamp(),
                safe_reason = 'lease_expired', updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state = 'CLAIMED' AND lease_expires_at <= clock_timestamp()
                AND attempt_count < 3 AND expires_at > clock_timestamp()
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'EXPIRED', safe_reason = 'lease_expired', finished_at = clock_timestamp(),
                owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state = 'CLAIMED' AND lease_expires_at <= clock_timestamp()
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'UNKNOWN',
                safe_reason = CASE
                  WHEN channel = 'email' AND ${emailRevision}::text IS NOT NULL
                    AND config_revision <> ${emailRevision}::text
                    THEN 'config_revision_changed'
                  WHEN channel = 'webhook' AND ${webhookRevision}::text IS NOT NULL
                    AND config_revision <> ${webhookRevision}::text
                    THEN 'config_revision_changed'
                  ELSE 'lease_expired' END,
                finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
                updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state = 'INTENT' AND (
                lease_expires_at <= clock_timestamp()
                OR (channel = 'email' AND ${emailRevision}::text IS NOT NULL
                  AND config_revision <> ${emailRevision}::text)
                OR (channel = 'webhook' AND ${webhookRevision}::text IS NOT NULL
                  AND config_revision <> ${webhookRevision}::text)
              )
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'EXPIRED', safe_reason = 'expired', finished_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state IN ('QUEUED','RETRY_WAIT') AND expires_at <= clock_timestamp()
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'SUPPRESSED', safe_reason = 'detached', finished_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state IN ('QUEUED','RETRY_WAIT')
                AND ((target_kind = 'NOTIFICATION' AND inbox_id IS NULL)
                  OR (target_kind = 'VERIFICATION' AND challenge_id IS NULL))
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0 && (emailRevision !== null || webhookRevision !== null)) {
        consume(
          await tx.execute(sql`
            UPDATE notification_deliveries
            SET state = 'SUPPRESSED', safe_reason = 'config_changed',
                finished_at = clock_timestamp(), owner = NULL, lease_expires_at = NULL,
                updated_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state IN ('QUEUED','RETRY_WAIT','CLAIMED')
                AND (
                  (channel = 'email' AND ${emailRevision}::text IS NOT NULL
                    AND config_revision <> ${emailRevision}::text)
                  OR (channel = 'webhook' AND ${webhookRevision}::text IS NOT NULL
                    AND config_revision <> ${webhookRevision}::text)
                )
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            UPDATE notification_email_challenges
            SET closed_at = clock_timestamp()
            WHERE id IN (
              SELECT id FROM notification_email_challenges
              WHERE closed_at IS NULL AND expires_at <= clock_timestamp()
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (!force && leaseGeneration > 0) await this.releaseSlot(tx, leaseGeneration);
    });
  }

  /** Bounded retention cleanup: delivery evidence 14 days, challenges 24 h after expiry, buckets, contacts. */
  async cleanupPass(force = false): Promise<void> {
    if (!force && !this.anyEffective()) return;
    await this.db.transaction(async (tx) => {
      const leaseGeneration = await this.acquireMaintenanceLease(tx, force);
      if (leaseGeneration === null) return;
      let remaining = 1000;
      const consume = (result: { count?: number }): void => {
        remaining -= result.count ?? 0;
      };
      const limit = (): number => Math.min(200, remaining);
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            DELETE FROM notification_deliveries
            WHERE id IN (
              SELECT id FROM notification_deliveries
              WHERE state NOT IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT')
                AND created_at < clock_timestamp() - interval '${sql.raw(String(Math.floor(EVIDENCE_TTL_MS / 1000)))} seconds'
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            DELETE FROM notification_email_challenges
            WHERE id IN (
              SELECT id FROM notification_email_challenges
              WHERE closed_at IS NOT NULL
                AND expires_at < clock_timestamp() - interval '${sql.raw(String(Math.floor(CHALLENGE_RETENTION_MS / 1000)))} seconds'
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            DELETE FROM notification_rate_buckets
            WHERE bucket_key IN (
              SELECT bucket_key FROM notification_rate_buckets
              WHERE expires_at < clock_timestamp() - interval '${sql.raw(String(Math.floor(BUCKET_RETENTION_MS / 1000)))} seconds'
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (remaining > 0) {
        consume(
          await tx.execute(sql`
            DELETE FROM notification_email_contacts
            WHERE user_id IN (
              SELECT user_id FROM notification_email_contacts
              WHERE expires_at < clock_timestamp() - interval '${sql.raw(String(Math.floor(CHALLENGE_RETENTION_MS / 1000)))} seconds'
              LIMIT ${limit()}
            )
          `),
        );
      }
      if (!force && leaseGeneration > 0) await this.releaseSlot(tx, leaseGeneration);
    });
  }
}

export const generateCode = (): string => {
  const bytes = crypto.randomBytes(12);
  let code = '';
  for (let index = 0; index < 12; index += 1) {
    const byte = bytes[index] ?? 0;
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? 'A';
  }
  return code;
};

export const formatCode = (code: string): string =>
  `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;

export const normalizeCode = (value: string): string =>
  value.toUpperCase().replace(/[^A-Z0-9]/gu, '');

export const verificationPepper = (jwtSecret: string): Buffer =>
  crypto.createHmac('sha256', jwtSecret).update('notification-email-verification:v1').digest();

export const digestCode = (pepper: Buffer, challengeId: string, code: string): string =>
  crypto
    .createHmac('sha256', pepper)
    .update(`challenge:${challengeId}:${normalizeCode(code)}`)
    .digest('hex');

export const notificationConstants = {
  CLAIM_LEASE_SECONDS,
  DEADLINE_MS,
  VERIFICATION_TTL_MS,
  CONTACT_TTL_MS,
  PENDING_LIFETIME_MS,
  RETRY_DELAYS_MS,
  MAX_ATTEMPTS,
  EVIDENCE_TTL_MS,
};
