import { and, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import type { DrizzleDB } from 'src/db/db.module';
import {
  schedulerControl,
  schedulerDefinitions,
  schedulerRuns,
  servers,
  users,
} from 'src/db/schema';
import { SystemEventsService } from 'src/system-events/system-events.service';

type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type Definition = typeof schedulerDefinitions.$inferSelect;

export const detectAuthorityLoss = async (
  db: DrizzleDB,
  owner: string,
  audit: AuditService,
  events: SystemEventsService,
): Promise<void> =>
  db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    const [control] = await tx
      .select()
      .from(schedulerControl)
      .where(eq(schedulerControl.id, 'singleton'))
      .for('update');
    await tx.execute(sql`SELECT clock_timestamp()`);
    const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
    const now = new Date(clock?.now ?? 0);
    if (
      control?.plannerOwnerId !== owner ||
      control.plannerLeaseExpiresAt === null ||
      control.plannerLeaseExpiresAt.getTime() <= now.getTime()
    ) {
      return;
    }
    const definitions = await tx
      .select()
      .from(schedulerDefinitions)
      .where(eq(schedulerDefinitions.state, 'ACTIVE'))
      .orderBy(schedulerDefinitions.id)
      .limit(100)
      .for('update', { skipLocked: true });
    for (const definition of definitions) {
      const [server] = await tx
        .select({ id: servers.id })
        .from(servers)
        .where(eq(servers.id, definition.serverId))
        .limit(1);
      const [creator] = await tx
        .select({ role: users.role, status: users.status, must: users.mustChangePassword })
        .from(users)
        .where(eq(users.id, definition.createdBy))
        .limit(1);
      const [authority] = await tx
        .select({ role: users.role, status: users.status, must: users.mustChangePassword })
        .from(users)
        .where(eq(users.id, definition.authorityUserId))
        .limit(1);
      const valid = (row: typeof creator): boolean =>
        row !== undefined && row.role === 'ADMIN' && row.status === 'ACTIVE' && !row.must;
      const serverAbsent = server === undefined;
      if (!serverAbsent && valid(creator) && valid(authority)) continue;
      const reason = serverAbsent ? 'SERVER_ABSENT' : 'AUTHORITY_LOST';
      await tx
        .update(schedulerDefinitions)
        .set(
          serverAbsent
            ? {
                state: 'DELETED',
                deletedAt: now,
                nextNominalAt: null,
                revision: definition.revision + 1,
                updatedAt: now,
              }
            : { state: 'SUSPENDED', revision: definition.revision + 1, updatedAt: now },
        )
        .where(
          and(
            eq(schedulerDefinitions.id, definition.id),
            eq(schedulerDefinitions.revision, definition.revision),
            eq(schedulerDefinitions.state, 'ACTIVE'),
          ),
        )
        .returning({ id: schedulerDefinitions.id });
      const cancelled = await tx
        .update(schedulerRuns)
        .set({ state: 'CANCELLED', reason, finishedAt: now, leaseExpiresAt: null, workerId: null })
        .where(
          and(
            eq(schedulerRuns.scheduleId, definition.id),
            inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT']),
          ),
        )
        .returning({ id: schedulerRuns.id });
      for (const run of cancelled) {
        await audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunCancel,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { scheduleId: definition.id, reason, revision: definition.revision + 1 },
          },
          tx,
        );
        await events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: { scheduleId: definition.id, to: 'CANCELLED', reason },
          },
          tx,
        );
      }
      await audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerRunCancel,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          metadata: { reason, revision: definition.revision + 1 },
        },
        tx,
      );
      await events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          actor: SYSTEM_ACTOR,
          payload: { to: serverAbsent ? 'DELETED' : 'SUSPENDED', reason },
        },
        tx,
      );
    }
  });
