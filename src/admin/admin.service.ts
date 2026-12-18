import crypto from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { and, asc, count, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { type EventActor, SYSTEM_ACTOR } from 'src/common/event-record';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  modPermissions,
  type Role,
  refreshTokens,
  servers,
  type UserStatus,
  users,
} from 'src/db/schema';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { type PublicUser, toPublicUser } from 'src/users/public-user';
import { type GrantModPermissionDto } from './dto/grant-mod-permission.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';

type AdminTransaction = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type AdminDatabase = Pick<DrizzleDB, 'select' | 'update' | 'delete' | 'execute' | 'transaction'>;

// Advisory lock key serializing every role/status transition so the
// "at least one active admin" invariant can never be raced away.
const LAST_ADMIN_LOCK_KEY = 7331;
const TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: AdminDatabase,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
  ) {}

  async listUsers(query: ListUsersQueryDto): Promise<PublicUser[]> {
    const filters: SQL[] = [];
    if (query.status) {
      filters.push(eq(users.status, query.status));
    }
    if (query.role) {
      filters.push(eq(users.role, query.role));
    }

    const rows = await this.db
      .select()
      .from(users)
      .where(and(...filters))
      .orderBy(users.createdAt);

    return rows.map(toPublicUser);
  }

  async updateStatus(userId: string, status: UserStatus, actorId?: string): Promise<PublicUser> {
    const actor = this.resolveActor(actorId);
    let fromStatus: UserStatus | null = null;
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${LAST_ADMIN_LOCK_KEY})`);

        const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!target) {
          throw new NotFoundException('User not found');
        }
        if (target.status === status) {
          throw new BadRequestException('No changes');
        }
        fromStatus = target.status;
        if (this.deactivates(target.role, target.status, status)) {
          await this.assertActiveAdminsRemain(tx);
        }

        const [updated] = await tx
          .update(users)
          .set({ status })
          .where(eq(users.id, userId))
          .returning();

        if (status === 'BANNED') {
          await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
        }

        await this.audit.record(
          {
            actor,
            action: AUDIT_ACTIONS.adminUserStatusUpdate,
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            outcome: 'SUCCESS',
            metadata: {
              from: fromStatus,
              to: status,
              sessionsRevoked: status === 'BANNED',
            },
          },
          tx,
        );
        await this.systemEvents.emit(
          {
            type: SYSTEM_EVENT_TYPES.userStatusChanged,
            actor,
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            payload: { from: fromStatus, to: status },
          },
          tx,
        );

        return toPublicUser(updated);
      });
    } catch (error) {
      if (error instanceof ConflictException) {
        await this.recordAdminFailure(actor, AUDIT_ACTIONS.adminUserStatusUpdate, userId, {
          reason: 'last_active_admin',
          attempted: status,
        });
      }
      throw error;
    }
  }

  async updateRole(userId: string, role: Role, actorId?: string): Promise<PublicUser> {
    const actor = this.resolveActor(actorId);
    let fromRole: Role | null = null;
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${LAST_ADMIN_LOCK_KEY})`);

        const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!target) {
          throw new NotFoundException('User not found');
        }
        if (target.role === role) {
          throw new BadRequestException('No changes');
        }
        fromRole = target.role;
        if (this.demotes(target.role, target.status, role)) {
          await this.assertActiveAdminsRemain(tx);
        }

        const [updated] = await tx
          .update(users)
          .set({ role })
          .where(eq(users.id, userId))
          .returning();

        await tx.delete(modPermissions).where(eq(modPermissions.userId, userId));

        await this.audit.record(
          {
            actor,
            action: AUDIT_ACTIONS.adminUserRoleUpdate,
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            outcome: 'SUCCESS',
            metadata: { from: fromRole, to: role, modPermissionsRevoked: true },
          },
          tx,
        );
        await this.systemEvents.emit(
          {
            type: SYSTEM_EVENT_TYPES.userRoleChanged,
            actor,
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            payload: { from: fromRole, to: role },
          },
          tx,
        );

        return toPublicUser(updated);
      });
    } catch (error) {
      if (error instanceof ConflictException) {
        await this.recordAdminFailure(actor, AUDIT_ACTIONS.adminUserRoleUpdate, userId, {
          reason: 'last_active_admin',
          attempted: role,
        });
      }
      throw error;
    }
  }

  async listModPermissions(userId: string): Promise<(typeof modPermissions.$inferSelect)[]> {
    const [target] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!target) {
      throw new NotFoundException('User not found');
    }

    return this.db
      .select()
      .from(modPermissions)
      .where(eq(modPermissions.userId, userId))
      .orderBy(asc(modPermissions.createdAt), asc(modPermissions.id));
  }

  async grantModPermission(
    userId: string,
    dto: GrantModPermissionDto,
    actorId?: string,
  ): Promise<typeof modPermissions.$inferSelect> {
    const actor = this.resolveActor(actorId);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${LAST_ADMIN_LOCK_KEY})`);

      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!target) {
        throw new NotFoundException('User not found');
      }
      if (target.role !== 'MOD') {
        throw new BadRequestException('User is not a MOD');
      }

      const rawServerId = dto.serverId ?? null;
      if (rawServerId !== null && rawServerId.trim() === '') {
        throw new BadRequestException('serverId must not be blank');
      }
      const serverId = rawServerId === null ? null : rawServerId.trim();
      if (serverId) {
        const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
        if (!server) {
          throw new NotFoundException('Server not found');
        }
      }

      const [inserted] = await tx
        .insert(modPermissions)
        .values({ userId, permission: dto.permission, serverId })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        await this.audit.record(
          {
            actor,
            action: AUDIT_ACTIONS.adminPermissionGrant,
            targetType: AUDIT_TARGET_TYPES.modPermission,
            targetId: inserted.id,
            outcome: 'SUCCESS',
            metadata: {
              userId,
              permission: inserted.permission,
              serverId: inserted.serverId,
            },
          },
          tx,
        );
        await this.systemEvents.emit(
          {
            type: SYSTEM_EVENT_TYPES.modPermissionGranted,
            actor,
            targetType: AUDIT_TARGET_TYPES.modPermission,
            targetId: inserted.id,
            payload: {
              userId,
              permission: inserted.permission,
              serverId: inserted.serverId,
            },
          },
          tx,
        );
        return inserted;
      }

      const [existing] = await tx
        .select()
        .from(modPermissions)
        .where(
          and(
            eq(modPermissions.userId, userId),
            eq(modPermissions.permission, dto.permission),
            serverId === null
              ? isNull(modPermissions.serverId)
              : eq(modPermissions.serverId, serverId),
          ),
        )
        .limit(1);

      if (!existing) {
        throw new ConflictException('Permission grant already exists');
      }

      throw new ConflictException('Permission grant already exists');
    });
  }

  async revokeModPermission(userId: string, permId: string, actorId?: string): Promise<void> {
    const actor = this.resolveActor(actorId);
    await this.db.transaction(async (tx) => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!target) {
        throw new NotFoundException('User not found');
      }

      const [removed] = await tx
        .delete(modPermissions)
        .where(and(eq(modPermissions.id, permId), eq(modPermissions.userId, userId)))
        .returning();

      if (!removed) {
        throw new NotFoundException('Permission grant not found');
      }

      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.adminPermissionRevoke,
          targetType: AUDIT_TARGET_TYPES.modPermission,
          targetId: permId,
          outcome: 'SUCCESS',
          metadata: {
            userId,
            permission: removed.permission,
            serverId: removed.serverId,
          },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.modPermissionRevoked,
          actor,
          targetType: AUDIT_TARGET_TYPES.modPermission,
          targetId: permId,
          payload: {
            userId,
            permission: removed.permission,
            serverId: removed.serverId,
          },
        },
        tx,
      );
    });
  }

  async resetPassword(userId: string, actorId?: string): Promise<{ tempPassword: string }> {
    const actor = this.resolveActor(actorId);
    const [target] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!target) {
      throw new NotFoundException('User not found');
    }

    const tempPassword = crypto.randomBytes(12).toString('base64url');
    const tempPasswordHash = await bcrypt.hash(tempPassword, 10);
    const tempPasswordExpiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS);

    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ tempPasswordHash, tempPasswordExpiresAt, mustChangePassword: true })
        .where(eq(users.id, userId));
      // revoke every active refresh session so the new credential is the only way in
      await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));

      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.adminPasswordReset,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: userId,
          outcome: 'SUCCESS',
          metadata: { sessionsRevoked: true, mustChangePassword: true },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.authSessionRevoked,
          actor,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: userId,
          payload: { scope: 'admin_password_reset' },
        },
        tx,
      );
    });

    return { tempPassword };
  }

  async removeTwoFactor(userId: string, actorId?: string): Promise<PublicUser> {
    const actor = this.resolveActor(actorId);
    return this.db.transaction(async (tx) => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!target) {
        throw new NotFoundException('User not found');
      }
      if (!target.totpEnabled) {
        throw new BadRequestException('Two-factor authentication is not enabled');
      }

      // single atomic update clears secret, enabled flag and backup codes together
      const [updated] = await tx
        .update(users)
        .set({ totpEnabled: false, totpSecret: null, totpBackupCodes: null })
        .where(eq(users.id, userId))
        .returning();

      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.adminTwoFactorRemove,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: userId,
          outcome: 'SUCCESS',
          metadata: { enabled: false, removedByAdmin: true },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.userTwoFactorChanged,
          actor,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: userId,
          payload: { enabled: false, removedByAdmin: true },
        },
        tx,
      );

      return toPublicUser(updated);
    });
  }

  private resolveActor(actorId?: string): EventActor {
    return actorId ? userActor(actorId) : SYSTEM_ACTOR;
  }

  private async recordAdminFailure(
    actor: EventActor,
    action: string,
    userId: string,
    metadata: Record<string, string>,
  ): Promise<void> {
    try {
      await this.audit.record({
        actor,
        action,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: userId,
        outcome: 'FAILURE',
        metadata,
      });
    } catch (error) {
      this.logger.warn(
        `Admin denial audit could not be recorded: ${
          error instanceof Error ? error.name : 'unknown_error'
        }`,
      );
    }
  }

  private async assertActiveAdminsRemain(tx: AdminTransaction): Promise<void> {
    const [row] = await tx
      .select({ activeAdmins: count() })
      .from(users)
      .where(and(eq(users.role, 'ADMIN'), eq(users.status, 'ACTIVE')));

    if ((row?.activeAdmins ?? 0) <= 1) {
      throw new ConflictException('Cannot deactivate the last active admin');
    }
  }

  private deactivates(targetRole: Role, targetStatus: UserStatus, nextStatus: UserStatus): boolean {
    return targetRole === 'ADMIN' && targetStatus === 'ACTIVE' && nextStatus !== 'ACTIVE';
  }

  private demotes(targetRole: Role, targetStatus: UserStatus, nextRole: Role): boolean {
    return targetRole === 'ADMIN' && targetStatus === 'ACTIVE' && nextRole !== 'ADMIN';
  }
}
