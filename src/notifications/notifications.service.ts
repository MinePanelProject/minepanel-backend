import crypto from 'node:crypto';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, userActor } from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  notificationEmailContacts,
  notificationInbox,
  notificationPreferences,
  notificationRules,
  serverAccess,
  servers,
  users,
} from 'src/db/schema';
import type { PutPreferencesDto } from './dto/notifications.dto';
import { normalizeMailbox } from './email-address';
import { readNotificationsConfig, webhookBindingFor } from './notification-config';
import {
  digestCode,
  NotificationDeliveryService,
  normalizeCode,
  verificationPepper,
} from './notification-delivery.service';

export interface NotificationPrincipal {
  id: string;
  role: string;
}

const CURSOR_TTL_MS = 15 * 60_000;

interface Cursor {
  userId: string;
  unread: boolean;
  createdAt: string;
  id: string;
  exp: number;
}

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly audit: AuditService,
    private readonly delivery: NotificationDeliveryService,
  ) {}

  private emailEffective(): boolean {
    return readNotificationsConfig(this.configService).email;
  }

  private async freshUser(principal: NotificationPrincipal) {
    const [row] = await this.db
      .select({
        id: users.id,
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
        email: users.email,
        emailRevision: users.emailRevision,
      })
      .from(users)
      .where(eq(users.id, principal.id))
      .limit(1);
    if (
      row === undefined ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword ||
      row.role !== principal.role
    ) {
      throw new NotFoundException();
    }
    return row;
  }

  private secret(): Buffer {
    const secret = this.configService.get<string>('JWT_SECRET') ?? '';
    return crypto.createHmac('sha256', secret).update('notifications-cursor:v1').digest();
  }

  private encodeCursor(cursor: Cursor): string {
    const body = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    const mac = crypto.createHmac('sha256', this.secret()).update(`v1:${body}`).digest('base64url');
    return `${body}.${mac}`;
  }

  private decodeCursor(raw: string, userId: string, unread: boolean): Cursor {
    const [body, mac] = raw.split('.');
    if (body === undefined || mac === undefined) throw new BadRequestException();
    const expected = crypto
      .createHmac('sha256', this.secret())
      .update(`v1:${body}`)
      .digest('base64url');
    if (
      mac.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))
    ) {
      throw new BadRequestException();
    }
    // SAFETY: The HMAC above authenticates this JSON as encodeCursor output.
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Cursor;
    if (parsed.userId !== userId || parsed.unread !== unread || parsed.exp < Date.now()) {
      throw new BadRequestException();
    }
    return parsed;
  }

  private async visibleCondition(user: { id: string; role: string }) {
    if (user.role === 'ADMIN') return sql`TRUE`;
    return sql`(${notificationInbox.serverId} IS NULL OR EXISTS (
      SELECT 1 FROM ${servers}
      LEFT JOIN ${serverAccess} ON ${serverAccess.serverId} = ${servers.id}
        AND ${serverAccess.userId} = ${user.id} AND ${serverAccess.status} = 'APPROVED'
      WHERE ${servers.id} = ${notificationInbox.serverId}
        AND ${servers.status} <> 'CREATING'
        AND (${servers.accessType} = 'OPEN' OR ${serverAccess.userId} IS NOT NULL)
    ))`;
  }

  async list(
    principal: NotificationPrincipal,
    query: { limit?: number; cursor?: string; unread?: string },
  ): Promise<{ items: unknown[]; nextCursor: string | null }> {
    const user = await this.freshUser(principal);
    const limit = query.limit === undefined ? 25 : query.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new BadRequestException();
    const unread = query.unread === 'true';
    const conditions = [
      eq(notificationInbox.userId, user.id),
      gt(notificationInbox.expiresAt, new Date()),
      await this.visibleCondition(user),
    ];
    if (unread) conditions.push(isNull(notificationInbox.readAt));
    if (user.role !== 'ADMIN') {
      conditions.push(
        sql`${notificationInbox.topic} NOT IN ('BACKUP_RESTORE','SCHEDULER_OUTCOMES')`,
      );
    }
    if (query.cursor !== undefined) {
      const cursor = this.decodeCursor(query.cursor, user.id, unread);
      const keyset = or(
        lt(notificationInbox.createdAt, new Date(cursor.createdAt)),
        and(
          eq(notificationInbox.createdAt, new Date(cursor.createdAt)),
          lt(notificationInbox.id, cursor.id),
        ),
      );
      if (keyset !== undefined) conditions.push(keyset);
    }
    const rows = await this.db
      .select()
      .from(notificationInbox)
      .where(and(...conditions))
      .orderBy(desc(notificationInbox.createdAt), desc(notificationInbox.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.id,
        topic: row.topic,
        kind: row.kind,
        outcome: row.outcome,
        occurredAt: row.occurredAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        readAt: row.readAt?.toISOString() ?? null,
        serverId: row.serverId,
      })),
      nextCursor:
        rows.length > limit && last !== undefined
          ? this.encodeCursor({
              userId: user.id,
              unread,
              createdAt: last.createdAt.toISOString(),
              id: last.id,
              exp: Date.now() + CURSOR_TTL_MS,
            })
          : null,
    };
  }

  async unreadCount(principal: NotificationPrincipal): Promise<{ unread: number }> {
    const user = await this.freshUser(principal);
    const [row] = await this.db
      .select({ value: sql<number>`count(*)` })
      .from(notificationInbox)
      .where(
        and(
          eq(notificationInbox.userId, user.id),
          gt(notificationInbox.expiresAt, new Date()),
          isNull(notificationInbox.readAt),
          user.role === 'ADMIN'
            ? sql`TRUE`
            : sql`${notificationInbox.topic} NOT IN ('BACKUP_RESTORE','SCHEDULER_OUTCOMES')`,
          await this.visibleCondition(user),
        ),
      );
    return { unread: Number(row?.value ?? 0) };
  }

  async markRead(principal: NotificationPrincipal, id: string): Promise<void> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) {
      throw new NotFoundException();
    }
    const user = await this.freshUser(principal);
    const updated = await this.db
      .update(notificationInbox)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationInbox.id, id),
          eq(notificationInbox.userId, user.id),
          gt(notificationInbox.expiresAt, new Date()),
          isNull(notificationInbox.readAt),
          user.role === 'ADMIN'
            ? sql`TRUE`
            : sql`${notificationInbox.topic} NOT IN ('BACKUP_RESTORE','SCHEDULER_OUTCOMES')`,
          await this.visibleCondition(user),
        ),
      )
      .returning({ id: notificationInbox.id });
    if (updated.length === 0) {
      const [existing] = await this.db
        .select({ id: notificationInbox.id })
        .from(notificationInbox)
        .where(
          and(
            eq(notificationInbox.id, id),
            eq(notificationInbox.userId, user.id),
            gt(notificationInbox.expiresAt, new Date()),
            await this.visibleCondition(user),
          ),
        )
        .limit(1);
      if (existing === undefined) throw new NotFoundException();
    }
  }

  async markAll(principal: NotificationPrincipal): Promise<void> {
    const user = await this.freshUser(principal);
    await this.db
      .update(notificationInbox)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationInbox.userId, user.id),
          gt(notificationInbox.expiresAt, new Date()),
          isNull(notificationInbox.readAt),
          await this.visibleCondition(user),
          user.role === 'ADMIN'
            ? sql`TRUE`
            : sql`${notificationInbox.topic} NOT IN ('BACKUP_RESTORE','SCHEDULER_OUTCOMES')`,
        ),
      );
  }

  async preferences(principal: NotificationPrincipal): Promise<{
    version: number;
    inAppEnabled: boolean;
    emailEnabled: boolean;
    webhookEnabled: boolean;
    emailReadiness: 'unverified' | 'verified' | 'unavailable';
    webhookReadiness: 'ready' | 'unavailable';
    rules: Array<{
      topic: string;
      serverId: string | null;
      inApp: boolean;
      email: boolean;
      webhook: boolean;
    }>;
  }> {
    const user = await this.freshUser(principal);
    const config = readNotificationsConfig(this.configService);
    const emailOn = config.email;
    const webhookOn = config.webhook;
    const webhookBinding = webhookOn ? webhookBindingFor(config.webhookConfig, user.id) : null;
    const [prefs] = await this.db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.userId, user.id))
      .limit(1);
    const allRules = await this.db
      .select({
        topic: notificationRules.topic,
        serverId: notificationRules.serverId,
        inApp: notificationRules.inApp,
        email: notificationRules.email,
        webhook: notificationRules.webhook,
      })
      .from(notificationRules)
      .where(eq(notificationRules.userId, user.id));
    let emailReadiness: 'unverified' | 'verified' | 'unavailable' = 'unavailable';
    if (emailOn) {
      emailReadiness = 'unverified';
      const [contact] = await this.db
        .select({ emailRevision: notificationEmailContacts.emailRevision })
        .from(notificationEmailContacts)
        .where(
          and(
            eq(notificationEmailContacts.userId, user.id),
            eq(notificationEmailContacts.emailRevision, user.emailRevision),
            gt(notificationEmailContacts.expiresAt, new Date()),
          ),
        )
        .limit(1);
      if (contact !== undefined) emailReadiness = 'verified';
    }
    const rules: Array<{
      topic: string;
      serverId: string | null;
      inApp: boolean;
      email: boolean;
      webhook: boolean;
    }> = [];
    for (const rule of allRules) {
      if (
        (rule.topic === 'BACKUP_RESTORE' || rule.topic === 'SCHEDULER_OUTCOMES') &&
        user.role !== 'ADMIN'
      ) {
        continue;
      }
      const entry = {
        ...rule,
        email: emailOn && rule.email,
        webhook: webhookOn && rule.topic !== 'ACCOUNT_SECURITY' && rule.webhook,
      };
      if (rule.serverId === null || user.role === 'ADMIN') {
        rules.push(entry);
        continue;
      }
      const [visible] = await this.db
        .select({ id: servers.id })
        .from(servers)
        .where(
          and(
            eq(servers.id, rule.serverId),
            sql`((${servers.accessType} = 'OPEN') OR EXISTS (SELECT 1 FROM ${serverAccess} WHERE ${serverAccess.serverId} = ${servers.id} AND ${serverAccess.userId} = ${user.id} AND ${serverAccess.status} = 'APPROVED'))`,
          ),
        )
        .limit(1);
      if (visible !== undefined) rules.push(entry);
    }
    return {
      version: prefs?.version ?? 0,
      inAppEnabled: prefs?.inAppEnabled ?? false,
      emailEnabled: emailOn && (prefs?.emailEnabled ?? false),
      webhookEnabled: webhookOn && (prefs?.webhookEnabled ?? false),
      emailReadiness,
      webhookReadiness: webhookBinding === null ? 'unavailable' : 'ready',
      rules,
    };
  }

  async putPreferences(
    principal: NotificationPrincipal,
    ifMatch: string | undefined,
    dto: PutPreferencesDto,
  ): Promise<{ version: number }> {
    const user = await this.freshUser(principal);
    if (ifMatch === undefined) throw new HttpException('Precondition Required', 428);
    if (!dto.inAppEnabled && dto.rules.some((rule) => rule.inApp)) {
      throw new BadRequestException();
    }
    const config = readNotificationsConfig(this.configService);
    const emailOn = config.email;
    const emailEnabled = dto.emailEnabled ?? false;
    const wantsEmail = emailEnabled || dto.rules.some((rule) => rule.email === true);
    if (wantsEmail && !emailOn) throw new BadRequestException();
    if (emailEnabled && !dto.inAppEnabled) throw new BadRequestException();
    if (dto.rules.some((rule) => rule.email === true && (!dto.inAppEnabled || !rule.inApp))) {
      throw new BadRequestException();
    }
    const webhookOn = config.webhook;
    const webhookEnabled = dto.webhookEnabled ?? false;
    const wantsWebhook = webhookEnabled || dto.rules.some((rule) => rule.webhook === true);
    if (wantsWebhook && !webhookOn) throw new BadRequestException();
    if (wantsWebhook && webhookBindingFor(config.webhookConfig, user.id) === null) {
      throw new BadRequestException();
    }
    if (webhookEnabled && !dto.inAppEnabled) throw new BadRequestException();
    if (
      dto.rules.some(
        (rule) =>
          rule.webhook === true &&
          (!dto.inAppEnabled || !rule.inApp || rule.topic === 'ACCOUNT_SECURITY'),
      )
    ) {
      throw new BadRequestException();
    }
    const seen = new Set<string>();
    const serversSeen = new Set<string>();
    for (const rule of dto.rules) {
      const scope = rule.topic === 'ACCOUNT_SECURITY' ? 'self' : `server:${rule.serverId ?? ''}`;
      if (seen.has(`${rule.topic}:${scope}`)) throw new BadRequestException();
      seen.add(`${rule.topic}:${scope}`);
      if (
        (rule.topic === 'BACKUP_RESTORE' || rule.topic === 'SCHEDULER_OUTCOMES') &&
        user.role !== 'ADMIN'
      ) {
        throw new BadRequestException();
      }
      if (rule.topic === 'ACCOUNT_SECURITY') {
        if (rule.serverId !== undefined) throw new BadRequestException();
        continue;
      }
      if (rule.serverId === undefined) throw new BadRequestException();
      serversSeen.add(rule.serverId);
    }
    if (serversSeen.size > 4) throw new UnprocessableEntityException();

    return this.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update');
      const [prefs] = await tx
        .select()
        .from(notificationPreferences)
        .where(eq(notificationPreferences.userId, user.id))
        .for('update');
      const current = prefs?.version ?? 0;
      if (ifMatch !== `"${current}"`) throw new PreconditionFailedException();
      for (const rule of dto.rules) {
        if (rule.serverId === undefined) continue;
        const [visible] = await tx
          .select({ id: servers.id })
          .from(servers)
          .where(
            and(
              eq(servers.id, rule.serverId),
              sql`(EXISTS (SELECT 1 FROM ${serverAccess} WHERE ${serverAccess.serverId} = ${servers.id} AND ${serverAccess.userId} = ${user.id} AND ${serverAccess.status} = 'APPROVED')
                OR ${servers.accessType} = 'OPEN' OR ${user.role} = 'ADMIN')`,
            ),
          )
          .limit(1);
        if (visible === undefined) throw new BadRequestException();
      }
      const [updated] = await tx
        .insert(notificationPreferences)
        .values({
          userId: user.id,
          version: current + 1,
          inAppEnabled: dto.inAppEnabled,
          emailEnabled,
          webhookEnabled,
        })
        .onConflictDoUpdate({
          target: notificationPreferences.userId,
          set: {
            version: current + 1,
            inAppEnabled: dto.inAppEnabled,
            emailEnabled,
            webhookEnabled,
            startXid: sql`pg_current_xact_id()`,
            emailStartXid: sql`pg_current_xact_id()`,
            webhookStartXid: sql`pg_current_xact_id()`,
          },
        })
        .returning();
      await tx.delete(notificationRules).where(eq(notificationRules.userId, user.id));
      if (dto.rules.length > 0) {
        await tx.insert(notificationRules).values(
          dto.rules.map((rule) => ({
            userId: user.id,
            topic: rule.topic,
            scopeKey: rule.topic === 'ACCOUNT_SECURITY' ? 'self' : `server:${rule.serverId ?? ''}`,
            serverId: rule.serverId ?? null,
            inApp: rule.inApp,
            email: rule.email ?? false,
            webhook: rule.webhook ?? false,
          })),
        );
      }
      await this.audit.record(
        {
          actor: userActor(user.id),
          action: AUDIT_ACTIONS.notificationPreferencesChanged,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: user.id,
          metadata: {
            version: updated?.version ?? current + 1,
            rules: dto.rules.length,
            emailEnabled,
            webhookEnabled,
          },
        },
        tx,
      );
      return { version: updated?.version ?? current + 1 };
    });
  }

  async unsubscribe(principal: NotificationPrincipal, channel: string): Promise<void> {
    const user = await this.freshUser(principal);
    if (!['inApp', 'email', 'webhook', 'all'].includes(channel)) throw new BadRequestException();
    await this.db.transaction(async (tx) => {
      if (channel === 'inApp' || channel === 'all') {
        await tx
          .insert(notificationPreferences)
          .values({
            userId: user.id,
            inAppEnabled: false,
            emailEnabled: false,
            webhookEnabled: false,
          })
          .onConflictDoUpdate({
            target: notificationPreferences.userId,
            set: {
              inAppEnabled: false,
              emailEnabled: false,
              webhookEnabled: false,
              version: sql`${notificationPreferences.version} + 1`,
              startXid: sql`pg_current_xact_id()`,
              emailStartXid: sql`pg_current_xact_id()`,
              webhookStartXid: sql`pg_current_xact_id()`,
            },
          });
        await tx.delete(notificationRules).where(eq(notificationRules.userId, user.id));
      } else if (channel === 'email') {
        await tx
          .insert(notificationPreferences)
          .values({ userId: user.id, emailEnabled: false })
          .onConflictDoUpdate({
            target: notificationPreferences.userId,
            set: {
              emailEnabled: false,
              version: sql`${notificationPreferences.version} + 1`,
              emailStartXid: sql`pg_current_xact_id()`,
            },
          });
        await tx.execute(sql`
          UPDATE notification_rules
          SET email = false, email_start_xid = pg_current_xact_id()
          WHERE user_id = ${user.id}
        `);
      } else {
        await tx
          .insert(notificationPreferences)
          .values({ userId: user.id, webhookEnabled: false })
          .onConflictDoUpdate({
            target: notificationPreferences.userId,
            set: {
              webhookEnabled: false,
              version: sql`${notificationPreferences.version} + 1`,
              webhookStartXid: sql`pg_current_xact_id()`,
            },
          });
        await tx.execute(sql`
          UPDATE notification_rules
          SET webhook = false, webhook_start_xid = pg_current_xact_id()
          WHERE user_id = ${user.id}
        `);
      }
      await tx.execute(sql`
        UPDATE notification_email_challenges SET closed_at = clock_timestamp()
        WHERE user_id = ${user.id} AND closed_at IS NULL
      `);
      await this.audit.record(
        {
          actor: userActor(user.id),
          action: AUDIT_ACTIONS.notificationUnsubscribed,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: user.id,
          metadata: { channel },
        },
        tx,
      );
    });
  }

  private async admitAnchoredBucket(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    key: string,
    limit: number,
    ttlSeconds: number,
  ): Promise<boolean> {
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

  async requestEmailVerification(principal: NotificationPrincipal): Promise<void> {
    if (!this.emailEffective()) throw new NotFoundException();
    const user = await this.freshUser(principal);
    if (normalizeMailbox(user.email) === null) throw new BadRequestException();
    await this.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update');
      const [capacity] = await tx.execute<{ outstanding: number; tracked: number }>(sql`
        SELECT count(*) FILTER (WHERE state IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT'))::int AS outstanding,
               count(*)::int AS tracked
        FROM notification_deliveries
      `);
      if ((capacity?.outstanding ?? 0) >= 128 || (capacity?.tracked ?? 0) >= 5600) {
        throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
      }
      const buckets = [
        { key: `verify:user:${user.id}:15m`, limit: 1, ttlSeconds: 900 },
        { key: `verify:user:${user.id}:day`, limit: 3, ttlSeconds: 86_400 },
        { key: 'verify:deploy:day', limit: 100, ttlSeconds: 86_400 },
      ];
      for (const bucket of buckets) {
        if (!(await this.admitAnchoredBucket(tx, bucket.key, bucket.limit, bucket.ttlSeconds))) {
          throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
        }
      }
      await tx.execute(sql`
        UPDATE notification_email_challenges SET closed_at = clock_timestamp()
        WHERE user_id = ${user.id} AND closed_at IS NULL
      `);
      const inserted = await tx.execute<{ id: string; expires_at: string }>(sql`
        INSERT INTO notification_email_challenges (user_id, email_revision, expires_at)
        VALUES (${user.id}, ${user.emailRevision}, clock_timestamp() + interval '900 seconds')
        RETURNING id, expires_at::text AS expires_at
      `);
      const challenge = inserted[0];
      if (challenge === undefined) {
        throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
      }
      const [prefs] = await tx
        .select({ version: notificationPreferences.version })
        .from(notificationPreferences)
        .where(eq(notificationPreferences.userId, user.id))
        .limit(1);
      await this.delivery.enqueueVerification(tx, {
        challengeId: challenge.id,
        preferenceVersion: prefs?.version ?? 1,
        emailRevision: user.emailRevision,
        expiresAt: new Date(challenge.expires_at),
      });
    });
  }

  async confirmEmailVerification(principal: NotificationPrincipal, code: string): Promise<void> {
    if (!this.emailEffective()) throw new NotFoundException();
    const user = await this.freshUser(principal);
    const normalized = normalizeCode(code);
    if (normalized.length !== 12) throw new BadRequestException();
    const outcome = await this.db.transaction(async (tx) => {
      const rows = await tx.execute<{
        id: string;
        email_revision: number;
        code_digest: string | null;
        expires_live: boolean;
      }>(sql`
        SELECT id, email_revision, code_digest, (expires_at > clock_timestamp()) AS expires_live
        FROM notification_email_challenges
        WHERE user_id = ${user.id} AND closed_at IS NULL
        FOR UPDATE
      `);
      const challenge = rows[0];
      if (challenge === undefined) return 'invalid';
      if (!challenge.expires_live) {
        await tx.execute(sql`
          UPDATE notification_email_challenges SET closed_at = clock_timestamp()
          WHERE id = ${challenge.id} AND closed_at IS NULL
        `);
        return 'invalid';
      }
      const recordFailure = async (): Promise<void> => {
        await tx.execute(sql`
          UPDATE notification_email_challenges
          SET failures = LEAST(failures + 1, 5),
              closed_at = CASE WHEN failures + 1 >= 5 THEN clock_timestamp() ELSE closed_at END
          WHERE id = ${challenge.id}
        `);
      };
      if (challenge.code_digest === null) {
        await recordFailure();
        return 'invalid';
      }
      const expected = Buffer.from(
        digestCode(
          verificationPepper(this.configService.get<string>('JWT_SECRET') ?? ''),
          challenge.id,
          normalized,
        ),
        'hex',
      );
      const stored = Buffer.from(challenge.code_digest, 'hex');
      const matches = expected.length === stored.length && crypto.timingSafeEqual(expected, stored);
      if (!matches) {
        await recordFailure();
        return 'invalid';
      }
      if (
        challenge.email_revision !== user.emailRevision ||
        normalizeMailbox(user.email) === null
      ) {
        await tx.execute(sql`
          UPDATE notification_email_challenges SET closed_at = clock_timestamp()
          WHERE id = ${challenge.id} AND closed_at IS NULL
        `);
        return 'invalid';
      }
      await tx.execute(sql`
        INSERT INTO notification_email_contacts (user_id, email_revision, verified_at, expires_at)
        VALUES (${user.id}, ${user.emailRevision}, clock_timestamp(), clock_timestamp() + interval '15552000 seconds')
        ON CONFLICT (user_id) DO UPDATE SET
          email_revision = EXCLUDED.email_revision,
          verified_at = EXCLUDED.verified_at,
          expires_at = EXCLUDED.expires_at
      `);
      await tx.execute(sql`
        UPDATE notification_email_challenges SET closed_at = clock_timestamp()
        WHERE id = ${challenge.id} AND closed_at IS NULL
      `);
      await this.audit.record(
        {
          actor: userActor(user.id),
          action: AUDIT_ACTIONS.notificationEmailVerified,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: user.id,
          metadata: { emailRevision: user.emailRevision },
        },
        tx,
      );
      return 'ok';
    });
    if (outcome !== 'ok') throw new BadRequestException();
  }
}
