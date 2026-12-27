/* eslint-disable anti-slop/no-known-value-widening */
import { randomUUID } from 'node:crypto';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { and, asc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  schedulerControl,
  schedulerDefinitions,
  schedulerRuns,
  serverBackups,
  users,
} from 'src/db/schema';
import { lockLifecycle } from 'src/servers/lifecycle-fence';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { detectAuthorityLoss } from './scheduler-authority';
import { SchedulerBackupService } from './scheduler-backup.service';
import {
  jitterMs,
  latestNominalAtOrBefore,
  missedOccurrenceCount,
  nextNominalAfter,
} from './scheduler-time';

type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type RunRow = typeof schedulerRuns.$inferSelect;
const PLANNER_LEASE_MS = 30_000;
const WORKER_LEASE_MS = 30_000;
const ATTEMPT_DEADLINE_MS = 10_000;
const LATE_WINDOW_MS = 5 * 60_000;
const RETRY_DELAYS = [15_000, 60_000] as const;
export const LEASE_RENEWAL_MS = 10_000;

export interface SchedulerPlannerOptions {
  // Production default is true. Tests booting the planner can disable the background
  // auto-tick loop and drive SchedulerPlannerService.tick() themselves.
  readonly autoStart?: boolean;
}
export const SCHEDULER_PLANNER_OPTIONS = Symbol('SCHEDULER_PLANNER_OPTIONS');

const dbNow = async (tx: Tx): Promise<Date> => {
  const rows = await tx.execute(sql`SELECT clock_timestamp() AS "now"`);
  const value = rows[0]?.now;
  return value instanceof Date ? value : new Date(String(value));
};

