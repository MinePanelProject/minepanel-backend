import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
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
  hasActiveExtensionOperation,
  hasActiveFileOperation,
  hasActiveRestore,
  hasAnyActiveBackup,
  hasAnyActiveRestore,
  hasFileEnrollment,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  RconAdmissionService,
  RconStateUnavailableError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { backupAdmissionEnabled } from './scheduler-task-registry';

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
    private readonly admission: RconAdmissionService,
  ) {}

  /** Scheduler permit gate: same 7332/server-lock/idle order as backup admission. */
  private conflictReason(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    serverId: string,
  ): string | null {
    try {
      this.admission.assertTargetIdleInTx(tx, serverId);
      return null;
    } catch (error) {
      if (error instanceof RconTargetBusyError) return 'BACKUP_BUSY';
      if (error instanceof RconStateUnavailableError) return 'BACKUP_STATE_UNAVAILABLE';
      throw error;
    }
  }

  admissionEnabled(): boolean {
    return backupAdmissionEnabled(this.configService);
  }

  stopPermits(): void {
    this.stopping = true;
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.emitAmbiguousGauge('boot');
  }

  private lastGaugeCount: number | null = null;

  private async emitAmbiguousGauge(context: string): Promise<void> {
    const count = await this.ambiguousCount();
    if (count === 0) {
      if (this.lastGaugeCount !== 0) {
        this.logger.debug(`scheduler_backup_ambiguous_unresolved count=0 context=${context}`);
      }
      this.lastGaugeCount = 0;
      return;
    }
    this.lastGaugeCount = count;
    this.logger.warn(`scheduler_backup_ambiguous_unresolved count=${count} context=${context}`);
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

  async skipRun(runId: string, reason: string): Promise<void> {
    await this.finishNoEffect(runId, reason);
  }

  async execute(run: RunRow): Promise<void> {
    if (!this.admissionEnabled()) {
      await this.skipRun(run.id, 'BACKUP_DISABLED');
      return;
    }
    let backupId: string;
    if (run.scheduledBackupId !== null) {
      backupId = run.scheduledBackupId;
    } else {
      let preflight: { ok: true; budget: number } | { ok: false; reason: string };
      try {
        preflight = await this.preflight(run);
      } catch {
        await this.handlePreEffectFailure(run, 'BACKUP_PREFLIGHT_UNAVAILABLE');
        return;
      }
      if (!preflight.ok) {
        await this.skipRun(run.id, preflight.reason);
        return;
      }
      let admitted: { ok: true; backupId: string } | { ok: false; reason: string };
      try {
        admitted = await this.admit(run, preflight);
      } catch {
        await this.handlePreEffectFailure(run, 'BACKUP_ADMISSION_UNAVAILABLE');
        return;
      }
      if (!admitted.ok) {
        await this.skipRun(run.id, admitted.reason);
        return;
      }
      backupId = admitted.backupId;
    }
    let permitted = false;
    try {
      permitted = await this.permit(run.id, backupId, run.workerId, run.generation);
    } catch {
      await this.handlePreEffectFailure(run, 'BACKUP_PERMIT_UNAVAILABLE');
      return;
    }
    if (!permitted) {
      await this.sealPermitRefused(run.id, backupId, run.workerId, run.generation);
      return;
    }
    try {
      await this.send(run.id, backupId, run.workerId, run.generation);
    } catch {
      await this.markAmbiguous(run.id, 'BACKUP_DISPATCH_AMBIGUOUS');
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
    if (server.provider !== 'VANILLA' || server.version !== '1.21.1') {
      return { ok: false, reason: 'SERVER_NOT_ELIGIBLE' };
    }
    const config = readFilesystemConfig(this.configService);
    if (config.helperUrl === null || config.quotaBytes === null) {
      return { ok: false, reason: 'BACKUP_HELPER_UNAVAILABLE' };
    }
    const quiescence = await this.docker.checkBackupQuiescence(run.serverId, server.containerId);
    if (!quiescence.ok) return { ok: false, reason: 'BACKUP_DOCKER_UNAVAILABLE' };
    const health = await this.helper.health();
    await this.assertSourceRoot(health.sourceRoot);
    const capacity = await this.helper.capacity();
    if (capacity.quotaBytes !== config.quotaBytes || capacity.archiveBudgetBytes <= 0) {
      return { ok: false, reason: 'BACKUP_INSUFFICIENT_RESOURCES' };
    }
    return { ok: true, budget: Math.min(BACKUP_ARCHIVE_MAX_BYTES, capacity.archiveBudgetBytes) };
  }

  private async assertSourceRoot(sourceRoot: { device: string; inode: string }): Promise<void> {
    const path = this.configService.get<string>('MC_DATA_PATH');
    if (path === undefined) throw new Error('MC_DATA_PATH missing');
    const stat = await fs.stat(path, { bigint: true });
    if (stat.dev.toString() !== sourceRoot.device || stat.ino.toString() !== sourceRoot.inode) {
      throw new Error('source identity mismatch');
    }
  }

  private async admit(
    run: RunRow,
    preflight: { budget: number },
  ): Promise<{ ok: true; backupId: string } | { ok: false; reason: string }> {
    return this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      if (!this.admissionEnabled()) return { ok: false, reason: 'BACKUP_DISABLED' };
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
      if (!this.admissionEnabled()) return { ok: false, reason: 'BACKUP_DISABLED' };
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, run.serverId);
      const conflict = this.conflictReason(tx, run.serverId);
      if (conflict !== null) return { ok: false, reason: conflict };
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const dbNow = new Date(clock?.now ?? 0);
      if (definition === undefined || current === undefined || current.state !== 'RUNNING') {
        return { ok: false, reason: 'STALE_RUN' };
      }
      if (
        definition.state !== 'ACTIVE' ||
        definition.taskType !== 'SERVER_BACKUP' ||
        definition.revision !== current.definitionRevision ||
        current.taskType !== 'SERVER_BACKUP' ||
        current.workerId !== run.workerId ||
        current.generation !== run.generation ||
        current.leaseExpiresAt === null ||
        current.leaseExpiresAt.getTime() <= dbNow.getTime() ||
        current.startBy.getTime() <= dbNow.getTime() ||
        current.scheduledBackupId !== null
      ) {
        return { ok: false, reason: 'STALE_DEFINITION' };
      }
      const [definitionAuthority] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, definition.authorityUserId))
        .limit(1);
      const [requester] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, current.authorityUserId))
        .limit(1);
      const validAdmin = (row: typeof definitionAuthority): boolean =>
        row !== undefined &&
        row.role === 'ADMIN' &&
        row.status === 'ACTIVE' &&
        !row.mustChangePassword;
      if (!validAdmin(definitionAuthority) || !validAdmin(requester)) {
        return { ok: false, reason: 'AUTHORITY_LOST' };
      }
      const [server] = await tx.select().from(servers).where(eq(servers.id, run.serverId)).limit(1);
      if (
        server === undefined ||
        server.status !== 'STOPPED' ||
        server.provider !== 'VANILLA' ||
        server.version !== '1.21.1'
      )
        return { ok: false, reason: 'SERVER_NOT_ELIGIBLE' };
      if (
        (await hasFileEnrollment(tx, run.serverId)) ||
        (await hasActiveFileOperation(tx, run.serverId)) ||
        (await hasActiveExtensionOperation(tx, run.serverId)) ||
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

  async permit(
    runId: string,
    backupId: string,
    workerId: string | null,
    generation: number,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const [located] = await tx
        .select({ scheduleId: schedulerRuns.scheduleId })
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .limit(1);
      if (located === undefined) return false;
      await tx
        .select({ id: schedulerDefinitions.id })
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, located.scheduleId))
        .for('update');
      const [run] = await tx
        .select()
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .for('update');
      await lockLifecycle(tx);
      if (run === undefined) return false;
      await lockServerRowForUpdate(tx, run.serverId);
      if (this.conflictReason(tx, run.serverId) !== null) return false;
      const [backup] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .for('update');
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const dbNow = new Date(clock?.now ?? 0);
      if (this.stopping || !this.admissionEnabled()) return false;
      if (
        run === undefined ||
        backup === undefined ||
        run.state !== 'RUNNING' ||
        run.scheduledBackupId !== backupId ||
        backup.status !== 'PENDING' ||
        run.workerId === null ||
        run.workerId !== workerId ||
        run.generation !== generation ||
        run.generation === 0 ||
        run.leaseExpiresAt === null ||
        run.startBy.getTime() <= dbNow.getTime() ||
        run.leaseExpiresAt.getTime() <= dbNow.getTime()
      ) {
        return false;
      }
      const [definition] = await tx
        .select()
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, run.scheduleId))
        .for('update');
      const [server] = await tx.select().from(servers).where(eq(servers.id, run.serverId)).limit(1);
      const [admin] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, run.authorityUserId))
        .limit(1);
      const [creator] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, definition.authorityUserId))
        .limit(1);
      const [otherBackup] = await tx
        .select({ id: serverBackups.id })
        .from(serverBackups)
        .where(
          and(
            inArray(serverBackups.status, ['PENDING', 'RUNNING', 'AMBIGUOUS']),
            sql`${serverBackups.id} <> ${backupId}`,
          ),
        )
        .limit(1);
      if (
        definition === undefined ||
        definition.state !== 'ACTIVE' ||
        definition.taskType !== 'SERVER_BACKUP' ||
        definition.revision !== run.definitionRevision ||
        run.taskType !== 'SERVER_BACKUP' ||
        run.handlerVersion !== 1 ||
        server === undefined ||
        backup.containerIdAtClaim !== server.containerId ||
        backup.minecraftVersionAtClaim !== server.version ||
        otherBackup !== undefined ||
        (await hasAnyActiveRestore(tx)) ||
        server.status !== 'STOPPED' ||
        server.provider !== 'VANILLA' ||
        server.version !== '1.21.1' ||
        admin === undefined ||
        admin.role !== 'ADMIN' ||
        admin.status !== 'ACTIVE' ||
        admin.mustChangePassword ||
        creator === undefined ||
        creator.role !== 'ADMIN' ||
        creator.status !== 'ACTIVE' ||
        creator.mustChangePassword ||
        (await hasFileEnrollment(tx, run.serverId)) ||
        (await hasActiveFileOperation(tx, run.serverId)) ||
        (await hasActiveExtensionOperation(tx, run.serverId)) ||
        (await hasActiveRestore(tx, run.serverId))
      ) {
        this.logger.warn(`scheduler.backup.permit_refused run=${runId} code=FRESH_CHECK`);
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

  private retryDelayMs(runId: string, attempts: number): number {
    const base = attempts <= 1 ? 15_000 : 60_000;
    let hash = 2166136261;
    const input = `${runId}:${attempts}`;
    for (let index = 0; index < input.length; index += 1) {
      hash ^= input.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    const jitter = Math.abs(hash) % 5_001;
    return base + jitter;
  }

  private async handlePreEffectFailure(run: RunRow, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const [located] = await tx
        .select({ scheduleId: schedulerRuns.scheduleId })
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, run.id))
        .limit(1);
      if (located !== undefined) {
        await tx
          .select({ id: schedulerDefinitions.id })
          .from(schedulerDefinitions)
          .where(eq(schedulerDefinitions.id, located.scheduleId))
          .for('update');
      }
      const [current] = await tx
        .select()
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, run.id))
        .for('update');
      await lockLifecycle(tx);
      if (
        current === undefined ||
        current.state !== 'RUNNING' ||
        current.workerId !== (run.workerId ?? '') ||
        current.generation !== run.generation
      ) {
        return;
      }
      const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
      const now = new Date(clock?.now ?? 0);
      const delay = this.retryDelayMs(run.id, current.attempts);
      const canRetry = current.attempts < 3 && current.startBy.getTime() > now.getTime() + delay;
      if (canRetry) {
        await tx
          .update(schedulerRuns)
          .set({
            state: 'RETRY_WAIT',
            reason,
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
            metadata: { from: 'RUNNING', to: 'RETRY_WAIT', reason, attempt: current.attempts },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: { from: 'RUNNING', to: 'RETRY_WAIT', reason, attempt: current.attempts },
          },
          tx,
        );
        return;
      }
      if (current.scheduledBackupId !== null) {
        const [backup] = await tx
          .select()
          .from(serverBackups)
          .where(eq(serverBackups.id, current.scheduledBackupId))
          .for('update');
        if (backup === undefined || backup.status !== 'PENDING') return;
        const backupUpdated = await tx
          .update(serverBackups)
          .set({ status: 'FAILED', errorCode: reason, finishedAt: sql`clock_timestamp()` })
          .where(and(eq(serverBackups.id, backup.id), eq(serverBackups.status, 'PENDING')))
          .returning({ id: serverBackups.id });
        if (backupUpdated.length === 0) return;
        const updated = await tx
          .update(schedulerRuns)
          .set({
            state: 'SKIPPED',
            reason,
            finishedAt: sql`clock_timestamp()`,
            leaseExpiresAt: null,
            workerId: null,
            deadlineAt: null,
          })
          .where(
            and(
              eq(schedulerRuns.id, run.id),
              eq(schedulerRuns.state, 'RUNNING'),
              eq(schedulerRuns.workerId, run.workerId ?? ''),
              eq(schedulerRuns.generation, run.generation),
            ),
          )
          .returning({ id: schedulerRuns.id });
        if (updated.length === 0) throw new Error('run state changed during pre-effect seal');
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerBackupState,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: {
              backupId: backup.id,
              from: 'RUNNING',
              to: 'SKIPPED',
              backupFrom: 'PENDING',
              backupTo: 'FAILED',
              reason,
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
            payload: { from: 'RUNNING', to: 'SKIPPED', backupId: backup.id, reason },
          },
          tx,
        );
        return;
      }
      const updated = await tx
        .update(schedulerRuns)
        .set({
          state: 'SKIPPED',
          reason,
          finishedAt: sql`clock_timestamp()`,
          leaseExpiresAt: null,
          workerId: null,
          deadlineAt: null,
        })
        .where(
          and(
            eq(schedulerRuns.id, run.id),
            eq(schedulerRuns.state, 'RUNNING'),
            eq(schedulerRuns.workerId, run.workerId ?? ''),
            eq(schedulerRuns.generation, run.generation),
          ),
        )
        .returning({ id: schedulerRuns.id });
      if (updated.length === 0) return;
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerBackupState,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          metadata: { from: 'RUNNING', to: 'SKIPPED', state: 'SKIPPED', reason },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run.id,
          actor: SYSTEM_ACTOR,
          payload: { from: 'RUNNING', to: 'SKIPPED', reason },
        },
        tx,
      );
    });
  }

  private async sealPermitRefused(
    runId: string,
    backupId: string,
    workerId: string | null,
    generation: number,
    reason = 'BACKUP_PERMIT_REFUSED',
  ): Promise<void> {
    // Lock order: control row -> definition -> run -> lifecycle 7332 -> backup row.
    await this.db.transaction(async (tx) => {
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const [located] = await tx
        .select({ scheduleId: schedulerRuns.scheduleId })
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .limit(1);
      if (located !== undefined) {
        await tx
          .select({ id: schedulerDefinitions.id })
          .from(schedulerDefinitions)
          .where(eq(schedulerDefinitions.id, located.scheduleId))
          .for('update');
      }
      const [run] = await tx
        .select()
        .from(schedulerRuns)
        .where(eq(schedulerRuns.id, runId))
        .for('update');
      await lockLifecycle(tx);
      const [backup] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .for('update');
      if (
        run === undefined ||
        backup === undefined ||
        run.state !== 'RUNNING' ||
        run.workerId !== (workerId ?? '') ||
        run.generation !== generation ||
        backup.status !== 'PENDING'
      ) {
        return;
      }
      const backupUpdated = await tx
        .update(serverBackups)
        .set({
          status: 'FAILED',
          errorCode: reason,
          finishedAt: sql`clock_timestamp()`,
        })
        .where(and(eq(serverBackups.id, backupId), eq(serverBackups.status, 'PENDING')))
        .returning({ id: serverBackups.id });
      if (backupUpdated.length === 0) return;
      const updated = await tx
        .update(schedulerRuns)
        .set({
          state: 'SKIPPED',
          reason,
          finishedAt: sql`clock_timestamp()`,
          leaseExpiresAt: null,
          workerId: null,
          deadlineAt: null,
        })
        .where(
          and(
            eq(schedulerRuns.id, runId),
            eq(schedulerRuns.state, 'RUNNING'),
            eq(schedulerRuns.workerId, workerId ?? ''),
            eq(schedulerRuns.generation, generation),
          ),
        )
        .returning({ id: schedulerRuns.id });
      if (updated.length === 0) throw new Error('run state changed during permit seal');
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerBackupState,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          metadata: {
            backupId,
            from: 'RUNNING',
            to: 'SKIPPED',
            backupFrom: 'PENDING',
            backupTo: 'FAILED',
            reason,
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
          payload: { from: 'RUNNING', to: 'SKIPPED', backupId, reason },
        },
        tx,
      );
    });
  }

  private async send(
    runId: string,
    backupId: string,
    workerId: string | null,
    generation: number,
  ): Promise<void> {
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
    if (
      backup === undefined ||
      run === undefined ||
      run.dispatchPermitAt === null ||
      run.state !== 'AWAITING_DOMAIN' ||
      run.generation !== generation ||
      backup.status !== 'RUNNING' ||
      backup.deadlineAt.getTime() <= Date.now()
    ) {
      return;
    }
    const [clock] = await this.db.execute<{ now: string }>(
      sql`SELECT clock_timestamp()::text AS now`,
    );
    const dbNow = new Date(clock?.now ?? 0);
    if (backup.deadlineAt.getTime() <= dbNow.getTime()) return;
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
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      await lockLifecycle(tx);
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
            or(isNull(schedulerRuns.leaseExpiresAt), lt(schedulerRuns.leaseExpiresAt, now)),
          ),
        )
        .orderBy(schedulerRuns.leaseExpiresAt)
        .limit(8)
        .for('update', { skipLocked: true });
      for (const { run, backup } of rows) {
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
        await this.audit.record(
          {
            actor: SYSTEM_ACTOR,
            action: AUDIT_ACTIONS.schedulerBackupState,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { backupId: backup.id, reason: 'BACKUP_NOT_DISPATCHED' },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: SYSTEM_ACTOR,
            payload: { to: 'SKIPPED', reason: 'BACKUP_NOT_DISPATCHED' },
          },
          tx,
        );
      }
    });
  }

  async reconcile(): Promise<void> {
    const [clock] = await this.db.execute<{ now: string }>(
      sql`SELECT clock_timestamp()::text AS now`,
    );
    const dbNow = new Date(clock?.now ?? 0);
    const rows = await this.db
      .select({ run: schedulerRuns, backup: serverBackups })
      .from(schedulerRuns)
      .innerJoin(serverBackups, eq(serverBackups.id, schedulerRuns.scheduledBackupId))
      .where(eq(schedulerRuns.state, 'AWAITING_DOMAIN'))
      .orderBy(schedulerRuns.domainDeadlineAt)
      .limit(8);
    for (const { run, backup } of rows) {
      if (backup.status === 'SUCCEEDED') {
        await this.finish(run.id, 'SUCCEEDED', 'BACKUP_CREATED');
      } else if (backup.status === 'FAILED') {
        await this.finish(run.id, 'FAILED', 'BACKUP_FAILED');
      } else if (backup.status === 'AMBIGUOUS') {
        await this.markAmbiguous(run.id, 'BACKUP_AMBIGUOUS');
      } else if (
        run.domainDeadlineAt !== null &&
        run.domainDeadlineAt.getTime() <= dbNow.getTime()
      ) {
        await this.markAmbiguous(run.id, 'BACKUP_DOMAIN_DEADLINE');
      }
    }
    await this.emitAmbiguousGauge('reconcile');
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
      const updated = await tx
        .update(schedulerRuns)
        .set({ state, reason, finishedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schedulerRuns.id, runId),
            inArray(schedulerRuns.state, ['RUNNING', 'AWAITING_DOMAIN']),
          ),
        )
        .returning({ id: schedulerRuns.id });
      if (updated.length === 0) return;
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

  async markAmbiguous(runId: string, reason: string): Promise<void> {
    this.logger.error(`scheduler.backup.ambiguous run=${runId} reason=${reason}`);
    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(schedulerRuns)
        .set({ state: 'AMBIGUOUS', reason, finishedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schedulerRuns.id, runId),
            inArray(schedulerRuns.state, ['RUNNING', 'AWAITING_DOMAIN']),
          ),
        )
        .returning({ id: schedulerRuns.id, backupId: schedulerRuns.scheduledBackupId });
      if (updated === undefined || updated.backupId === null) return;
      await tx
        .update(serverBackups)
        .set({ status: 'AMBIGUOUS', errorCode: reason })
        .where(
          and(
            eq(serverBackups.id, updated.backupId),
            inArray(serverBackups.status, ['PENDING', 'RUNNING']),
          ),
        );
      await this.audit.record(
        {
          actor: SYSTEM_ACTOR,
          action: AUDIT_ACTIONS.schedulerBackupAmbiguous,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          metadata: { reason },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: runId,
          actor: SYSTEM_ACTOR,
          payload: { to: 'AMBIGUOUS', reason },
        },
        tx,
      );
    });
    await this.emitAmbiguousGauge('transition');
  }
}
