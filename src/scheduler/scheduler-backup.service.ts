import crypto from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  schedulerControl,
  schedulerDefinitions,
  schedulerRuns,
  serverBackups,
  servers,
  users,
} from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import { formatHelperDeadline } from 'src/filesystem/backup-deadline';
import {
  BACKUP_ARCHIVE_MAX_BYTES,
  BACKUP_DURATION_MS,
  BACKUP_ENTRIES_MAX,
  BACKUP_FILE_MAX_BYTES,
  BACKUP_SOURCE_MAX_BYTES,
} from 'src/filesystem/backups.service';
import { readFilesystemConfig } from 'src/filesystem/filesystem-config';
import { HelperClient } from 'src/filesystem/helper-client';
import {
  hasActiveBackup,
  hasActiveFileOperation,
  hasActiveRestore,
  hasAnyActiveBackup,
  hasAnyActiveRestore,
  hasFileEnrollment,
  lockLifecycle,
} from 'src/servers/lifecycle-fence';
import { SystemEventsService } from 'src/system-events/system-events.service';

type RunRow = typeof schedulerRuns.$inferSelect;
const DOMAIN_DEADLINE_MS = BACKUP_DURATION_MS;

@Injectable()
export class SchedulerBackupService {
  private readonly logger = new Logger(SchedulerBackupService.name);
  private stopping = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly docker: DockerService,
    private readonly helper: HelperClient,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
  ) {}

  stopPermits(): void {
    this.stopping = true;
  }

  async ambiguousCount(): Promise<number> {
    const [row] = await this.db
      .select({ value: sql<number>`count(*)` })
      .from(schedulerRuns)
      .where(
        and(eq(schedulerRuns.state, 'AMBIGUOUS'), eq(schedulerRuns.taskType, 'SERVER_BACKUP')),
      );
    return Number(row?.value ?? 0);
  }

  async execute(run: RunRow): Promise<void> {
    try {
      const preflight = await this.preflight(run);
      if (!preflight.ok) {
        await this.finishNoEffect(run.id, preflight.reason);
        return;
      }
      const admitted = await this.admit(run, preflight);
      if (!admitted.ok) {
        await this.finishNoEffect(run.id, admitted.reason);
        return;
      }
      const permit = await this.permit(run.id, admitted.backupId);
      if (!permit) return;
      await this.send(run.id, admitted.backupId);
    } catch {
      await this.markAmbiguous(run.id, 'BACKUP_DOMAIN_ERROR');
    }
  }

  private async preflight(
    run: RunRow,
  ): Promise<{ ok: true; budget: number } | { ok: false; reason: string }> {
    const [server] = await this.db
      .select()
      .from(servers)
      .where(eq(servers.id, run.serverId))
      .limit(1);
    if (server === undefined) return { ok: false, reason: 'SERVER_ABSENT' };
    if (server.status !== 'STOPPED') return { ok: false, reason: 'SERVER_NOT_STOPPED' };
    const config = readFilesystemConfig(this.configService);
    if (config.helperUrl === null || config.quotaBytes === null) {
      return { ok: false, reason: 'BACKUP_HELPER_UNAVAILABLE' };
    }
    const quiescence = await this.docker.checkBackupQuiescence(run.serverId, server.containerId);
    if (!quiescence.ok) return { ok: false, reason: 'BACKUP_DOCKER_UNAVAILABLE' };
    const capacity = await this.helper.capacity();
    if (capacity.quotaBytes !== config.quotaBytes || capacity.archiveBudgetBytes <= 0) {
      return { ok: false, reason: 'BACKUP_INSUFFICIENT_RESOURCES' };
    }
    return { ok: true, budget: Math.min(BACKUP_ARCHIVE_MAX_BYTES, capacity.archiveBudgetBytes) };
  }

  private async admit(
    run: RunRow,
    preflight: { budget: number },
  ): Promise<{ ok: true; backupId: string } | { ok: false; reason: string }> {
    return this.db.transaction(async (tx) => {
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const [definition] = await tx
        .select()
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, run.scheduleId))
        .for('update');
      const [current] = await tx
        .select()
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, run.id))
        .for('update');
      await lockLifecycle(tx);
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const dbNow = new Date(clock?.now ?? 0);
      if (definition === undefined || current === undefined || current.state !== 'RUNNING') {
        return { ok: false, reason: 'STALE_RUN' };
      }
      if (
        definition.state !== 'ACTIVE' ||
        definition.taskType !== 'SERVER_BACKUP' ||
        definition.revision !== current.definitionRevision ||
        current.scheduledBackupId !== null
      ) {
        return { ok: false, reason: 'STALE_DEFINITION' };
      }
      const [admin] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, current.authorityUserId))
        .limit(1);
      if (
        admin === undefined ||
        admin.role !== 'ADMIN' ||
        admin.status !== 'ACTIVE' ||
        admin.mustChangePassword
      ) {
        return { ok: false, reason: 'AUTHORITY_LOST' };
      }
      const [server] = await tx.select().from(servers).where(eq(servers.id, run.serverId)).limit(1);
      if (server === undefined || server.status !== 'STOPPED')
        return { ok: false, reason: 'SERVER_NOT_STOPPED' };
      if (
        (await hasFileEnrollment(tx, run.serverId)) ||
        (await hasActiveFileOperation(tx, run.serverId)) ||
        (await hasActiveBackup(tx, run.serverId)) ||
        (await hasActiveRestore(tx, run.serverId)) ||
        (await hasAnyActiveBackup(tx)) ||
        (await hasAnyActiveRestore(tx))
      ) {
        return { ok: false, reason: 'BACKUP_BUSY' };
      }
      const [recent] = await tx
        .select({ id: schedulerRuns.id })
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.serverId, run.serverId),
            eq(schedulerRuns.taskType, 'SERVER_BACKUP'),
            gt(schedulerRuns.backupAdmittedAt, new Date(dbNow.getTime() - 23 * 60 * 60_000)),
          ),
        )
        .limit(1);
      if (recent !== undefined) return { ok: false, reason: 'BACKUP_COOLDOWN' };
      const backupId = crypto.randomUUID();
      const deadlineAt = new Date(dbNow.getTime() + DOMAIN_DEADLINE_MS);
      await tx.insert(serverBackups).values({
        id: backupId,
        serverId: run.serverId,
        actorId: current.authorityUserId,
        requestId: null,
        idempotencyKey: crypto.randomUUID(),
        containerIdAtClaim: server.containerId,
        minecraftVersionAtClaim: server.version,
        archiveBudgetBytes: preflight.budget,
        status: 'PENDING',
        deadlineAt,
      });
      await tx
        .update(schedulerRuns)
        .set({ scheduledBackupId: backupId, backupAdmittedAt: dbNow })
        .where(eq(schedulerRuns.id, run.id));
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerRunClaim,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          metadata: { backupId, task: 'SERVER_BACKUP' },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          actor: SYSTEM_ACTOR,
          payload: { to: 'RUNNING', backupId, task: 'SERVER_BACKUP' },
        },
        tx,
      );
      return { ok: true, backupId };
    });
  }

  private async permit(runId: string, backupId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .for('update');
      const [backup] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .for('update');
      await lockLifecycle(tx);
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const dbNow = new Date(clock?.now ?? 0);
      if (this.stopping) return false;
      if (
        run === undefined ||
        backup === undefined ||
        run.state !== 'RUNNING' ||
        run.scheduledBackupId !== backupId ||
        backup.status !== 'PENDING' ||
        run.workerId === null ||
        run.generation === 0 ||
        run.leaseExpiresAt === null ||
        run.startBy.getTime() <= dbNow.getTime() ||
        run.leaseExpiresAt.getTime() <= dbNow.getTime()
      ) {
        return false;
      }
      const now = dbNow;
      await tx
        .update(serverBackups)
        .set({ status: 'RUNNING', startedAt: now })
        .where(and(eq(serverBackups.id, backupId), eq(serverBackups.status, 'PENDING')));
      await tx
        .update(schedulerRuns)
        .set({
          state: 'AWAITING_DOMAIN',
          dispatchPermitAt: now,
          domainDeadlineAt: new Date(now.getTime() + DOMAIN_DEADLINE_MS),
          leaseExpiresAt: null,
          workerId: null,
        })
        .where(and(eq(schedulerRuns.id, runId), eq(schedulerRuns.state, 'RUNNING')));
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerBackupState,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          metadata: { backupId, permit: true },
        },
        tx,
      );
      return true;
    });
  }

  private async send(runId: string, backupId: string): Promise<void> {
    const [backup] = await this.db
      .select()
      .from(serverBackups)
      .where(eq(serverBackups.id, backupId))
      .limit(1);
    const [run] = await this.db
      .select()
      .from(schedulerRuns)
      .where(eq(schedulerRuns.id, runId))
      .limit(1);
    if (backup === undefined || run === undefined || run.dispatchPermitAt === null) return;
    try {
      await this.helper.create({
        serverId: backup.serverId,
        backupId,
        minecraftVersion: backup.minecraftVersionAtClaim,
        deadlineAt: formatHelperDeadline(backup.deadlineAt),
        limits: {
          archiveBytes: backup.archiveBudgetBytes,
          sourceBytes: BACKUP_SOURCE_MAX_BYTES,
          entries: BACKUP_ENTRIES_MAX,
          fileBytes: BACKUP_FILE_MAX_BYTES,
          durationMs: BACKUP_DURATION_MS,
        },
      });
    } catch {
      await this.markAmbiguous(runId, 'BACKUP_DISPATCH_AMBIGUOUS');
    }
  }

  async sealPendingWithoutPermit(): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const now = new Date(clock?.now ?? 0);
      const rows = await tx
        .select({ run: schedulerRuns, backup: serverBackups })
        .from(schedulerRuns)
        .innerJoin(serverBackups, eq(serverBackups.id, schedulerRuns.scheduledBackupId))
        .where(
          and(
            eq(schedulerRuns.taskType, 'SERVER_BACKUP'),
            eq(schedulerRuns.state, 'RUNNING'),
            isNull(schedulerRuns.dispatchPermitAt),
            eq(serverBackups.status, 'PENDING'),
          ),
        )
        .limit(8)
        .for('update', { skipLocked: true });
      for (const { run, backup } of rows) {
        await lockLifecycle(tx);
        const [fresh] = await tx
          .select({ run: schedulerRuns, backup: serverBackups })
          .from(schedulerRuns)
          .innerJoin(serverBackups, eq(serverBackups.id, schedulerRuns.scheduledBackupId))
          .where(and(eq(schedulerRuns.id, run.id), eq(serverBackups.id, backup.id)))
          .for('update');
        if (
          fresh === undefined ||
          fresh.run.state !== 'RUNNING' ||
          fresh.run.dispatchPermitAt !== null ||
          fresh.backup.status !== 'PENDING' ||
          (fresh.run.leaseExpiresAt !== null && fresh.run.leaseExpiresAt.getTime() > now.getTime())
        ) {
          continue;
        }
        await tx
          .update(serverBackups)
          .set({ status: 'FAILED', errorCode: 'BACKUP_NOT_DISPATCHED', finishedAt: now })
          .where(and(eq(serverBackups.id, backup.id), eq(serverBackups.status, 'PENDING')));
        await tx
          .update(schedulerRuns)
          .set({ state: 'SKIPPED', reason: 'BACKUP_NOT_DISPATCHED', finishedAt: now })
          .where(and(eq(schedulerRuns.id, run.id), eq(schedulerRuns.state, 'RUNNING')));
      }
    });
  }

  async reconcile(): Promise<void> {
    const rows = await this.db
      .select({ run: schedulerRuns, backup: serverBackups })
      .from(schedulerRuns)
      .innerJoin(serverBackups, eq(serverBackups.id, schedulerRuns.scheduledBackupId))
      .where(eq(schedulerRuns.state, 'AWAITING_DOMAIN'))
      .limit(8);
    for (const { run, backup } of rows) {
      if (backup.status === 'SUCCEEDED') {
        await this.finish(run.id, 'SUCCEEDED', 'BACKUP_CREATED');
      } else if (backup.status === 'FAILED') {
        await this.finish(run.id, 'FAILED', 'BACKUP_FAILED');
      } else if (backup.status === 'AMBIGUOUS') {
        await this.markAmbiguous(run.id, 'BACKUP_AMBIGUOUS');
      } else if (run.domainDeadlineAt !== null && run.domainDeadlineAt.getTime() <= Date.now()) {
        await this.markAmbiguous(run.id, 'BACKUP_DOMAIN_DEADLINE');
      }
    }
  }

  private async finishNoEffect(runId: string, reason: string): Promise<void> {
    const [current] = await this.db
      .select({ linked: schedulerRuns.scheduledBackupId })
      .from(schedulerRuns)
      .where(eq(schedulerRuns.id, runId))
      .limit(1);
    if (current?.linked !== null && current?.linked !== undefined) return;
    await this.finish(runId, 'SKIPPED', reason);
  }

  private async finish(
    runId: string,
    state: 'SUCCEEDED' | 'FAILED' | 'SKIPPED',
    reason: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(schedulerRuns)
        .set({ state, reason, finishedAt: new Date() })
        .where(
          and(
            eq(schedulerRuns.id, runId),
            inArray(schedulerRuns.state, ['RUNNING', 'AWAITING_DOMAIN']),
          ),
        );
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerBackupState,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          metadata: { state, reason },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          actor: SYSTEM_ACTOR,
          payload: { to: state, reason },
        },
        tx,
      );
    });
  }

  private async markAmbiguous(runId: string, reason: string): Promise<void> {
    this.logger.error('scheduler.backup.ambiguous');
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ backupId: schedulerRuns.scheduledBackupId })
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .for('update');
      if (row?.backupId !== null && row?.backupId !== undefined) {
        await tx
          .update(serverBackups)
          .set({ status: 'AMBIGUOUS', errorCode: reason })
          .where(eq(serverBackups.id, row.backupId));
      }
      await tx
        .update(schedulerRuns)
        .set({ state: 'AMBIGUOUS', reason, finishedAt: new Date() })
        .where(
          and(
            eq(schedulerRuns.id, runId),
            inArray(schedulerRuns.state, ['RUNNING', 'AWAITING_DOMAIN']),
          ),
        );
    });
  }
}