@Injectable()
export class SchedulerPlannerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnModuleDestroy
{
  private readonly logger = new Logger(SchedulerPlannerService.name);
  private readonly bootId = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private nextTickAt = 0;
  private consecutiveFailures = 0;
  private hadWork = false;
  private clockAligned = true;
  private clockLatched = false;
  private planning = false;
  private stopping = false;
  private tickPromise: Promise<void> | null = null;
  private lastRenewAt = 0;
  private readonly autoStart: boolean;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly servers: ServersService,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    @Optional() private readonly backup?: SchedulerBackupService,
    @Optional() @Inject(SCHEDULER_PLANNER_OPTIONS) options?: SchedulerPlannerOptions,
  ) {
    this.autoStart = options?.autoStart !== false;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.autoStart) return;
    this.timer = setInterval(() => {
      if (Date.now() >= this.nextTickAt - 250) void this.tick();
    }, 2_000);
    this.timer.unref();
    setImmediate(() => void this.tick());
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.drain();
  }

  async onModuleDestroy(): Promise<void> {
    await this.drain();
  }

  async drain(): Promise<void> {
    this.stopping = true;
    this.backup?.stopPermits();
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.tickPromise !== null) {
      await Promise.race([
        this.tickPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 12_000)),
      ]);
    }
  }

  protected nodeNow(): number {
    return Date.now();
  }

  private readonly monotonicBase = { wall: 0, mono: 0 };

  protected async probeDbWall(): Promise<number | null> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
        await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
        const rows = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
        const first = rows[0];
        return first?.now === undefined ? null : Date.parse(first.now);
      });
    } catch {
      return null;
    }
  }

  private wallMonotonicDivergence(): number {
    if (this.monotonicBase.wall === 0) {
      this.monotonicBase.wall = this.nodeNow();
      this.monotonicBase.mono = performance.now();
      return 0;
    }
    const wallElapsed = this.nodeNow() - this.monotonicBase.wall;
    const monoElapsed = performance.now() - this.monotonicBase.mono;
    return wallElapsed - monoElapsed;
  }

  protected async checkClockAlignment(): Promise<boolean> {
    if (this.clockLatched) return false;
    const dbWall = await this.probeDbWall();
    const wall = this.nodeNow();
    const monoDivergence = this.wallMonotonicDivergence();
    const dbDivergence = dbWall === null ? 0 : Math.abs(wall - dbWall);
    const aligned = dbDivergence <= 5_000 && Math.abs(monoDivergence) <= 5_000;
    if (!aligned) {
      this.clockLatched = true;
      this.clockAligned = false;
      this.logger.warn('scheduler wall/DB/monotonic clock divergence over 5s; halting dispatch');
      return false;
    }
    this.clockAligned = true;
    return true;
  }

  recoverClockAlignment(): void {
    this.clockLatched = false;
    this.clockAligned = true;
    this.monotonicBase.wall = this.nodeNow();
    this.monotonicBase.mono = performance.now();
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    while (this.planning && this.tickPromise !== null) await this.tickPromise;
    if (this.stopping) return;
    this.planning = true;
    this.hadWork = false;
    this.tickPromise = (async () => {
      try {
        if (!(await this.checkClockAlignment())) return;
        await this.plan();
        await this.reap();
        await this.cleanup();
        if (this.backupEnabled()) {
          await this.sealPending();
          await this.reconcileBackups();
        }
        await this.authorityDetector();
        await this.work();
        this.consecutiveFailures = 0;
        this.nextTickAt = Date.now() + (this.hadWork ? 2_000 : 5_000);
      } catch {
        this.consecutiveFailures += 1;
        const capped = Math.min(30_000, 2_000 * 2 ** Math.min(this.consecutiveFailures, 4));
        this.nextTickAt = Date.now() + Math.floor(Math.random() * (capped + 1));
        this.logger.warn('scheduler tick failed');
      } finally {
        this.planning = false;
        this.tickPromise = null;
      }
    })();
    await this.tickPromise;
  }

  private async cleanup(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [control] = await tx
        .select()
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const now = await dbNow(tx);
      if (
        control?.plannerOwnerId !== this.bootId ||
        control.plannerLeaseExpiresAt === null ||
        control.plannerLeaseExpiresAt.getTime() <= now.getTime()
      ) {
        return;
      }
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const deleted = await tx.execute(sql`
        DELETE FROM scheduler_runs
        WHERE id IN (
          SELECT id FROM scheduler_runs
          WHERE state IN ('SUCCEEDED','FAILED','SKIPPED','CANCELLED','EXPIRED')
            AND finished_at IS NOT NULL
            AND finished_at < clock_timestamp() - interval '30 days'
          ORDER BY finished_at, id
          LIMIT 100
        )
        RETURNING schedule_id
      `);
      const counts = new Map<string, number>();
      for (const row of deleted) {
        const key = String(row.schedule_id);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const expiring = [...counts.entries()].map(([schedule_id, count]) => ({
        schedule_id,
        count,
      }));
      for (const row of expiring) {
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRetentionExpired,
            targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
            targetId: String(row.schedule_id),
            metadata: { expiredRuns: Number(row.count ?? 0) },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
            targetId: String(row.schedule_id),
            actor: SYSTEM_ACTOR,
            payload: { expiredRuns: Number(row.count ?? 0) },
          },
          tx,
        );
      }
      await tx.execute(sql`
        DELETE FROM scheduler_requests
        WHERE id IN (
          SELECT id FROM scheduler_requests
          WHERE expires_at < clock_timestamp()
          ORDER BY expires_at, id
          LIMIT 100
        )
      `);
      await tx.execute(sql`
        DELETE FROM scheduler_definitions d
        WHERE d.id IN (
          SELECT d.id FROM scheduler_definitions d
          WHERE d.state = 'DELETED'
            AND d.deleted_at IS NOT NULL
            AND d.deleted_at < clock_timestamp() - interval '30 days'
            AND NOT EXISTS (SELECT 1 FROM scheduler_runs r WHERE r.schedule_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM scheduler_requests q WHERE q.target_id = d.id)
          ORDER BY d.deleted_at, d.id
          LIMIT 100
        )
      `);
    });
  }

  private async plan(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [control] = await tx
        .select()
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      if (control === undefined) return;
      const now = await dbNow(tx);
      const leaseValid =
        control.plannerOwnerId === this.bootId &&
        control.plannerLeaseExpiresAt !== null &&
        control.plannerLeaseExpiresAt.getTime() > now.getTime();
      if (!leaseValid) {
        if (
          control.plannerLeaseExpiresAt !== null &&
          control.plannerLeaseExpiresAt.getTime() > now.getTime() &&
          control.plannerOwnerId !== this.bootId
        ) {
          return;
        }
        await tx
          .update(schedulerControl)
          .set({
            plannerOwnerId: this.bootId,
            plannerEpoch: control.plannerEpoch + 1,
            plannerLeaseExpiresAt: new Date(now.getTime() + PLANNER_LEASE_MS),
            lastPlannerAt: now,
          })
          .where(eq(schedulerControl.id, 'singleton'));
        this.lastRenewAt = now.getTime();
      } else if (now.getTime() - this.lastRenewAt >= 10_000) {
        await tx
          .update(schedulerControl)
          .set({
            plannerLeaseExpiresAt: new Date(now.getTime() + PLANNER_LEASE_MS),
            lastPlannerAt: now,
          })
          .where(
            and(
              eq(schedulerControl.id, 'singleton'),
              eq(schedulerControl.plannerOwnerId, this.bootId),
            ),
          );
        this.lastRenewAt = now.getTime();
      }
      const due = await tx
        .select()
        .from(schedulerDefinitions)
        .where(
          and(
            eq(schedulerDefinitions.state, 'ACTIVE'),
            lte(schedulerDefinitions.nextNominalAt, now),
            inArray(
              schedulerDefinitions.taskType,
              this.backupEnabled() ? ['SERVER_CHECK', 'SERVER_BACKUP'] : ['SERVER_CHECK'],
            ),
          ),
        )
        .orderBy(asc(schedulerDefinitions.nextNominalAt), asc(schedulerDefinitions.id))
        .limit(8)
        .for('update', { skipLocked: true });
      if (due.length > 0) this.hadWork = true;
      for (const definition of due) {
        await this.materialize(tx, definition, now);
      }
    });
  }

  private async materialize(
    tx: Tx,
    definition: typeof schedulerDefinitions.$inferSelect,
    now: Date,
  ): Promise<void> {
    if (definition.nextNominalAt === null) return;
    const latest = latestNominalAtOrBefore(definition.anchorAt, definition.intervalMinutes, now);
    if (latest === null) return;
    const next = definition.nextNominalAt;
    if (next.getTime() > latest.getTime()) return;
    const cutoff = now.getTime() - LATE_WINDOW_MS;
    const eligible = latest.getTime() >= cutoff ? latest : null;
    const intervalMs = definition.intervalMinutes * 60_000;
    const staleEnd = eligible !== null ? new Date(latest.getTime() - intervalMs) : latest;
    let highWater: Date | null = null;
    if (staleEnd.getTime() >= next.getTime()) {
      const missed = missedOccurrenceCount(
        definition.anchorAt,
        definition.intervalMinutes,
        next,
        staleEnd,
      );
      await tx
        .insert(schedulerRuns)
        .values({
          scheduleId: definition.id,
          serverId: definition.serverId,
          origin: 'MISSED_RANGE',
          definitionRevision: definition.revision,
          taskType: definition.taskType,
          handlerVersion: definition.handlerVersion,
          inputSnapshot: definition.input,
          authorityUserId: definition.authorityUserId,
          nominalAt: staleEnd,
          readyAt: now,
          startBy: now,
          state: 'SKIPPED',
          reason: 'MISSED_WINDOW',
          firstNominalAt: next,
          lastNominalAt: staleEnd,
          missedCount: missed,
          finishedAt: now,
        })
        .onConflictDoNothing();
      highWater = staleEnd;
    }
    if (eligible !== null) {
      const outstanding = await tx
        .select({ id: schedulerRuns.id })
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.scheduleId, definition.id),
            eq(schedulerRuns.origin, 'SCHEDULED'),
            inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT', 'RUNNING']),
          ),
        )
        .limit(1);
      if (outstanding.length === 0) {
        const readyAt = new Date(eligible.getTime() + jitterMs(definition.id, eligible));
        const inserted = await tx
          .insert(schedulerRuns)
          .values({
            scheduleId: definition.id,
            serverId: definition.serverId,
            origin: 'SCHEDULED',
            definitionRevision: definition.revision,
            taskType: definition.taskType,
            handlerVersion: definition.handlerVersion,
            inputSnapshot: definition.input,
            authorityUserId: definition.authorityUserId,
            nominalAt: eligible,
            readyAt,
            startBy: new Date(eligible.getTime() + LATE_WINDOW_MS),
            state: 'QUEUED',
          })
          .onConflictDoNothing()
          .returning({ id: schedulerRuns.id });
        const runId = inserted[0]?.id;
        if (runId !== undefined) {
          await this.audit.record(
            {
              actor: SYSTEM_ACTOR,
              action: AUDIT_ACTIONS.schedulerRunEnqueue,
              targetType: AUDIT_TARGET_TYPES.schedulerRun,
              targetId: runId,
              metadata: {
                scheduleId: definition.id,
                origin: 'SCHEDULED',
                nominalAt: eligible.toISOString(),
              },
            },
            tx,
          );
          await this.events.emit(
            {
              type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
              targetType: AUDIT_TARGET_TYPES.schedulerRun,
              targetId: runId,
              actor: SYSTEM_ACTOR,
              payload: {
                scheduleId: definition.id,
                state: 'QUEUED',
                origin: 'SCHEDULED',
                to: 'QUEUED',
              },
            },
            tx,
          );
        }
      } else {
        const skipped = await tx
          .insert(schedulerRuns)
          .values({
            scheduleId: definition.id,
            serverId: definition.serverId,
            origin: 'SCHEDULED',
            definitionRevision: definition.revision,
            taskType: definition.taskType,
            handlerVersion: definition.handlerVersion,
            inputSnapshot: definition.input,
            authorityUserId: definition.authorityUserId,
            nominalAt: eligible,
            readyAt: now,
            startBy: now,
            state: 'SKIPPED',
            reason: 'OVERLAP',
            firstNominalAt: eligible,
            lastNominalAt: eligible,
            missedCount: 1,
            finishedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: schedulerRuns.id });
        const skippedId = skipped[0]?.id;
        if (skippedId !== undefined) {
          await this.audit.record(
            {
              actor: SYSTEM_ACTOR,
              action: AUDIT_ACTIONS.schedulerRunSkip,
              targetType: AUDIT_TARGET_TYPES.schedulerRun,
              targetId: skippedId,
              metadata: {
                scheduleId: definition.id,
                origin: 'SCHEDULED',
                nominalAt: eligible.toISOString(),
                reason: 'OVERLAP',
              },
            },
            tx,
          );
          await this.events.emit(
            {
              type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
              targetType: AUDIT_TARGET_TYPES.schedulerRun,
              targetId: skippedId,
              actor: SYSTEM_ACTOR,
              payload: {
                scheduleId: definition.id,
                state: 'SKIPPED',
                origin: 'SCHEDULED',
                to: 'SKIPPED',
                reason: 'OVERLAP',
              },
            },
            tx,
          );
        }
      }
      highWater = eligible;
    }
    if (highWater !== null) {
      const monotonicHigh =
        definition.highWaterAt !== null && definition.highWaterAt.getTime() > highWater.getTime()
          ? definition.highWaterAt
          : highWater;
      await tx
        .update(schedulerDefinitions)
        .set({
          nextNominalAt: nextNominalAfter(monotonicHigh, definition.intervalMinutes),
          highWaterAt: monotonicHigh,
          updatedAt: now,
        })
        .where(eq(schedulerDefinitions.id, definition.id));
    }
  }

  private async work(): Promise<void> {
    const run = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [control] = await tx
        .select()
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const now = await dbNow(tx);
      const running = await tx
        .select({ id: schedulerRuns.id })
        .from(schedulerRuns)
        .where(inArray(schedulerRuns.state, ['RUNNING', 'AWAITING_DOMAIN', 'AMBIGUOUS']))
        .limit(1);
      if (running.length > 0) return null;
      const candidates = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT']),
            inArray(
              schedulerRuns.taskType,
              this.backupEnabled() ? ['SERVER_CHECK', 'SERVER_BACKUP'] : ['SERVER_CHECK'],
            ),
            lte(schedulerRuns.readyAt, now),
            sql`${schedulerRuns.startBy} > ${now.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(
          control?.fairnessCursor
            ? sql`CASE WHEN ${schedulerRuns.serverId} > ${control.fairnessCursor} THEN 0 ELSE 1 END`
            : asc(schedulerRuns.serverId),
          asc(schedulerRuns.serverId),
          asc(schedulerRuns.readyAt),
          asc(schedulerRuns.nominalAt),
          asc(schedulerRuns.id),
        )
        .limit(1)
        .for('update', { skipLocked: true });
      const candidate = candidates[0];
      if (candidate === undefined) return null;
      const [definition] = await tx
        .select()
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, candidate.scheduleId))
        .for('update');
      if (
        definition === undefined ||
        definition.state !== 'ACTIVE' ||
        definition.revision !== candidate.definitionRevision ||
        candidate.attempts >= 3
      ) {
        await tx
          .update(schedulerRuns)
          .set({ state: 'CANCELLED', reason: 'STALE_DEFINITION', finishedAt: now })
          .where(eq(schedulerRuns.id, candidate.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunCancel,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: candidate.id,
            metadata: { scheduleId: candidate.scheduleId, reason: 'STALE_DEFINITION' },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: candidate.id,
            actor: SYSTEM_ACTOR,
            payload: {
              scheduleId: candidate.scheduleId,
              state: 'CANCELLED',
              reason: 'STALE_DEFINITION',
              to: 'CANCELLED',
            },
          },
          tx,
        );
        return null;
      }
      const [claimed] = await tx
        .update(schedulerRuns)
        .set({
          state: 'RUNNING',
          attempts: candidate.attempts + 1,
          workerId: randomUUID(),
          generation: candidate.generation + 1,
          leaseExpiresAt: new Date(now.getTime() + WORKER_LEASE_MS),
          deadlineAt: new Date(now.getTime() + ATTEMPT_DEADLINE_MS),
          startedAt: candidate.startedAt ?? now,
          reason: null,
        })
        .where(and(eq(schedulerRuns.id, candidate.id), eq(schedulerRuns.state, candidate.state)))
        .returning();
      if (claimed !== null) {
        this.hadWork = true;
        await tx
          .update(schedulerControl)
          .set({ fairnessCursor: claimed.serverId })
          .where(eq(schedulerControl.id, 'singleton'));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunClaim,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: claimed.id,
            metadata: { scheduleId: claimed.scheduleId, attempt: claimed.attempts },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: claimed.id,
            actor: SYSTEM_ACTOR,
            payload: {
              scheduleId: claimed.scheduleId,
              state: 'RUNNING',
              attempt: claimed.attempts,
            },
          },
          tx,
        );
      }
      return claimed ?? null;
    });
    if (run === null) return;
    await this.execute(run);
  }

  private backupEnabled(): boolean {
    return this.backup?.admissionEnabled() ?? false;
  }

  private async sealPending(): Promise<void> {
    await this.backup?.sealPendingWithoutPermit();
  }

  private async reconcileBackups(): Promise<void> {
    await this.backup?.reconcile();
  }

  private async authorityDetector(): Promise<void> {
    await detectAuthorityLoss(this.db, this.bootId, this.audit, this.events);
  }

  private async execute(run: RunRow): Promise<void> {
    if (run.taskType === 'SERVER_BACKUP') {
      if (this.backup === undefined || !this.backupEnabled()) {
        await this.backup?.skipRun(run.id, 'BACKUP_DISABLED');
        return;
      }
      await this.backup.execute(run);
      return;
    }
    const definition = await this.db
      .select()
      .from(schedulerDefinitions)
      .where(eq(schedulerDefinitions.id, run.scheduleId))
      .limit(1);
    const def = definition[0];
    const stale =
      def === undefined || def.state !== 'ACTIVE' || def.revision !== run.definitionRevision;
    const authorityIds = stale ? [] : [run.authorityUserId, def.createdBy, def.authorityUserId];
    const authorized = stale
      ? []
      : await this.db
          .select({
            id: users.id,
            role: users.role,
            status: users.status,
            must: users.mustChangePassword,
          })
          .from(users)
          .where(inArray(users.id, authorityIds));
    const authValid =
      !stale &&
      authorityIds.every((id) => {
        const row = authorized.find((candidate) => candidate.id === id);
        return row !== undefined && row.role === 'ADMIN' && row.status === 'ACTIVE' && !row.must;
      });
    if (stale || !authValid) {
      await this.terminalizeUnstarted(run, stale ? 'STALE_DEFINITION' : 'AUTHORITY_LOST');
      return;
    }
    let result: { code: string; reason?: string };
    const renew = this.startLeaseRenewal(run);
    try {
      const eligibility = await this.servers.schedulerEligibility(
        run.serverId,
        run.authorityUserId,
      );
      if (eligibility.kind === 'ABSENT') result = { code: 'SERVER_ABSENT' };
      else if (eligibility.kind === 'AUTHORITY_LOST') result = { code: 'AUTHORITY_LOST' };
      else if (eligibility.kind === 'NOT_ELIGIBLE') {
        result = { code: 'SERVER_NOT_ELIGIBLE', reason: eligibility.reason };
      } else result = { code: 'SERVER_ELIGIBLE' };
    } catch {
      result = { code: 'SERVER_NOT_ELIGIBLE', reason: 'STATUS' };
    } finally {
      clearInterval(renew);
    }
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const now = await dbNow(tx);
      const [currentDef] = await tx
        .select()
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, run.scheduleId))
        .for('share');
      const currentStale =
        currentDef === undefined ||
        currentDef.state !== 'ACTIVE' ||
        currentDef.revision !== run.definitionRevision;
      const ids = currentStale
        ? [run.authorityUserId]
        : [
            ...new Set([run.authorityUserId, currentDef.createdBy, currentDef.authorityUserId]),
          ].sort();
      const currentUsers = await tx
        .select({
          id: users.id,
          role: users.role,
          status: users.status,
          must: users.mustChangePassword,
        })
        .from(users)
        .where(inArray(users.id, ids))
        .orderBy(asc(users.id))
        .for('share');
      const [current] = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.id, run.id),
            eq(schedulerRuns.state, 'RUNNING'),
            eq(schedulerRuns.workerId, run.workerId ?? ''),
            eq(schedulerRuns.generation, run.generation),
            sql`${schedulerRuns.leaseExpiresAt} > clock_timestamp()`,
          ),
        )
        .for('update');
      if (current === undefined || current.leaseExpiresAt === null) return;
      const currentAuthValid =
        !currentStale &&
        ids.every((id) => {
          const row = currentUsers.find((candidate) => candidate.id === id);
          return row !== undefined && row.role === 'ADMIN' && row.status === 'ACTIVE' && !row.must;
        });
      if (currentStale || !currentAuthValid) {
        const reason = currentStale ? 'STALE_DEFINITION' : 'AUTHORITY_LOST';
        await tx
          .update(schedulerRuns)
          .set({
            state: 'CANCELLED',
            reason,
            finishedAt: now,
            leaseExpiresAt: null,
            workerId: null,
            deadlineAt: null,
          })
          .where(eq(schedulerRuns.id, run.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunCancel,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { scheduleId: run.scheduleId, reason },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: { scheduleId: run.scheduleId, state: 'CANCELLED', reason, to: 'CANCELLED' },
          },
          tx,
        );
        return;
      }
      const deadlineExpired =
        current.deadlineAt !== null && current.deadlineAt.getTime() <= now.getTime();
      const clockDiverged = Math.abs(this.nodeNow() - now.getTime()) > 5_000 || !this.clockAligned;
      if (clockDiverged && result.code === 'SERVER_ELIGIBLE') {
        result = { code: 'CLOCK_DIVERGENCE', reason: 'CLOCK_DIVERGENCE' };
      }
      if (deadlineExpired && result.code === 'SERVER_ELIGIBLE') {
        result = { code: 'ATTEMPT_DEADLINE', reason: 'ATTEMPT_DEADLINE' };
      }
      const success = result.code === 'SERVER_ELIGIBLE' && !deadlineExpired && !clockDiverged;
      const retryable =
        !success &&
        !deadlineExpired &&
        result.code !== 'SERVER_ABSENT' &&
        result.code !== 'AUTHORITY_LOST';
      const canRetry =
        retryable &&
        current.attempts < 3 &&
        current.startBy.getTime() > now.getTime() + (RETRY_DELAYS[current.attempts - 1] ?? 60_000);
      if (canRetry) {
        const delay = RETRY_DELAYS[current.attempts - 1] ?? 60_000;
        await tx
          .update(schedulerRuns)
          .set({
            state: 'RETRY_WAIT',
            resultCode: result.code,
            result: { code: result.code, reason: result.reason ?? null },
            reason: result.reason ?? null,
            readyAt: new Date(now.getTime() + delay),
            leaseExpiresAt: null,
            workerId: null,
            deadlineAt: null,
          })
          .where(eq(schedulerRuns.id, run.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunRetry,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: {
              scheduleId: run.scheduleId,
              attempt: current.attempts,
              result: result.code,
            },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: {
              scheduleId: run.scheduleId,
              state: 'RETRY_WAIT',
              result: result.code,
              to: 'RETRY_WAIT',
            },
          },
          tx,
        );
        return;
      } else {
        await tx
          .update(schedulerRuns)
          .set({
            state: success ? 'SUCCEEDED' : 'FAILED',
            resultCode: result.code,
            result: { code: result.code, reason: result.reason ?? null },
            reason: result.reason ?? null,
            finishedAt: now,
            leaseExpiresAt: null,
            workerId: null,
            deadlineAt: null,
          })
          .where(eq(schedulerRuns.id, run.id));
      }
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerRunFinish,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          metadata: { scheduleId: run.scheduleId, result: result.code },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunFinished,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          actor: SYSTEM_ACTOR,
          payload: {
            scheduleId: run.scheduleId,
            result: result.code,
            to: success ? 'SUCCEEDED' : 'FAILED',
          },
        },
        tx,
      );
    });
  }

  private startLeaseRenewal(run: RunRow): NodeJS.Timeout {
    const renew = setInterval(() => {
      void this.renewLease(run).catch(() => undefined);
    }, LEASE_RENEWAL_MS);
    renew.unref();
    return renew;
  }

  protected async renewLease(run: RunRow): Promise<void> {
    if (!(await this.checkClockAlignment())) return;
    await this.db.execute(
      sql`UPDATE scheduler_runs SET lease_expires_at = clock_timestamp() + interval '30 seconds' WHERE id = ${run.id} AND state = 'RUNNING' AND worker_id = ${run.workerId ?? ''} AND generation = ${run.generation} AND lease_expires_at > clock_timestamp() AND deadline_at > clock_timestamp()`,
    );
  }

  private async terminalizeUnstarted(run: RunRow, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [current] = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.id, run.id),
            eq(schedulerRuns.state, 'RUNNING'),
            eq(schedulerRuns.workerId, run.workerId ?? ''),
            eq(schedulerRuns.generation, run.generation),
            sql`${schedulerRuns.leaseExpiresAt} > clock_timestamp()`,
          ),
        )
        .for('update');
      if (current === undefined) return;
      const now = await dbNow(tx);
      await tx
        .update(schedulerRuns)
        .set({
          state: 'CANCELLED',
          reason,
          finishedAt: now,
          leaseExpiresAt: null,
          workerId: null,
          deadlineAt: null,
        })
        .where(eq(schedulerRuns.id, run.id));
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerRunCancel,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          metadata: { scheduleId: run.scheduleId, reason },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          actor: SYSTEM_ACTOR,
          payload: { scheduleId: run.scheduleId, state: 'CANCELLED', reason, to: 'CANCELLED' },
        },
        tx,
      );
    });
  }

  private async settleExpiredBackupRun(
    tx: Tx,
    run: RunRow,
    now: Date,
    allowRetry: boolean,
  ): Promise<boolean> {
    if (
      run.taskType !== 'SERVER_BACKUP' ||
      run.scheduledBackupId === null ||
      run.dispatchPermitAt !== null
    ) {
      return false;
    }
    await lockLifecycle(tx);
    const [backup] = await tx
      .select()
      .from(serverBackups)
      .where(eq(serverBackups.id, run.scheduledBackupId))
      .for('update');
    if (backup === undefined || backup.status !== 'PENDING') return false;
    if (allowRetry) {
      const retryDelay = RETRY_DELAYS[run.attempts - 1] ?? 60_000;
      const canRetry = run.attempts < 3 && run.startBy.getTime() > now.getTime() + retryDelay;
      if (canRetry) {
        await tx
          .update(schedulerRuns)
          .set({
            state: 'RETRY_WAIT',
            reason: 'BACKUP_NOT_DISPATCHED',
            readyAt: new Date(now.getTime() + retryDelay),
            leaseExpiresAt: null,
            workerId: null,
            deadlineAt: null,
          })
          .where(eq(schedulerRuns.id, run.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunRetry,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: {
              scheduleId: run.scheduleId,
              backupId: run.scheduledBackupId,
              reason: 'BACKUP_NOT_DISPATCHED',
              from: 'RUNNING',
              to: 'RETRY_WAIT',
            },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: {
              scheduleId: run.scheduleId,
              backupId: run.scheduledBackupId,
              state: 'RETRY_WAIT',
              reason: 'BACKUP_NOT_DISPATCHED',
              to: 'RETRY_WAIT',
            },
          },
          tx,
        );
        return true;
      }
    }
    const backupUpdated = await tx
      .update(serverBackups)
      .set({
        status: 'FAILED',
        errorCode: 'BACKUP_NOT_DISPATCHED',
        finishedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(serverBackups.id, run.scheduledBackupId), eq(serverBackups.status, 'PENDING')))
      .returning({ id: serverBackups.id });
    if (backupUpdated.length === 0) return true;
    const runUpdated = await tx
      .update(schedulerRuns)
      .set({
        state: 'FAILED',
        reason: 'BACKUP_NOT_DISPATCHED',
        finishedAt: now,
        leaseExpiresAt: null,
        workerId: null,
        deadlineAt: null,
      })
      .where(and(eq(schedulerRuns.id, run.id), eq(schedulerRuns.state, run.state)))
      .returning({ id: schedulerRuns.id });
    if (runUpdated.length === 0) throw new Error('run state changed during backup expiry');
    await this.audit.record(
      {
        actor: SYSTEM_ACTOR,
        action: AUDIT_ACTIONS.schedulerBackupState,
        targetType: AUDIT_TARGET_TYPES.schedulerRun,
        targetId: run.id,
        metadata: {
          scheduleId: run.scheduleId,
          backupId: run.scheduledBackupId,
          from: run.state,
          to: 'FAILED',
          backupFrom: 'PENDING',
          backupTo: 'FAILED',
          reason: 'BACKUP_NOT_DISPATCHED',
        },
      },
      tx,
    );
    await this.events.emit(
      {
        type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
        targetType: AUDIT_TARGET_TYPES.schedulerRun,
        targetId: run.id,
        actor: SYSTEM_ACTOR,
        payload: {
          scheduleId: run.scheduleId,
          backupId: run.scheduledBackupId,
          state: 'FAILED',
          reason: 'BACKUP_NOT_DISPATCHED',
          to: 'FAILED',
        },
      },
      tx,
    );
    return true;
  }

  private async reap(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [control] = await tx
        .select()
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const now = await dbNow(tx);
      if (
        control?.plannerOwnerId !== this.bootId ||
        control.plannerLeaseExpiresAt === null ||
        control.plannerLeaseExpiresAt.getTime() <= now.getTime()
      ) {
        return;
      }
      const expired = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.state, 'RUNNING'),
            or(lte(schedulerRuns.leaseExpiresAt, now), lte(schedulerRuns.deadlineAt, now)),
          ),
        )
        .for('update', { skipLocked: true })
        .limit(8);
      if (expired.length > 0) this.hadWork = true;
      for (const run of expired) {
        if (await this.settleExpiredBackupRun(tx, run, now, true)) continue;
        const deadlineExpired =
          run.deadlineAt !== null && run.deadlineAt.getTime() <= now.getTime();
        const expireReason = deadlineExpired ? 'DEADLINE_EXPIRED' : 'LEASE_EXPIRED';
        const retryDelay = RETRY_DELAYS[run.attempts - 1] ?? 60_000;
        const canRetry = run.attempts < 3 && run.startBy.getTime() > now.getTime() + retryDelay;
        await tx
          .update(schedulerRuns)
          .set({
            state: canRetry ? 'RETRY_WAIT' : 'FAILED',
            reason: expireReason,
            readyAt: canRetry ? new Date(now.getTime() + retryDelay) : run.readyAt,
            finishedAt: canRetry ? null : now,
            leaseExpiresAt: null,
            workerId: null,
          })
          .where(eq(schedulerRuns.id, run.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: canRetry
              ? AUDIT_ACTIONS.schedulerRunRetry
              : AUDIT_ACTIONS.schedulerRunReconcile,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { scheduleId: run.scheduleId, reason: expireReason },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: {
              scheduleId: run.scheduleId,
              state: canRetry ? 'RETRY_WAIT' : 'FAILED',
              reason: expireReason,
              to: canRetry ? 'RETRY_WAIT' : 'FAILED',
            },
          },
          tx,
        );
      }
      const expiredQueued = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT']),
            inArray(
              schedulerRuns.taskType,
              this.backupEnabled() ? ['SERVER_CHECK', 'SERVER_BACKUP'] : ['SERVER_CHECK'],
            ),
            lte(schedulerRuns.startBy, now),
          ),
        )
        .for('update', { skipLocked: true })
        .limit(8);
      for (const run of expiredQueued) {
        if (await this.settleExpiredBackupRun(tx, run, now, false)) continue;
        await tx
          .update(schedulerRuns)
          .set({ state: 'SKIPPED', reason: 'START_BY_EXPIRED', finishedAt: now })
          .where(eq(schedulerRuns.id, run.id));
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerRunSkip,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { scheduleId: run.scheduleId, reason: 'START_BY_EXPIRED' },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: { scheduleId: run.scheduleId, state: 'SKIPPED', reason: 'START_BY_EXPIRED' },
          },
          tx,
        );
      }
    });
  }
}
