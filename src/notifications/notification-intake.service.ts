import crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  notificationControl,
  notificationDedupe,
  notificationInbox,
  notificationPreferences,
  notificationRules,
  schedulerRuns,
  serverAccess,
  servers,
  users,
} from 'src/db/schema';
import { readNotificationsConfig } from './notification-config';
import { NotificationDeliveryService } from './notification-delivery.service';
import { mapSystemEvent } from './notification-taxonomy';

const IDLE_MS = 5_000;
const ACTIVE_MS = 2_000;
const INBOX_TTL_MS = 30 * 24 * 60 * 60_000;

interface SourceRow extends Record<string, unknown> {
  id: string;
  seq: number;
  xid: string;
  occurred_at: string;
  type: string;
  target_type: string;
  target_id: string | null;
  payload: import('src/db/schema').EventMetadata;
}

@Injectable()
export class NotificationIntakeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NotificationIntakeService.name);
  private readonly owner = crypto.randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private running = false;
  private cleanupNext = 0;
  private emailEnabled = false;
  private webhookEnabled = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly delivery: NotificationDeliveryService,
  ) {}

  onApplicationBootstrap(): void {
    const config = readNotificationsConfig(this.configService);
    if (!config.enabled) return;
    this.emailEnabled = config.email;
    this.webhookEnabled = config.webhook;
    this.schedule(0);
  }

  onModuleDestroy(): void {
    this.stopping = true;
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
      const worked = await this.intake();
      if (Date.now() >= this.cleanupNext) {
        this.cleanupNext = Date.now() + 3_600_000;
        await this.cleanup();
      }
      delay = worked ? ACTIVE_MS : IDLE_MS;
    } catch {
      delay = IDLE_MS;
      this.logger.warn('notification intake failed; will retry');
    } finally {
      this.running = false;
      this.schedule(delay);
    }
  }

  async runOnce(): Promise<boolean> {
    return this.intake();
  }

  private async intake(): Promise<boolean> {
    const config = readNotificationsConfig(this.configService);
    this.emailEnabled = config.email;
    this.webhookEnabled = config.webhook;
    const emailRevision = config.email ? (config.smtp?.revision ?? null) : null;
    const webhookRevision = config.webhook ? (config.webhookConfig?.revision ?? null) : null;
    return this.db.transaction(async (tx) => {
      const [control] = await tx
        .select()
        .from(notificationControl)
        .where(eq(notificationControl.id, 'singleton'))
        .for('update');
      if (control === undefined) return false;
      const [clock] = await tx.execute<{ floor: string; now: string }>(sql`
        SELECT pg_current_xact_id()::text AS floor, clock_timestamp()::text AS now
      `);
      const activationXid = control.activationXid ?? clock?.floor ?? null;
      const emailFloorStale =
        emailRevision !== null &&
        (control.emailActivationXid === null || control.emailActivationRevision !== emailRevision);
      const webhookFloorStale =
        webhookRevision !== null &&
        (control.webhookActivationXid === null ||
          control.webhookActivationRevision !== webhookRevision);
      const leaseLive =
        control.leaseExpiresAt !== null &&
        new Date(clock?.now ?? 0).getTime() <= control.leaseExpiresAt.getTime();
      const sameOwner = control.leaderOwner === this.owner && leaseLive;
      if (leaseLive && control.leaderOwner !== null && !sameOwner) return false;
      await tx
        .update(notificationControl)
        .set({
          leaderOwner: this.owner,
          leaderGeneration: sameOwner ? control.leaderGeneration : control.leaderGeneration + 1,
          leaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
          activationXid: control.activationXid ?? sql`${activationXid}::xid8`,
          emailActivationXid:
            emailRevision === null
              ? control.emailActivationXid
              : emailFloorStale
                ? sql`${clock?.floor ?? '0'}::xid8`
                : control.emailActivationXid,
          emailActivationRevision: emailRevision ?? control.emailActivationRevision,
          webhookActivationXid:
            webhookRevision === null
              ? control.webhookActivationXid
              : webhookFloorStale
                ? sql`${clock?.floor ?? '0'}::xid8`
                : control.webhookActivationXid,
          webhookActivationRevision: webhookRevision ?? control.webhookActivationRevision,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(notificationControl.id, 'singleton'));

      const cursorXid = control.sourceXid;
      const cursorSeq = control.sourceSeq;
      const rows = await tx.execute<SourceRow>(sql`
        SELECT id, seq, notification_xid::text AS xid, occurred_at, type, target_type, target_id, payload
        FROM system_events
        WHERE notification_xid IS NOT NULL
          AND notification_xid < pg_snapshot_xmin(pg_current_snapshot())
          AND (${activationXid === null} OR notification_xid >= ${activationXid ?? '0'}::xid8)
          AND (${cursorXid === null} OR notification_xid > ${cursorXid ?? '0'}::xid8
            OR (notification_xid = ${cursorXid ?? '0'}::xid8 AND seq > ${cursorSeq}))
          AND occurred_at > clock_timestamp() - interval '1 hour'
        ORDER BY notification_xid, seq
        LIMIT 16
      `);
      if (rows.length === 0) return false;
      let pairCount = 0;
      let last: SourceRow | null = null;
      for (const row of rows) {
        const mapped = mapSystemEvent({
          id: row.id,
          seq: row.seq,
          occurredAt: new Date(row.occurred_at),
          type: row.type,
          targetType: row.target_type,
          targetId: row.target_id,
          payload: row.payload,
        });
        if (mapped === null) {
          last = row;
          continue;
        }
        let serverId = mapped.serverId;
        if (mapped.topic === 'SCHEDULER_OUTCOMES') {
          const [run] = await tx
            .select({ serverId: schedulerRuns.serverId, state: schedulerRuns.state })
            .from(schedulerRuns)
            .where(eq(schedulerRuns.id, row.target_id ?? ''))
            .limit(1);
          if (run === undefined || run.state !== mapped.outcome) {
            last = row;
            continue;
          }
          serverId = run.serverId;
        }
        const recipients = await this.recipients(
          tx,
          mapped.topic,
          serverId,
          mapped.userId,
          row.xid,
        );
        if (pairCount + recipients.length > 64) break;
        for (const userId of recipients) {
          pairCount += 1;
          const dedupeKey = `event:${row.id}:${userId}`;
          const [dedupe] = await tx
            .insert(notificationDedupe)
            .values({ dedupeKey, expiresAt: new Date(mapped.occurredAt.getTime() + 3_600_000) })
            .onConflictDoNothing()
            .returning({ key: notificationDedupe.dedupeKey });
          if (dedupe === undefined) continue;
          const insertedInbox = await tx
            .insert(notificationInbox)
            .values({
              userId,
              serverId,
              sourceEventId: row.id,
              topic: mapped.topic,
              kind: mapped.kind,
              outcome: mapped.outcome,
              occurredAt: mapped.occurredAt,
              coalesceKey: mapped.coalesceKey,
              coalesceUntil: mapped.coalesceUntil,
              expiresAt: new Date(mapped.occurredAt.getTime() + INBOX_TTL_MS),
            })
            .onConflictDoNothing()
            .returning({ id: notificationInbox.id });
          const inboxId = insertedInbox[0]?.id;
          if (inboxId !== undefined && (this.emailEnabled || this.webhookEnabled)) {
            await this.delivery.enqueueForInbox(tx, {
              inboxId,
              userId,
              topic: mapped.topic,
              serverId,
              occurredAt: mapped.occurredAt,
              eventXid: row.xid,
            });
          }
        }
        last = row;
      }
      if (last !== null) {
        await tx
          .update(notificationControl)
          .set({
            sourceXid: sql`${last.xid}::xid8`,
            sourceSeq: last.seq,
            lastPollAt: new Date(),
          })
          .where(eq(notificationControl.id, 'singleton'));
      }
      return true;
    });
  }

  private async cleanup(): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [control] = await tx
        .select()
        .from(notificationControl)
        .where(eq(notificationControl.id, 'singleton'))
        .for('update');
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      if (
        control?.leaderOwner !== this.owner ||
        control.leaseExpiresAt === null ||
        control.leaseExpiresAt.getTime() <= new Date(clock?.now ?? 0).getTime()
      ) {
        return;
      }
      await tx.execute(sql`
        DELETE FROM notification_inbox WHERE id IN (
          SELECT id FROM notification_inbox WHERE expires_at < clock_timestamp() LIMIT 200
        )
      `);
      await tx.execute(sql`
        DELETE FROM notification_dedupe WHERE dedupe_key IN (
          SELECT dedupe_key FROM notification_dedupe WHERE expires_at < clock_timestamp() LIMIT 200
        )
      `);
    });
  }

  private async recipients(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    topic: string,
    serverId: string | null,
    directUserId: string | null,
    eventXid: string,
  ): Promise<string[]> {
    if (topic === 'ACCOUNT_SECURITY') {
      if (directUserId === null) return [];
      const [user] = await tx
        .select({ id: users.id })
        .from(users)
        .innerJoin(notificationPreferences, eq(notificationPreferences.userId, users.id))
        .innerJoin(
          notificationRules,
          and(
            eq(notificationRules.userId, users.id),
            eq(notificationRules.topic, topic),
            eq(notificationRules.scopeKey, 'self'),
            eq(notificationRules.inApp, true),
          ),
        )
        .where(
          and(
            eq(users.id, directUserId),
            eq(users.status, 'ACTIVE'),
            eq(users.mustChangePassword, false),
            eq(notificationPreferences.inAppEnabled, true),
            sql`${notificationRules.startXid} < ${eventXid}::xid8`,
            sql`${notificationPreferences.startXid} < ${eventXid}::xid8`,
          ),
        )
        .limit(1);
      return user === undefined ? [] : [user.id];
    }
    if (serverId === null) return [];
    const rules = await tx
      .select({ userId: notificationRules.userId, role: users.role })
      .from(notificationRules)
      .innerJoin(users, eq(users.id, notificationRules.userId))
      .innerJoin(
        notificationPreferences,
        and(
          eq(notificationPreferences.userId, notificationRules.userId),
          eq(notificationPreferences.inAppEnabled, true),
        ),
      )
      .where(
        and(
          eq(notificationRules.topic, topic),
          eq(notificationRules.serverId, serverId),
          eq(notificationRules.inApp, true),
          eq(users.status, 'ACTIVE'),
          sql`${notificationRules.startXid} < ${eventXid}::xid8`,
          sql`${notificationPreferences.startXid} < ${eventXid}::xid8`,
          eq(users.mustChangePassword, false),
        ),
      )
      .limit(32);
    const [server] = await tx
      .select({ id: servers.id, status: servers.status, accessType: servers.accessType })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (server === undefined || server.status === 'CREATING') return [];
    const approved = await tx
      .select({ userId: serverAccess.userId })
      .from(serverAccess)
      .where(
        and(
          eq(serverAccess.serverId, serverId),
          eq(serverAccess.status, 'APPROVED'),
          inArray(
            serverAccess.userId,
            rules.map((rule) => rule.userId),
          ),
        ),
      );
    const approvedSet = new Set(approved.map((row) => row.userId));
    const adminOnly = topic === 'BACKUP_RESTORE' || topic === 'SCHEDULER_OUTCOMES';
    return rules
      .filter(
        (rule) =>
          (!adminOnly || rule.role === 'ADMIN') &&
          (rule.role === 'ADMIN' || server.accessType === 'OPEN' || approvedSet.has(rule.userId)),
      )
      .map((rule) => rule.userId);
  }
}
