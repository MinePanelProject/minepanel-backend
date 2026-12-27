import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverBackups, servers, users } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import { ExtensionsFenceService } from 'src/extensions/extensions-fence.service';
import {
  assertNoActiveFileOperation,
  type FenceTx,
  hasAnyActiveFileOperation,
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
import type { ServerPrincipal } from 'src/servers/server-access';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  BackupBusyError,
  BackupDockerUnavailableError,
  BackupForbiddenError,
  BackupHelperUnavailableError,
  BackupInsufficientResourcesError,
  BackupNotFoundError,
  BackupNotStoppedError,
  BackupRateLimitedError,
  BackupStateUnavailableError,
  BackupValidationError,
} from './backup.errors';
import { formatHelperDeadline } from './backup-deadline';
import type { BackupStatusPayload } from './backup-protocol';
import { readFilesystemConfig } from './filesystem-config';
import { HelperClient } from './helper-client';

export const BACKUP_ARCHIVE_MAX_BYTES = 10_000_000_000;
export const BACKUP_SOURCE_MAX_BYTES = 30_000_000_000;
export const BACKUP_ENTRIES_MAX = 100_000;
export const BACKUP_FILE_MAX_BYTES = 2 * 1024 ** 3;
export const BACKUP_DURATION_MS = 30 * 60 * 1000;

const POLL_INTERVAL_MS = 2_000;

type BackupFinalizeFrom = Array<'PENDING' | 'RUNNING' | 'AMBIGUOUS'>;

const isFinalizable = (
  status: typeof serverBackups.$inferSelect.status,
): status is 'PENDING' | 'RUNNING' | 'AMBIGUOUS' =>
  status === 'PENDING' || status === 'RUNNING' || status === 'AMBIGUOUS';

type BackupRuntimeConfig = { quotaBytes: number };

export type BackupSummary = {
  backupId: string;
  serverId: string;
  status: string;
  archiveBytes: number | null;
  sourceBytes: number | null;
  entries: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
};

const toSummary = (row: typeof serverBackups.$inferSelect): BackupSummary => ({
  backupId: row.id,
  serverId: row.serverId,
  status: row.status,
  archiveBytes: row.archiveBytes,
  sourceBytes: row.sourceBytes,
  entries: row.entryCount,
  createdAt: row.createdAt.toISOString(),
  startedAt: row.startedAt?.toISOString() ?? null,
  finishedAt: row.finishedAt?.toISOString() ?? null,
  error: row.errorCode,
});

const mapQuiescenceError = (code: string): Error => {
  if (code === 'DOCKER_UNAVAILABLE') return new BackupDockerUnavailableError();
  if (code === 'NOT_STOPPED') return new BackupNotStoppedError();
  return new BackupStateUnavailableError();
};

