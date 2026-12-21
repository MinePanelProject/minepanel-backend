import crypto from 'node:crypto';
import {
  BadRequestException,
  HttpException,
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
  notificationInbox,
  notificationPreferences,
  notificationRules,
  serverAccess,
  servers,
  users,
} from 'src/db/schema';
import type { PutPreferencesDto } from './dto/notifications.dto';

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
  ) {}

  private async freshUser(principal: NotificationPrincipal) {
    const [row] = await this.db
      .select({
        id: users.id,
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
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
    rules: Array<{ topic: string; serverId: string | null; inApp: boolean }>;
  }> {
    const user = await this.freshUser(principal);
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
      })
      .from(notificationRules)
      .where(eq(notificationRules.userId, user.id));
    const rules: Array<{ topic: string; serverId: string | null; inApp: boolean }> = [];
    for (const rule of allRules) {
      if (
        (rule.topic === 'BACKUP_RESTORE' || rule.topic === 'SCHEDULER_OUTCOMES') &&
        user.role !== 'ADMIN'
      ) {
        continue;
      }
      if (rule.serverId === null || user.role === 'ADMIN') {
        rules.push(rule);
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
      if (visible !== undefined) rules.push(rule);
    }
    return {
      version: prefs?.version ?? 0,
      inAppEnabled: prefs?.inAppEnabled ?? false,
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
        .values({ userId: user.id, version: current + 1, inAppEnabled: dto.inAppEnabled })
        .onConflictDoUpdate({
          target: notificationPreferences.userId,
          set: {
            version: current + 1,
            inAppEnabled: dto.inAppEnabled,
            startXid: sql`pg_current_xact_id()`,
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
          })),
        );
      }
      await this.audit.record(
        {
          actor: userActor(user.id),
          action: AUDIT_ACTIONS.notificationPreferencesChanged,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: user.id,
          metadata: { version: updated?.version ?? current + 1, rules: dto.rules.length },
        },
        tx,
      );
      return { version: updated?.version ?? current + 1 };
    });
  }

  async unsubscribe(principal: NotificationPrincipal, channel: string): Promise<void> {
    const user = await this.freshUser(principal);
    if (!['inApp', 'all'].includes(channel)) throw new BadRequestException();
    await this.db.transaction(async (tx) => {
      await tx
        .insert(notificationPreferences)
        .values({ userId: user.id, inAppEnabled: false })
        .onConflictDoUpdate({
          target: notificationPreferences.userId,
          set: { inAppEnabled: false, version: sql`${notificationPreferences.version} + 1` },
        });
      await tx.delete(notificationRules).where(eq(notificationRules.userId, user.id));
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
}
