import { and, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import type { DrizzleDB } from 'src/db/db.module';
import { schedulerControl, schedulerDefinitions, schedulerRuns, users } from 'src/db/schema';
import { SystemEventsService } from 'src/system-events/system-events.service';

type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

export const detectAuthorityLoss = async (
  db: DrizzleDB,
  owner: string,
  audit: AuditService,
  events: SystemEventsService,
): Promise<void> =>
  db.transaction(async (tx: Tx) => {
    const [control] = await tx
      .select()
      .from(schedulerControl)
      .where(eq(schedulerControl.id, 'singleton'))
      .for('update');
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
      .limit(100);
    for (const definition of definitions) {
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
      if (valid(creator) && valid(authority)) continue;
      await tx
        .update(schedulerDefinitions)
        .set({ state: 'SUSPENDED', revision: definition.revision + 1 })
        .where(
          and(
            eq(schedulerDefinitions.id, definition.id),
            eq(schedulerDefinitions.revision, definition.revision),
          ),
        );
      await tx
        .update(schedulerRuns)
        .set({ state: 'CANCELLED', reason: 'AUTHORITY_LOST', finishedAt: now })
        .where(
          and(
            eq(schedulerRuns.scheduleId, definition.id),
            inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT']),
          ),
        );
      await audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerRunCancel,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          metadata: { reason: 'AUTHORITY_LOST', revision: definition.revision + 1 },
        },
        tx,
      );
      await events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          actor: SYSTEM_ACTOR,
          payload: { to: 'SUSPENDED', reason: 'AUTHORITY_LOST' },
        },
        tx,
      );
    }
  });