@Injectable()
export class BackupsService implements OnModuleInit {
  private readonly inFlight = new Set<string>();
  private stopped = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly serversService: ServersService,
    private readonly dockerService: DockerService,
    private readonly helperClient: HelperClient,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
    private readonly admission: RconAdmissionService,
    @Optional() private readonly extensionsFence?: ExtensionsFenceService,
  ) {}

  private assertTargetIdle(tx: FenceTx, serverId: string): void {
    try {
      this.admission.assertTargetIdleInTx(tx, serverId);
    } catch (error) {
      if (error instanceof RconTargetBusyError) throw new BackupBusyError();
      if (error instanceof RconStateUnavailableError) throw new BackupStateUnavailableError();
      throw error;
    }
  }

  async onModuleInit(): Promise<void> {
    const config = readFilesystemConfig(this.configService);
    try {
      const rows = await this.db
        .select()
        .from(serverBackups)
        .where(inArray(serverBackups.status, ['PENDING', 'RUNNING']));

      for (const row of rows) {
        if (row.status === 'PENDING') {
          await this.finalizeFailure(row.id, 'DISPATCH_ABORTED', ['PENDING']);
          continue;
        }

        if (config.helperUrl !== null && config.tokenFile !== null) {
          try {
            const status = await this.helperClient.status(row.serverId, row.id);
            if (status?.state === 'SUCCEEDED') {
              await this.finalizeSuccess(row.id, status, ['AMBIGUOUS', 'RUNNING']);
              continue;
            }
            if (status?.state === 'FAILED') {
              await this.finalizeFailure(row.id, status.error ?? 'IO_FAILED', [
                'AMBIGUOUS',
                'RUNNING',
              ]);
              continue;
            }
          } catch {
            Logger.warn('Backup recovery could not query the helper', 'BackupsService');
          }
        }

        await this.finalizeAmbiguous(row.id);
      }
    } catch {
      Logger.warn('Backup recovery could not run', 'BackupsService');
    }
  }

  private assertConfig(): BackupRuntimeConfig {
    const config = readFilesystemConfig(this.configService);
    if (config.invalidFlag) throw new BackupStateUnavailableError();
    if (config.helperUrl === null || config.tokenFile === null || config.quotaBytes === null) {
      throw new BackupHelperUnavailableError();
    }
    return { quotaBytes: config.quotaBytes };
  }

  private async assertFreshAdmin(userId: string): Promise<void> {
    let row: { role: string; status: string; mustChangePassword: boolean } | undefined;
    try {
      [row] = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    } catch {
      throw new BackupStateUnavailableError();
    }

    if (
      row === undefined ||
      row.role !== 'ADMIN' ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword
    ) {
      throw new BackupForbiddenError();
    }
  }

  private async loadVisible(serverId: string, principal: ServerPrincipal) {
    const server = await this.serversService.findVisibleServerForConsole(serverId, principal);
    if (server === null) throw new BackupNotFoundError();
    return server;
  }

  async list(
    principal: ServerPrincipal,
    serverId: string,
    limit: number,
    offset: number,
  ): Promise<{ data: BackupSummary[]; total: number }> {
    await this.loadVisible(serverId, principal);
    await this.assertFreshAdmin(principal.id);

    const [rows, totalRows] = await Promise.all([
      this.db
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.serverId, serverId))
        .orderBy(desc(serverBackups.createdAt), desc(serverBackups.id))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ value: count() })
        .from(serverBackups)
        .where(eq(serverBackups.serverId, serverId)),
    ]);

    return { data: rows.map(toSummary), total: Number(totalRows[0]?.value ?? 0) };
  }

  async get(
    principal: ServerPrincipal,
    serverId: string,
    backupId: string,
  ): Promise<BackupSummary> {
    await this.loadVisible(serverId, principal);
    await this.assertFreshAdmin(principal.id);

    const [row] = await this.db
      .select()
      .from(serverBackups)
      .where(and(eq(serverBackups.serverId, serverId), eq(serverBackups.id, backupId)))
      .limit(1);

    if (row === undefined) throw new BackupNotFoundError();
    return toSummary(row);
  }

  async create(
    principal: ServerPrincipal,
    serverId: string,
    idempotencyKey: string,
    requestId: string | null,
  ): Promise<BackupSummary> {
    const { quotaBytes } = this.assertConfig();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(idempotencyKey)
    ) {
      throw new BackupValidationError();
    }
    const server = await this.loadVisible(serverId, principal);
    await this.assertFreshAdmin(principal.id);
    const enrolled = await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const present = await hasFileEnrollment(tx, serverId);
      if (present) {
        await this.audit.record(
          {
            actor: userActor(principal.id),
            action: AUDIT_ACTIONS.serverFsDispatch,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'FAILURE',
            metadata: { reason: 'FILE_ENROLLMENT_ACTIVE' },
          },
          tx,
        );
      }
      return present;
    });
    if (enrolled) {
      throw new ConflictException({
        error: 'FileEnrollmentActive',
        message: 'The server is enrolled for filesystem writes',
      });
    }

    const replayed = await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [existing] = await tx
        .select()
        .from(serverBackups)
        .where(
          and(
            eq(serverBackups.serverId, serverId),
            eq(serverBackups.actorId, principal.id),
            eq(serverBackups.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);
      return existing;
    });
    if (replayed !== undefined) return toSummary(replayed);

    const extensionCustody = await this.extensionsFence?.assertBackupCustody(serverId);

    if (server.status !== 'STOPPED') throw new BackupNotStoppedError();

    const quiescence = await this.dockerService.checkBackupQuiescence(serverId, server.containerId);
    if (!quiescence.ok) throw mapQuiescenceError(quiescence.code);

    const health = await this.helperClient.health();
    await this.assertSourceRoot(health.sourceRoot);

    const capacity = await this.helperClient.capacity();
    if (capacity.quotaBytes !== quotaBytes) throw new BackupHelperUnavailableError();
    if (capacity.archiveBudgetBytes <= 0) throw new BackupInsufficientResourcesError();

    const budget = Math.min(BACKUP_ARCHIVE_MAX_BYTES, capacity.archiveBudgetBytes, quotaBytes);
    if (budget <= 0) throw new BackupInsufficientResourcesError();

    const deadlineAt = new Date(Date.now() + BACKUP_DURATION_MS);
    const backupId = crypto.randomUUID();

    const admitted = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      await assertNoActiveFileOperation(tx, serverId);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertBackupInTx(tx, serverId, extensionCustody);
      }
      if (await hasFileEnrollment(tx, serverId)) {
        await this.audit.record(
          {
            actor: userActor(principal.id),
            action: AUDIT_ACTIONS.serverFsDispatch,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'FAILURE',
            metadata: { reason: 'FILE_ENROLLMENT_ACTIVE' },
          },
          tx,
        );
        return { refusal: true as const };
      }

      const [freshUser] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, principal.id))
        .limit(1);
      if (
        freshUser === undefined ||
        freshUser.role !== 'ADMIN' ||
        freshUser.status !== 'ACTIVE' ||
        freshUser.mustChangePassword
      ) {
        throw new BackupForbiddenError();
      }

      const [freshServer] = await tx
        .select({
          status: servers.status,
          containerId: servers.containerId,
          version: servers.version,
        })
        .from(servers)
        .where(eq(servers.id, serverId))
        .limit(1);
      if (freshServer === undefined) throw new BackupNotFoundError();
      if (freshServer.status !== 'STOPPED') throw new BackupNotStoppedError();

      const [existing] = await tx
        .select()
        .from(serverBackups)
        .where(
          and(
            eq(serverBackups.serverId, serverId),
            eq(serverBackups.actorId, principal.id),
            eq(serverBackups.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);
      if (existing !== undefined) return { refusal: false as const, backup: existing };

      const [active] = await tx
        .select({ id: serverBackups.id })
        .from(serverBackups)
        .where(inArray(serverBackups.status, ['PENDING', 'RUNNING', 'AMBIGUOUS']))
        .limit(1);
      if (
        active !== undefined ||
        (await hasAnyActiveRestore(tx)) ||
        (await hasAnyActiveFileOperation(tx))
      ) {
        throw new BackupRateLimitedError();
      }

      const [row] = await tx
        .insert(serverBackups)
        .values({
          id: backupId,
          serverId,
          actorId: principal.id,
          requestId,
          idempotencyKey,
          containerIdAtClaim: freshServer.containerId,
          minecraftVersionAtClaim: freshServer.version,
          archiveBudgetBytes: budget,
          status: 'PENDING',
          deadlineAt,
        })
        .returning();

      const actor = userActor(principal.id);
      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.serverFsDispatch,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          outcome: 'SUCCESS',
          metadata: { backupId },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverBackupStatusChanged,
          actor,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          payload: { backupId, from: null, to: 'PENDING' },
        },
        tx,
      );

      return { refusal: false as const, backup: row };
    });

    if (admitted.refusal) {
      throw new ConflictException({
        error: 'FileEnrollmentActive',
        message: 'The server is enrolled for filesystem writes',
      });
    }
    const admittedBackup = admitted.backup;
    if (admittedBackup.status === 'PENDING' && !this.inFlight.has(admittedBackup.id)) {
      this.inFlight.add(admittedBackup.id);
      void this.run(admittedBackup.id)
        .catch(() => undefined)
        .finally(() => this.inFlight.delete(admittedBackup.id));
    }

    return toSummary(admittedBackup);
  }

  private async assertSourceRoot(sourceRoot: { device: string; inode: string }): Promise<void> {
    const mcDataPath = this.configService.get<string>('MC_DATA_PATH');
    if (!mcDataPath) throw new BackupStateUnavailableError();
    try {
      const stat = await fs.stat(mcDataPath, { bigint: true });
      if (stat.dev.toString() !== sourceRoot.device || stat.ino.toString() !== sourceRoot.inode) {
        throw new BackupHelperUnavailableError();
      }
    } catch (error) {
      if (error instanceof BackupHelperUnavailableError) throw error;
      throw new BackupStateUnavailableError();
    }
  }

  private async run(backupId: string): Promise<void> {
    if (this.stopped) return;
    const [row] = await this.db
      .select()
      .from(serverBackups)
      .where(eq(serverBackups.id, backupId))
      .limit(1);
    if (row === undefined || row.status !== 'PENDING') return;

    const started = await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [updated] = await tx
        .update(serverBackups)
        .set({ status: 'RUNNING', startedAt: new Date(), updatedAt: sql`now()` })
        .where(and(eq(serverBackups.id, backupId), eq(serverBackups.status, 'PENDING')))
        .returning();
      return updated;
    });
    if (started === undefined) return;

    if (this.extensionsFence !== undefined) {
      try {
        await this.extensionsFence.assertBackupCustody(row.serverId);
      } catch {
        await this.finalizeFailure(backupId, 'EXTENSION_REFUSED', ['RUNNING']);
        return;
      }
    }

    let status: BackupStatusPayload;
    try {
      status = await this.helperClient.create({
        serverId: row.serverId,
        backupId: row.id,
        minecraftVersion: row.minecraftVersionAtClaim,
        deadlineAt: formatHelperDeadline(row.deadlineAt),
        limits: {
          archiveBytes: row.archiveBudgetBytes,
          sourceBytes: BACKUP_SOURCE_MAX_BYTES,
          entries: BACKUP_ENTRIES_MAX,
          fileBytes: BACKUP_FILE_MAX_BYTES,
          durationMs: BACKUP_DURATION_MS,
        },
      });
    } catch {
      await this.finalizeAmbiguous(backupId);
      return;
    }

    while (status.state === 'RUNNING') {
      if (this.stopped || Date.now() >= row.deadlineAt.getTime()) {
        try {
          await this.helperClient.cancel(row.serverId, row.id);
        } catch {
          await this.finalizeAmbiguous(backupId);
          return;
        }
        await this.finalizeAmbiguous(backupId);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      try {
        const next = await this.helperClient.status(row.serverId, row.id);
        if (next === null) {
          await this.finalizeAmbiguous(backupId);
          return;
        }
        status = next;
      } catch {
        await this.finalizeAmbiguous(backupId);
        return;
      }
    }

    if (status.state === 'SUCCEEDED') {
      await this.finalizeSuccess(backupId, status);
      return;
    }
    if (status.state === 'FAILED') {
      await this.finalizeFailure(backupId, status.error ?? 'IO_FAILED');
      return;
    }
    await this.finalizeAmbiguous(backupId);
  }

  private async finalizeSuccess(
    backupId: string,
    status: {
      manifest: {
        archiveBytes: number;
        sourceBytes: number;
        largestFileBytes: number;
        entries: number;
        sha256: string;
      } | null;
      manifestSha256: string | null;
      error: string | null;
    },
    from: BackupFinalizeFrom = ['RUNNING'],
  ): Promise<void> {
    if (status.manifest === null || status.manifestSha256 === null) {
      await this.finalizeAmbiguous(backupId);
      return;
    }
    const manifest = status.manifest;

    await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [current] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .limit(1);
      if (current === undefined || !isFinalizable(current.status)) return;
      if (!from.includes(current.status)) return;

      const invalid =
        manifest.archiveBytes > current.archiveBudgetBytes ||
        manifest.sourceBytes > BACKUP_SOURCE_MAX_BYTES ||
        manifest.largestFileBytes > BACKUP_FILE_MAX_BYTES ||
        manifest.entries > BACKUP_ENTRIES_MAX;
      if (invalid) {
        const [ambiguous] = await tx
          .update(serverBackups)
          .set({
            status: 'AMBIGUOUS',
            errorCode: 'MANIFEST_MISMATCH',
            updatedAt: sql`now()`,
          })
          .where(and(eq(serverBackups.id, backupId), inArray(serverBackups.status, from)))
          .returning();
        if (ambiguous !== undefined) {
          await this.recordTerminalAudit(
            tx,
            ambiguous,
            'FAILURE',
            'MANIFEST_MISMATCH',
            current.status,
          );
        }
        return;
      }

      const [row] = await tx
        .update(serverBackups)
        .set({
          status: 'SUCCEEDED',
          finishedAt: new Date(),
          updatedAt: sql`now()`,
          archiveBytes: manifest.archiveBytes,
          sourceBytes: manifest.sourceBytes,
          largestFileBytes: manifest.largestFileBytes,
          entryCount: manifest.entries,
          archiveSha256: manifest.sha256,
          manifestSha256: status.manifestSha256,
          errorCode: null,
        })
        .where(and(eq(serverBackups.id, backupId), inArray(serverBackups.status, from)))
        .returning();
      if (row === undefined) return;
      await this.recordTerminalAudit(tx, row, 'SUCCESS', null, current.status);
    });
  }

  private async finalizeFailure(
    backupId: string,
    code: string,
    from: BackupFinalizeFrom = ['RUNNING'],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [current] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .limit(1);
      if (current === undefined || !isFinalizable(current.status)) return;
      if (!from.includes(current.status)) return;
      const [row] = await tx
        .update(serverBackups)
        .set({ status: 'FAILED', errorCode: code, finishedAt: new Date(), updatedAt: sql`now()` })
        .where(and(eq(serverBackups.id, backupId), inArray(serverBackups.status, from)))
        .returning();
      if (row === undefined) return;
      await this.recordTerminalAudit(tx, row, 'FAILURE', code, current.status);
    });
  }

  private async finalizeAmbiguous(backupId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [current] = await tx
        .select()
        .from(serverBackups)
        .where(eq(serverBackups.id, backupId))
        .limit(1);
      if (current === undefined || current.status !== 'RUNNING') return;
      const [row] = await tx
        .update(serverBackups)
        .set({ status: 'AMBIGUOUS', errorCode: 'OUTCOME_UNKNOWN', updatedAt: sql`now()` })
        .where(and(eq(serverBackups.id, backupId), eq(serverBackups.status, 'RUNNING')))
        .returning();
      if (row === undefined) return;
      await this.recordTerminalAudit(tx, row, 'FAILURE', 'OUTCOME_UNKNOWN', current.status);
    });
  }

  private async recordTerminalAudit(
    tx: FenceTx,
    row: typeof serverBackups.$inferSelect,
    outcome: 'SUCCESS' | 'FAILURE',
    errorCode: string | null,
    fromState: string,
  ): Promise<void> {
    const actor = userActor(row.actorId);
    await this.audit.record(
      {
        actor,
        action: AUDIT_ACTIONS.serverBackupCreate,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: row.serverId,
        outcome,
        metadata: {
          backupId: row.id,
          ...(errorCode === null
            ? { bytes: row.archiveBytes, entries: row.entryCount }
            : { error: errorCode }),
        },
      },
      tx,
    );
    await this.systemEvents.emit(
      {
        type: SYSTEM_EVENT_TYPES.serverBackupStatusChanged,
        actor,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: row.serverId,
        payload: { backupId: row.id, from: fromState, to: row.status },
      },
      tx,
    );
  }

  onModuleDestroy(): void {
    this.stopped = true;
  }
}
